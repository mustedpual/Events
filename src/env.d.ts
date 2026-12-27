export interface Env {
  TRIGGER_SECRET: string;

  // Upstash
  UPSTASH_RUN_URL: string;
  UPSTASH_BASE_URL: string;
  UPSTASH_AUTH: string;

  // Turso
  TURSO_URL: string;
  TURSO_AUTH_TOKEN: string;
}
