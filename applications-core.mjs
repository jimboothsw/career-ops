// @ts-check
/**
 * applications-core.mjs — Pure logic for the multi-candidate application engine.
 *
 * This module is deliberately free of network and LLM side effects so its
 * matching, prompt-assembly and output-parsing logic can be unit tested in
 * test-all.mjs. The orchestration (scanning portals, fetching JD content,
 * calling the LLM, writing files) lives in generate-applications.mjs.
 *
 * Input  : a key-value map of candidates and their info (config/candidates.yml).
 * Output : per candidate, a key-value map of matched roles, each with a
 *          tailored resume, cover letter, and outreach (contacto) message.
 */

import yaml from 'js-yaml';

// ── Slugs ────────────────────────────────────────────────────────────

/** kebab-case lowercase slug, safe for filenames and object keys. */
export function slugify(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // strip diacritics
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'untitled';
}

/** Stable key for a role: {company}-{title}, slugified. */
export function roleKey(job) {
  return slugify(`${job.company || ''}-${job.title || ''}`);
}

// ── Candidate parsing / normalization ────────────────────────────────

/**
 * Parse the candidates input file (YAML). Accepts either:
 *   candidates: { id: {..}, id2: {..} }     (map form — preferred)
 *   candidates: [ {id: ..., ...}, ... ]      (list form)
 * Returns a normalized array of candidate objects.
 */
export function loadCandidates(text) {
  const doc = yaml.load(text);
  if (!doc || typeof doc !== 'object') {
    throw new Error('candidates file is empty or not valid YAML');
  }
  const raw = doc.candidates ?? doc;
  const out = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const id = entry.id || entry.full_name || `candidate-${out.length + 1}`;
      out.push(normalizeCandidate(id, entry));
    }
  } else if (raw && typeof raw === 'object') {
    for (const [id, entry] of Object.entries(raw)) {
      if (!entry || typeof entry !== 'object') continue;
      out.push(normalizeCandidate(id, entry));
    }
  }
  if (out.length === 0) throw new Error('no candidates found in input file');
  return out;
}

/** Normalize one candidate entry into a stable shape used downstream. */
export function normalizeCandidate(id, raw) {
  const targetRoles = toStringArray(raw.target_roles ?? raw.targetRoles ?? raw.roles);
  const keywords = toStringArray(raw.keywords);
  return {
    id: slugify(id),
    full_name: raw.full_name || raw.name || String(id),
    email: raw.email || '',
    phone: raw.phone || '',
    location: raw.location || '',
    linkedin: raw.linkedin || '',
    portfolio_url: raw.portfolio_url || raw.portfolio || '',
    github: raw.github || '',
    // CV: either inline `cv` markdown or a `cv_file` path (resolved by caller).
    cv: typeof raw.cv === 'string' ? raw.cv : '',
    cv_file: raw.cv_file || '',
    target_roles: targetRoles,
    keywords: keywords.length ? keywords : deriveKeywords(targetRoles),
    max_roles: clampInt(raw.max_roles, 5, 1, 25),
    // Optional per-candidate portals override (path to a portals.yml).
    portals: raw.portals || '',
    // Optional location allow-list passthrough for the scanner.
    location_filter: raw.location_filter || null,
    narrative: raw.narrative || '',
    language: raw.language || 'en',
  };
}

function toStringArray(v) {
  if (v == null) return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr.filter(x => typeof x === 'string').map(x => x.trim()).filter(Boolean);
}

function clampInt(v, dflt, min, max) {
  const n = Number.parseInt(v, 10);
  if (Number.isNaN(n)) return dflt;
  return Math.max(min, Math.min(max, n));
}

