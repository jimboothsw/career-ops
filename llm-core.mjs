// @ts-check
/**
 * llm-core.mjs — Minimal LLM abstraction for the application engine.
 *
 * Mirrors the Gemini wiring already used by gemini-eval.mjs. The rest of the
 * codebase depends only on the small `{ name, generate(system, user) }`
 * interface returned by createLLM(), so swapping providers later is a one-file
 * change.
 *
 * Default provider: Google Gemini (free-tier friendly). Set GEMINI_API_KEY.
 */

/**
 * @typedef {object} LLM
 * @property {string} name
 * @property {(system: string, user: string) => Promise<string>} generate
 */

/**
 * Create an LLM client.
 * @param {{ provider?: string, apiKey?: string, model?: string, temperature?: number, maxOutputTokens?: number }} [opts]
 * @returns {Promise<LLM>}
 */
export async function createLLM(opts = {}) {
  const provider = opts.provider || process.env.CAREER_OPS_LLM || 'gemini';
  if (provider === 'gemini') return createGemini(opts);
  throw new Error(`Unknown LLM provider: "${provider}" (supported: gemini)`);
}

async function createGemini(opts) {
  const apiKey = opts.apiKey || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY not set. Get a free key at https://aistudio.google.com/apikey ' +
      'and add GEMINI_API_KEY=... to .env, or run with --no-llm for an offline draft.',
    );
  }
  const modelName = opts.model || process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const { GoogleGenerativeAI } = await import('@google/generative-ai');
  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: modelName,
    generationConfig: {
      temperature: opts.temperature ?? 0.5,
      maxOutputTokens: opts.maxOutputTokens ?? 8192,
    },
  });

  return {
    name: `gemini:${modelName}`,
    async generate(system, user) {
      try {
        const result = await model.generateContent([
          { text: system },
          { text: user },
        ]);
        return result.response.text();
      } catch (err) {
        // Never leak the API key in error output.
        const msg = String(err?.message || err).split(apiKey).join('[REDACTED]');
        throw new Error(`Gemini request failed: ${msg}`);
      }
    },
  };
}
