import { db, withExclusiveLock } from "../db/index.js";
import { deletePolicyIfPresent, listBotPolicies } from "../netbird/resources.js";
import { describeGrantAccess, LIVE_GRANT_STATUSES } from "../commands/access.js";
import { elapsedMs, errorFields, errorMessage, logger } from "../utils/logger.js";
import { audit } from "../workflows/audit.js";
import { claimGrantsToRemind, closePendingExtensions } from "../commands/extensions.js";
import { closeApprovalRequest, dmUser, type SlackApiClient } from "../workflows/modal-submissions.js";
import { expiryReminderBlocks } from "../slack/modals.js";
import { slackDateWithRemaining, SYSTEM_ACTOR, userText } from "../utils/slack-format.js";

const REMINDER_MINUTES = 10;
const EXPIRY_INTERVAL_MS = 60_000;

export async function expireAccessGrantsOnce(slackClient?: SlackApiClient) {
  const startedAt = process.hrtime.bigint();
  const grants = await db.accessGrant.findMany({
    where: { status: { in: [...LIVE_GRANT_STATUSES] }, expiresAt: { lte: new Date() } },
    include: { accessRequest: true }
  });

  if (grants.length) {
    logger.info({ component: "access_expiry", count: grants.length }, "Expired access grants found");
  } else {
    logger.debug({ component: "access_expiry" }, "No expired access grants found");
  }

  let succeeded = 0;
  let failed = 0;
  for (const grant of grants) {
    const grantStart = process.hrtime.bigint();
    const actor = SYSTEM_ACTOR;
    const retry = grant.status === "revoke_failed";
    const details = {
      requesterSlackUserId: grant.accessRequest?.requesterSlackUserId ?? undefined,
      access: await describeGrantAccess(grant),
      device: grant.netbirdPeerName ?? grant.netbirdPeerId,
      note: retry ? "removed after an earlier failed attempt" : undefined,
      grantId: grant.id,
      accessRequestId: grant.accessRequestId,
      policyId: grant.netbirdPolicyId
    };

    const claim = await db.accessGrant.updateMany({
      where: { id: grant.id, status: grant.status, expiresAt: { lte: new Date() } },
      data: { status: "expired", revokedAt: new Date(), revokeError: null }
    });
    if (claim.count !== 1) continue;

    try {
      logger.info({ component: "access_expiry", grantId: grant.id, netbirdPolicyId: grant.netbirdPolicyId, netbirdPeerId: grant.netbirdPeerId, retry }, "Revoking expired temporary policy access grant");
      await deletePolicyIfPresent(grant.netbirdPolicyId);
    } catch (error) {
      failed += 1;
      const message = errorMessage(error);
      const firstFailure = grant.status !== "revoke_failed";
      logger.warn({ component: "access_expiry", grantId: grant.id, durationMs: elapsedMs(grantStart), firstFailure, error: errorFields(error) }, "Failed to revoke expired access grant; will retry next cycle");
      try {
        await db.accessGrant.update({ where: { id: grant.id }, data: { status: "revoke_failed", revokeError: message } });
        if (firstFailure) {
          await audit({
            slackUserId: actor,
            event: "access.expiry_revoke_failed",
            details,
            status: "failed",
            netbirdObjectType: "policy",
            netbirdObjectId: grant.netbirdPolicyId ?? undefined,
            errorMessage: message
          }, slackClient);
        }
      } catch (recordError) {
        logger.error({ component: "access_expiry", grantId: grant.id, error: errorFields(recordError) }, "Failed to record grant revocation failure");
      }
      continue;
    }

    succeeded += 1;
    try {
      if (grant.accessRequestId) {
        await db.accessRequest.update({ where: { id: grant.accessRequestId }, data: { status: "expired" } });
      }
      const closed = await closePendingExtensions(grant.id, "expired");
      if (slackClient && closed.length) {
        for (const e of closed) await closeApprovalRequest(slackClient, e.ref, "⌛ *Extension not needed anymore*\nThe access ended before this was decided.");
        const requester = grant.accessRequest?.requesterSlackUserId;
        if (requester) {
          await dmUser(slackClient, requester, `⌛ *Your access ended before your extension was approved*\n*Access:* ${details.access}\n*Device:* ${userText(details.device)}\nRun \`/netbird request\` if you still need it.`)
            .catch((error) => logger.warn({ component: "access_expiry", grantId: grant.id, error: errorFields(error) }, "Could not tell the requester their extension lapsed"));
        }
      }
      await audit({
        slackUserId: actor,
        event: "access.expired",
        details,
        status: "succeeded",
        netbirdObjectType: "policy",
        netbirdObjectId: grant.netbirdPolicyId ?? undefined
      }, slackClient);
      logger.info({ component: "access_expiry", grantId: grant.id, durationMs: elapsedMs(grantStart) }, "Expired access grant revoked");
    } catch (error) {
      logger.warn({ component: "access_expiry", grantId: grant.id, error: errorFields(error) }, "Access expired, but a follow-up step (request status, extension, message, or audit) failed");
    }
  }

  if (grants.length) {
    logger.info({ component: "access_expiry", total: grants.length, succeeded, failed, durationMs: elapsedMs(startedAt) }, "Access expiry cycle completed");
  }
}