/** Derive search keywords from target role titles (split on whitespace, dedup). */
export function deriveKeywords(targetRoles) {
  const stop = new Set(['senior', 'staff', 'lead', 'principal', 'junior', 'mid', 'i', 'ii', 'iii', 'and', 'of', 'the', 'a']);
  const seen = new Set();
  const out = [];
  for (const role of toStringArray(targetRoles)) {
    for (const w of role.toLowerCase().split(/[^a-z0-9+]+/)) {
      if (!w || stop.has(w) || w.length < 2) continue;
      if (!seen.has(w)) { seen.add(w); out.push(w); }
    }
  }
  return out;
}

// ── Matching / ranking ───────────────────────────────────────────────

/**
 * Score how well a scanned job matches a candidate, in [0,1].
 * Heuristic, deterministic, zero-cost — used to pick the top-N roles per
 * candidate BEFORE spending an LLM call. `jdText` is optional extra context.
 */
export function scoreJobForCandidate(job, candidate, jdText = '') {
  const haystack = `${job.title || ''} ${job.location || ''} ${jdText}`.toLowerCase();
  const titleLower = (job.title || '').toLowerCase();

  // 1. Direct target-role title overlap (strongest signal).
  let roleHits = 0;
  for (const role of candidate.target_roles) {
    if (titleLower.includes(role.toLowerCase())) roleHits += 1;
  }

  // 2. Keyword coverage across title + JD.
  const kws = candidate.keywords;
  let kwHits = 0;
  for (const kw of kws) {
    if (haystack.includes(kw)) kwHits += 1;
  }
  const kwCoverage = kws.length ? kwHits / kws.length : 0;

  // Weighted blend, capped at 1. A direct role-title hit alone clears the bar.
  const roleSignal = candidate.target_roles.length
    ? Math.min(1, roleHits / Math.min(2, candidate.target_roles.length))
    : 0;
  const score = Math.min(1, 0.6 * roleSignal + 0.4 * kwCoverage);
  return Number(score.toFixed(4));
}

/**
 * Rank scanned jobs for a candidate and return the top `max_roles` whose score
 * clears `minScore`. Each result carries its `match_score`.
 */
export function rankJobs(jobs, candidate, { minScore = 0.15 } = {}) {
  const scored = jobs.map(job => ({ ...job, match_score: scoreJobForCandidate(job, candidate) }));
  scored.sort((a, b) => b.match_score - a.match_score);
  return scored.filter(j => j.match_score >= minScore).slice(0, candidate.max_roles);
}

// ── HTML → text (for JD content fetched from posting pages) ───────────

/** Crude but dependency-free HTML→text for feeding JD content to the LLM. */
export function htmlToText(html, maxChars = 6000) {
  let t = String(html || '');
  t = t.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  t = t.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  t = t.replace(/<\/(p|div|li|h[1-6]|br|tr)>/gi, '\n');
  t = t.replace(/<[^>]+>/g, ' ');
  t = decodeEntities(t);
  t = t.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return t.slice(0, maxChars);
}

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

// ── Generation prompt assembly ───────────────────────────────────────

const SECTION = {
  resume: '===RESUME===',
  cover: '===COVER_LETTER===',
  contacto: '===CONTACTO===',
  end: '===END===',
};

/**
 * Build the {system, user} prompt pair for generating all three artifacts in
 * a single LLM call. `modeDocs` carries the project's own instructions
 * (_shared.md, pdf.md, contacto.md) so output style matches the rest of the
 * system. `cv` is the candidate's full CV markdown.
 */
