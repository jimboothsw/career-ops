#!/usr/bin/env node
// @ts-check
/**
 * generate-applications.mjs — Multi-candidate application engine.
 *
 * INPUT  : a key-value list of candidates and their info (config/candidates.yml).
 * OUTPUT : per candidate, a key-value list of matched roles, each with a
 *          custom resume, custom cover letter, and custom contacto (outreach)
 *          message — written to output/applications/ plus a machine-readable
 *          index.json keyed by candidate → role.
 *
 * Pipeline:
 *   1. Load candidates (config/candidates.yml).
 *   2. Scan the configured job portals once (Greenhouse/Ashby/Lever providers).
 *   3. For each candidate, rank the scanned roles by fit and keep the top N.
 *   4. Fetch each matched role's JD, then ask the LLM to write the three
 *      tailored artifacts in a single call (offline draft with --no-llm).
 *   5. Write files + index.json.
 *
 * Usage:
 *   node generate-applications.mjs                       # config/candidates.yml + portals.yml
 *   node generate-applications.mjs --candidates path.yml
 *   node generate-applications.mjs --portals portals.yml
 *   node generate-applications.mjs --no-llm              # offline deterministic drafts
 *   node generate-applications.mjs --dry-run             # match only, no generation/writes
 *   node generate-applications.mjs --max-roles 3 --out output/applications
 *
 * Requires (LLM mode): GEMINI_API_KEY in .env. See --no-llm to run without one.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname, resolve, isAbsolute } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import yaml from 'js-yaml';

import {
  loadProviders, resolveProvider, buildLocationFilter, parallelFetch, PROVIDERS_DIR,
} from './scan.mjs';
import { makeHttpCtx } from './providers/_http.mjs';
import {
  loadCandidates, rankJobs, roleKey, htmlToText,
  buildGenerationPrompt, parseGenerationOutput, localDraft,
} from './applications-core.mjs';
import { createLLM } from './llm-core.mjs';

try { (await import('dotenv')).config(); } catch { /* dotenv optional */ }

const ROOT = dirname(fileURLToPath(import.meta.url));
const CONCURRENCY = 8;

// ── CLI parsing ──────────────────────────────────────────────────────

function parseArgs(argv) {
  const opts = {
    candidates: 'config/candidates.yml',
    portals: process.env.CAREER_OPS_PORTALS || 'portals.yml',
    out: 'output/applications',
    noLlm: false,
    dryRun: false,
    model: process.env.GEMINI_MODEL || undefined,
    maxRoles: undefined,
    maxJdChars: 6000,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--no-llm') opts.noLlm = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--candidates') opts.candidates = argv[++i];
    else if (a === '--portals') opts.portals = argv[++i];
    else if (a === '--out') opts.out = argv[++i];
    else if (a === '--model') opts.model = argv[++i];
    else if (a === '--max-roles') opts.maxRoles = Number.parseInt(argv[++i], 10);
    else if (a === '--max-jd-chars') opts.maxJdChars = Number.parseInt(argv[++i], 10);
  }
  return opts;
}

const HELP = `
career-ops — multi-candidate application engine

  Takes a key-value list of candidates and outputs, per candidate, a key-value
  list of matched roles with a custom resume, cover letter, and outreach note.

  USAGE
    node generate-applications.mjs [options]

  OPTIONS
    --candidates <path>   Candidates YAML (default: config/candidates.yml)
    --portals <path>      Portals config   (default: portals.yml)
    --out <dir>           Output directory (default: output/applications)
    --max-roles <n>       Cap roles per candidate (overrides per-candidate value)
    --max-jd-chars <n>    Truncate fetched JD text (default: 6000)
    --no-llm              Offline deterministic drafts (no API key needed)
    --dry-run             Match + rank only; no JD fetch, generation, or writes
    --model <name>        LLM model (default: gemini-2.5-flash)
    --help                Show this help

  SETUP (LLM mode)
    1. cp config/candidates.example.yml config/candidates.yml  # then edit
    2. Ensure portals.yml exists (copy from templates/portals.example.yml)
    3. Add GEMINI_API_KEY=... to .env   (https://aistudio.google.com/apikey)
    4. node generate-applications.mjs
`;