/** DMs requesters whose access ends within REMINDER_MINUTES, once per grant (again after an extension). */
export async function remindExpiringGrantsOnce(slackClient: SlackApiClient) {
  for (const grant of await claimGrantsToRemind(REMINDER_MINUTES)) {
    const requester = grant.accessRequest.requesterSlackUserId;
    const reminder = { grantId: grant.id, access: await describeGrantAccess(grant), device: userText(grant.netbirdPeerName ?? grant.netbirdPeerId), expiresAt: new Date(grant.expiresAt) };
    try {
      await dmUser(slackClient, requester, `Your access expires ${slackDateWithRemaining(reminder.expiresAt)}`, expiryReminderBlocks(reminder));
      logger.info({ component: "access_reminder", grantId: grant.id }, "Expiry reminder sent");
    } catch (error) {
      logger.warn({ component: "access_reminder", grantId: grant.id, error: errorFields(error) }, "Could not send expiry reminder");
    }
  }
}

/** How often to look for orphaned policies */
const ORPHAN_CHECK_INTERVAL_MS = 10 * 60_000;
let suspectedOrphans = new Set<string>();
let lastOrphanCheck = 0;

async function removeOrphanedPoliciesOnce(slackClient?: SlackApiClient, now = Date.now()): Promise<string[]> {
  if (now - lastOrphanCheck < ORPHAN_CHECK_INTERVAL_MS) return [];
  lastOrphanCheck = now;
  const policies = await listBotPolicies();
  const tracked = new Set(
    (await db.accessGrant.findMany({ where: { status: { in: [...LIVE_GRANT_STATUSES] } } })).map((g: any) => String(g.netbirdPolicyId ?? ""))
  );
  const orphans = policies.map((p) => String(p.id)).filter((id) => id && !tracked.has(id));
  const confirmed = orphans.filter((id) => suspectedOrphans.has(id));
  suspectedOrphans = new Set(orphans.filter((id) => !confirmed.includes(id)));
  const removed: string[] = [];
  for (const id of confirmed) {
    if ((await db.accessGrant.findMany({ where: { netbirdPolicyId: id, status: { in: [...LIVE_GRANT_STATUSES] } }, take: 1 })).length) continue;
    try {
      await deletePolicyIfPresent(id);
      removed.push(id);
      const name = String(policies.find((p) => String(p.id) === id)?.name ?? id);
      logger.warn({ component: "orphan_policies", policyId: id, name }, "Removed a NetBird policy no grant was tracking");
      await audit({ slackUserId: SYSTEM_ACTOR, event: "policy.orphan_removed", status: "succeeded", details: { policy: name } }, slackClient);
    } catch (error) {
      suspectedOrphans.add(id); // try again next time
      logger.error({ component: "orphan_policies", policyId: id, error: errorFields(error) }, "Could not remove an orphaned NetBird policy");
    }
  }
  return removed;
}

export function startAccessExpiryLoop(slackClient?: SlackApiClient) {
  logger.info({ component: "access_expiry", intervalMs: EXPIRY_INTERVAL_MS }, "Starting access expiry loop");
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const ran = await withExclusiveLock("netbird-jita:expire-grants", async () => {
        await expireAccessGrantsOnce(slackClient);
        if (slackClient) await remindExpiringGrantsOnce(slackClient);
        await removeOrphanedPoliciesOnce(slackClient).catch((error) =>
          logger.warn({ component: "orphan_policies", error: errorFields(error) }, "Orphaned policy check failed"));
      });
      if (!ran) logger.debug({ component: "access_expiry" }, "Another instance is running the expiry cycle; skipping");
    } catch (error) {
      logger.error({ component: "access_expiry", error: errorFields(error) }, "Access expiry cycle crashed");
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), EXPIRY_INTERVAL_MS);
  (timer as any).unref?.();
}
