declare namespace Cloudflare {
  interface Env {
    AUTH_DB: D1Database;
    TENANT_SETTINGS: KVNamespace;
    HYPERDRIVE_SHARED?: Hyperdrive;
    HYPERDRIVE_ENTERPRISE?: Hyperdrive;
    BETTER_AUTH_SECRET: string;
    BETTER_AUTH_URL?: string;
    DATABASE_SHARED_URL?: string;
    DATABASE_ENTERPRISE_URL?: string;
  }
}

interface Env {
  AUTH_DB: D1Database;
  TENANT_SETTINGS: KVNamespace;
  HYPERDRIVE_SHARED?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL?: string;
  DATABASE_SHARED_URL?: string;
  DATABASE_ENTERPRISE_URL?: string;
}
