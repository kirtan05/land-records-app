import { applyD1Migrations, env } from "cloudflare:test";

// Migrations are applied once per isolate, before any test runs. Without this
// every test sees an empty database and fails on "no such table".
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