export function buildGenerationPrompt({ candidate, role, jdText, cv, modeDocs = {} }) {
  const system = `You are career-ops, an AI job-search assistant generating an application kit.
For ONE candidate applying to ONE specific role, produce three tailored artifacts:
a resume, a cover letter, and a short LinkedIn outreach (contacto) message.

Follow the project's own methodology below. Do not invent metrics or experience
that are not present in the candidate's CV — tailor and reframe only.

────────────── RESUME RULES (modes/pdf.md) ──────────────
${modeDocs.pdf || '(use standard ATS-friendly single-column resume conventions)'}

────────────── OUTREACH RULES (modes/contacto.md) ──────────────
${modeDocs.contacto || '(write a concise, specific, non-corporate LinkedIn note under 300 chars)'}

────────────── SHARED CONTEXT (modes/_shared.md) ──────────────
${modeDocs.shared || ''}

OUTPUT FORMAT — emit EXACTLY these delimited sections, nothing before or after:
${SECTION.resume}
<full tailored resume in clean markdown>
${SECTION.cover}
<cover letter, 3-4 short paragraphs, addressed to the company>
${SECTION.contacto}
<one LinkedIn outreach message, max 300 characters>
${SECTION.end}`;

  const user = `CANDIDATE
Name: ${candidate.full_name}
Email: ${candidate.email}
Location: ${candidate.location}
LinkedIn: ${candidate.linkedin}
Portfolio: ${candidate.portfolio_url}
Target roles: ${candidate.target_roles.join(', ') || '(unspecified)'}
${candidate.narrative ? `Narrative: ${candidate.narrative}\n` : ''}
CANDIDATE CV (source of truth — never contradict it)
${cv || '(no CV provided)'}

TARGET ROLE
Company: ${role.company}
Title: ${role.title}
Location: ${role.location || 'N/A'}
URL: ${role.url}

JOB DESCRIPTION
${jdText || '(JD text unavailable — tailor from the title and company)'}

Generate the three artifacts now, tailored to THIS role.`;

  return { system, user };
}

/**
 * Parse the LLM's delimited output into the three artifacts. Tolerant of
 * missing trailing ===END=== and of leading prose before the first section.
 */
export function parseGenerationOutput(text) {
  const t = String(text || '');
  const grab = (start, ...ends) => {
    const si = t.indexOf(start);
    if (si === -1) return '';
    const from = si + start.length;
    let to = t.length;
    for (const e of ends) {
      const ei = t.indexOf(e, from);
      if (ei !== -1) to = Math.min(to, ei);
    }
    return t.slice(from, to).trim();
  };
  return {
    resume: grab(SECTION.resume, SECTION.cover, SECTION.contacto, SECTION.end),
    coverLetter: grab(SECTION.cover, SECTION.contacto, SECTION.end),
    contacto: grab(SECTION.contacto, SECTION.end),
  };
}

// ── Offline fallback generator (--no-llm) ────────────────────────────

/**
 * Deterministic, no-network draft used when --no-llm is set or no API key is
 * present. Clearly marked as a DRAFT so it is never mistaken for tailored
 * LLM output. Lets the full pipeline run (and be tested) without a key.
 */
export function localDraft({ candidate, role, cv = '' }) {
  const name = candidate.full_name;
  const company = role.company || 'the company';
  const title = role.title || 'the role';
  const skills = candidate.keywords.slice(0, 8).join(', ');

  const resume = `# ${name} — Resume (DRAFT, tailored for ${title} @ ${company})

**Email:** ${candidate.email}  |  **Location:** ${candidate.location}
**LinkedIn:** ${candidate.linkedin}  |  **Portfolio:** ${candidate.portfolio_url}

> ⚠️ Draft generated without an LLM (--no-llm / no API key). Re-run with a
> provider key for a fully tailored resume.

## Professional Summary
${name}, targeting **${title}** at **${company}**. Core focus: ${skills || 'see CV'}.

## Source CV
${cv || '(no CV provided)'}
`;

  const coverLetter = `Dear ${company} Hiring Team,

I'm applying for the ${title} role. My background aligns with what you're
building${skills ? `, particularly around ${skills}` : ''}.

> ⚠️ Draft generated without an LLM. Re-run with a provider key to tailor.

Best regards,
${name}
${candidate.email}`;

  const contacto = `Hi — I saw the ${title} opening at ${company} and it lines up closely with my work${skills ? ` in ${candidate.keywords[0]}` : ''}. Would love to connect and learn how your team is approaching it.`;

  return { resume, coverLetter, contacto: contacto.slice(0, 300) };
}

export const SECTIONS = SECTION;
