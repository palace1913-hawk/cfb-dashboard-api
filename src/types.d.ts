export {};

declare global {
  interface Env {
    DB: D1Database;
    CFBD_API_KEY: string;
    CFBD_SEASON: string;
  }
}