// ── Helpers ──────────────────────────────────────────────────────────

function readFileSafe(path) {
  try { return readFileSync(path, 'utf-8'); } catch { return ''; }
}

function loadModeDocs() {
  return {
    shared: readFileSafe(join(ROOT, 'modes', '_shared.md')),
    pdf: readFileSafe(join(ROOT, 'modes', 'pdf.md')),
    contacto: readFileSafe(join(ROOT, 'modes', 'contacto.md')),
  };
}

/** Resolve a candidate's CV markdown: inline → cv_file → root cv.md. */
function resolveCv(candidate, baseDir) {
  if (candidate.cv && candidate.cv.trim()) return candidate.cv;
  if (candidate.cv_file) {
    const p = isAbsolute(candidate.cv_file) ? candidate.cv_file : resolve(baseDir, candidate.cv_file);
    const txt = readFileSafe(p);
    if (txt) return txt;
  }
  return readFileSafe(join(ROOT, 'cv.md'));
}

/** Scan every enabled company once and return a flat, url-deduped job list. */
async function scanAllJobs(portalsConfig, providers, locationFilter) {
  const companies = (portalsConfig.tracked_companies || []).filter(
    c => c && typeof c === 'object' && c.enabled !== false && typeof c.name === 'string' && c.name.trim(),
  );

  const all = [];
  const seen = new Set();
  const errors = [];

  const tasks = companies.map(company => async () => {
    const resolved = resolveProvider(company, providers);
    if (!resolved || resolved.error) return;
    const ctx = makeHttpCtx();
    try {
      const jobs = await resolved.provider.fetch(company, ctx);
      if (!Array.isArray(jobs)) return;
      for (const job of jobs) {
        if (!job?.url || seen.has(job.url)) continue;
        if (!locationFilter(job.location)) continue;
        seen.add(job.url);
        all.push({
          title: job.title || '',
          url: job.url,
          company: job.company || company.name,
          location: job.location || '',
        });
      }
    } catch (err) {
      errors.push({ company: company.name, error: err.message });
    }
  });

  await parallelFetch(tasks, CONCURRENCY);
  return { jobs: all, errors };
}

/** Fetch a posting URL and reduce it to plain JD text (best effort). */
async function fetchJdText(url, maxChars) {
  try {
    const ctx = makeHttpCtx();
    const html = await ctx.fetchText(url, { timeoutMs: 12000 });
    return htmlToText(html, maxChars);
  } catch {
    return '';
  }
}

