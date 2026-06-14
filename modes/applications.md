# Mode: applications — Multi-candidate application engine

Batch-generate, for a **list of candidates**, a key-value list of matched roles
with a **custom resume, cover letter, and contacto (outreach) message per role**.

This mode is backed by code, not a freeform prompt:

```bash
# 1. Define candidates (key-value list)
cp config/candidates.example.yml config/candidates.yml   # then edit

# 2. Ensure portals.yml exists (roles are auto-matched from these portals)
cp templates/portals.example.yml portals.yml             # if not already present

# 3a. LLM mode (tailored output) — needs GEMINI_API_KEY in .env
node generate-applications.mjs

# 3b. Offline mode (deterministic drafts, no key)
node generate-applications.mjs --no-llm

# Preview matching only, generate nothing:
node generate-applications.mjs --dry-run
```

## How it works

1. **Load candidates** — `config/candidates.yml`, a key-value map keyed by
   candidate id. Each candidate carries contact info, `target_roles`, optional
   `keywords`, `max_roles`, and a CV (inline `cv:`, a `cv_file:` path, or the
   shared root `cv.md`).
2. **Scan portals once** — reuses the zero-token provider layer
   (`providers/*.mjs`: Greenhouse/Ashby/Lever) to pull all open roles from the
   companies in `portals.yml`.
3. **Match per candidate** — deterministic scoring (target-role title overlap +
   keyword coverage) ranks the scanned roles; the top `max_roles` are kept.
4. **Generate per role** — fetches the JD, then one LLM call produces all three
   artifacts (resume / cover letter / contacto), tailored using the project's
   own `modes/pdf.md` and `modes/contacto.md` rules. `--no-llm` swaps in a
   deterministic offline draft so the pipeline runs without an API key.
5. **Write output** — `output/applications/`:
   - `index.json` — top-level key-value index: candidate → roles → artifact paths
   - `{candidate}/{company-role}/resume.md`
   - `{candidate}/{company-role}/cover-letter.md`
   - `{candidate}/{company-role}/contacto.md`
   - `{candidate}/{company-role}/role.json`

## Notes

- Output lives in `output/` (gitignored — user layer).
- Generated material is a **starting point**: per the ethical-use rules, a human
  reviews every resume/cover letter/message before anything is sent. The engine
  never submits applications.
- Provider plumbing, filters, and matching are unit-tested in `test-all.mjs`.
