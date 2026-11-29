import app from "./app";
import { logger } from "./lib/logger";
import { hashPassword } from "./lib/auth";
import { warmLlm } from "./lib/llm";
import { db, users, eq } from "@workspace/db";
import { runMigrations } from "@workspace/db/migrate";

const rawPort = process.env["PORT"] ?? "8080";

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const DEMO_EMAIL = "testuser@example.com";
const DEMO_PASSWORD = "password123";

/**
 * The hosted Pages preview and README advertise a demo login. Create it on a
 * fresh database so a new clone can sign in immediately, and leave an existing
 * account (and its password) untouched. Set SEED_DEMO_USER=false to disable.
 */
async function seedDemoUser(): Promise<void> {
  if (process.env.SEED_DEMO_USER === "false") return;

  const existing = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, DEMO_EMAIL))
    .limit(1);
  if (existing.length > 0) return;

  await db.insert(users).values({
    email: DEMO_EMAIL,
    passwordHash: await hashPassword(DEMO_PASSWORD),
  });
  logger.info({ email: DEMO_EMAIL }, "Created demo user");
}

// Apply Drizzle migrations once at startup. Re-runs are safe: completed
// migrations are tracked in the drizzle_migrations table.
runMigrations()
  .then(async () => {
    await seedDemoUser();
    app.listen(port, "0.0.0.0", (err) => {
      if (err) {
        logger.error({ err }, "Error listening on port");
        process.exit(1);
      }
      logger.info({ port }, "Server listening");
      void warmLlm();
    });
  })
  .catch((err) => {
    logger.error({ err }, "Database migration failed, not starting server");
    process.exit(1);
  });
