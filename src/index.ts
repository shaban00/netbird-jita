import { initDatabase } from "./db/index.js";
import { app } from "./slack/app.js";
import { env } from "./config/env.js";
import { startAccessExpiryLoop } from "./jobs/expire-access-grants.js";
import type { SlackApiClient } from "./workflows/modal-submissions.js";
import { errorFields, logger } from "./utils/logger.js";
import { loadRoleState } from "./config/roles.js";
import { recoverInterruptedApprovals } from "./commands/access.js";

process.on("unhandledRejection", (reason) => {
  logger.error({ error: errorFields(reason) }, "Unhandled promise rejection");
});

async function main() {
  logger.info({ nodeEnv: env.NODE_ENV, netbirdUrl: env.NETBIRD_URL }, "Starting NetBird JITA");
  await initDatabase();
  await loadRoleState();
  await recoverInterruptedApprovals();
  startAccessExpiryLoop(app.client as unknown as SlackApiClient);
  await app.start();
  logger.info("NetBird JITA connected to Slack in Socket Mode");
}

main().catch((err) => {
  logger.fatal({ error: errorFields(err) }, "Failed to start NetBird JITA");
  process.exit(1);
});
