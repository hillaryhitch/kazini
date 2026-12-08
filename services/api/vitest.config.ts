import { defineConfig } from "vitest/config";
import { config as loadDotenv } from "dotenv";
import { resolve } from "node:path";

const env = loadDotenv({ path: resolve(__dirname, "../../.env") }).parsed ?? {};
const testDb = process.env.DATABASE_URL_TEST ?? env.DATABASE_URL_TEST ?? "postgres://kazini@localhost:5433/kazini_test";

const testEnv: Record<string, string> = {
  NODE_ENV: "test",
  DATABASE_URL: testDb,
  DATABASE_APP_URL: "",
  REDIS_URL: process.env.REDIS_URL ?? env.REDIS_URL ?? "redis://localhost:6390",
  BULL_PREFIX: "kztest",
  KZ_FAKE_LLM: "1",
  LITELLM_BASE_URL: "",
  LOGIN_RATE_LIMIT_MAX: "1000",
  SSO_RATE_LIMIT_MAX: "1000",
  SSO_PROVIDERS: "",
  OIDC_ISSUER: "",
  RATE_LIMIT_MAX: "100000",
  SCHEDULER_ENABLED: "0",
  MEMORY_PURGE_ENABLED: "0",
  LOG_LEVEL: "silent",
  SEED_OWNER_PASSWORD: "Test-Password-123!",
};
// Applied to this process too so globalSetup (DB reset + migrate) targets the test database.
Object.assign(process.env, testEnv);

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/global-setup.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    env: testEnv,
  },
});