// ── Main ─────────────────────────────────────────────────────────────

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(HELP); return; }

  // 1. Candidates
  const candidatesPath = resolve(opts.candidates);
  if (!existsSync(candidatesPath)) {
    console.error(`❌  Candidates file not found: ${opts.candidates}`);
    console.error(`    Copy config/candidates.example.yml → ${opts.candidates} and edit it.`);
    process.exit(1);
  }
  const candidates = loadCandidates(readFileSync(candidatesPath, 'utf-8'));
  const candidatesDir = dirname(candidatesPath);
  if (opts.maxRoles) for (const c of candidates) c.max_roles = opts.maxRoles;

  // 2. Portals
  if (!existsSync(opts.portals)) {
    console.error(`❌  Portals config not found: ${opts.portals}`);
    console.error(`    Copy templates/portals.example.yml → portals.yml`);
    process.exit(1);
  }
  const portalsConfig = yaml.load(readFileSync(opts.portals, 'utf-8')) || {};
  const locationFilter = buildLocationFilter(portalsConfig.location_filter);

  console.log(`\n📂  ${candidates.length} candidate(s): ${candidates.map(c => c.id).join(', ')}`);

  // 3. Scan portals once
  const providers = await loadProviders(PROVIDERS_DIR);
  if (providers.size === 0) { console.error('❌  No providers loaded from providers/'); process.exit(1); }
  console.log('🔎  Scanning portals...');
  const { jobs, errors } = await scanAllJobs(portalsConfig, providers, locationFilter);
  console.log(`    ${jobs.length} unique role(s) found across portals.`);
  for (const e of errors) console.log(`    ⚠️  ${e.company}: ${e.error}`);

  // 4. LLM client (unless offline)
  let llm = null;
  if (!opts.noLlm && !opts.dryRun) {
    try {
      llm = await createLLM({ model: opts.model });
      console.log(`🤖  LLM: ${llm.name}`);
    } catch (err) {
      console.error(`❌  ${err.message}`);
      process.exit(1);
    }
  } else if (opts.noLlm) {
    console.log('🪶  Offline mode (--no-llm): generating deterministic drafts.');
  }

  const modeDocs = loadModeDocs();
  const outRoot = resolve(opts.out);
  const index = {
    generated_at: new Date().toISOString(),
    engine: opts.dryRun ? 'dry-run' : (llm ? llm.name : 'offline-draft'),
    candidates: {},
  };

  // 5. Per candidate: rank → generate → write
  for (const candidate of candidates) {
    const matched = rankJobs(jobs, candidate);
    console.log(`\n👤  ${candidate.full_name} — ${matched.length} matched role(s):`);
    const cv = resolveCv(candidate, candidatesDir);
    const candEntry = { full_name: candidate.full_name, roles: {} };

    for (const role of matched) {
      const key = roleKey(role);
      console.log(`    • ${role.company} | ${role.title}  (fit ${role.match_score})`);
      if (opts.dryRun) {
        candEntry.roles[key] = {
          company: role.company, title: role.title, url: role.url,
          location: role.location, match_score: role.match_score,
        };
        continue;
      }

      const jdText = await fetchJdText(role.url, opts.maxJdChars);

      let artifacts;
      if (llm) {
        const { system, user } = buildGenerationPrompt({ candidate, role, jdText, cv, modeDocs });
        const raw = await llm.generate(system, user);
        artifacts = parseGenerationOutput(raw);
        if (!artifacts.resume) artifacts = localDraft({ candidate, role, cv }); // safety net
      } else {
        artifacts = localDraft({ candidate, role, cv });
      }

      const roleDir = join(outRoot, candidate.id, key);
      mkdirSync(roleDir, { recursive: true });
      writeFileSync(join(roleDir, 'resume.md'), artifacts.resume + '\n', 'utf-8');
      writeFileSync(join(roleDir, 'cover-letter.md'), artifacts.coverLetter + '\n', 'utf-8');
      writeFileSync(join(roleDir, 'contacto.md'), artifacts.contacto + '\n', 'utf-8');

      const rel = (f) => join(candidate.id, key, f);
      candEntry.roles[key] = {
        company: role.company, title: role.title, url: role.url,
        location: role.location, match_score: role.match_score,
        resume: rel('resume.md'),
        cover_letter: rel('cover-letter.md'),
        contacto: rel('contacto.md'),
      };
      writeFileSync(join(roleDir, 'role.json'), JSON.stringify(candEntry.roles[key], null, 2), 'utf-8');
    }

    index.candidates[candidate.id] = candEntry;
  }

  // 6. Write top-level key-value index (always — useful even for a dry run)
  mkdirSync(outRoot, { recursive: true });
  writeFileSync(join(outRoot, 'index.json'), JSON.stringify(index, null, 2), 'utf-8');
  console.log(`\n✅  Index written: ${join(opts.out, 'index.json')}`);

  const totalRoles = Object.values(index.candidates).reduce((n, c) => n + Object.keys(c.roles).length, 0);
  console.log(`📦  ${candidates.length} candidate(s), ${totalRoles} role kit(s)${opts.dryRun ? ' (dry run — nothing generated)' : ''}.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch(err => { console.error('Fatal:', err.message); process.exit(1); });
}

export { parseArgs, scanAllJobs, resolveCv };
