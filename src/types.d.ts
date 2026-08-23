export {};

declare global {
  interface Env {
    DB: D1Database;
    CFBD_API_KEY: string;
    CFBD_SEASON: string;
    /**
     * Workers AI. Used only by src/lib/cfp.ts, for the 'ai' ranking that runs
     * beside the model one. Bind it in wrangler.jsonc:
     *   "ai": { "binding": "AI" }
     * Absent binding is handled: computeAiRanking() logs status='skipped' and
     * the model ranking is unaffected.
     */
    AI: Ai;
  }
}
