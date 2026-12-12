declare namespace Cloudflare {
  interface Env {
    AUTH_DB: D1Database;
    HYPERDRIVE?: Hyperdrive;
    BETTER_AUTH_SECRET: string;
    BETTER_AUTH_URL?: string;
    DATABASE_URL?: string;
  }
}

interface Env {
  AUTH_DB: D1Database;
  HYPERDRIVE?: Hyperdrive;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL?: string;
  DATABASE_URL?: string;
}
