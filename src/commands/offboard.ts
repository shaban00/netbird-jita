import { db } from "../db/index.js";
import { deletePolicyIfPresent } from "../netbird/resources.js";
import { errorFields, logger } from "../utils/logger.js";
import { LIVE_GRANT_STATUSES, type MessageRef } from "./access.js";
import { closePendingExtensions } from "./extensions.js";

export type Offboarded = { revoked: number; revokeFailed: number; cancelledRequests: number; messages: MessageRef[] };

/**
 * Ends all access of someone removed from the bot: their live grants are revoked in NetBird, their pending requests are
 * cancelled, and pending extensions are closed. A grant whose policy can't be deleted is marked revoke_failed, so the
 * expiry loop keeps retrying it.
 */
export async function endAccessOf(slackUserId: string, devicePeerIds: string[] = []): Promise<Offboarded> {
  const out: Offboarded = { revoked: 0, revokeFailed: 0, cancelledRequests: 0, messages: [] };

  const grants = await db.accessGrant.findMany({ where: { status: { in: [...LIVE_GRANT_STATUSES] } }, include: { accessRequest: true } });
  const theirs = grants.filter((g: any) => g.accessRequest?.requesterSlackUserId === slackUserId || devicePeerIds.includes(String(g.netbirdPeerId)));
  for (const grant of theirs) {
    for (const closed of await closePendingExtensions(grant.id, "cancelled")) if (closed.ref) out.messages.push(closed.ref);
    try {
      await deletePolicyIfPresent(grant.netbirdPolicyId);
      await db.accessGrant.update({ where: { id: grant.id }, data: { status: "revoked", revokedAt: new Date(), revokeError: null } });
      out.revoked++;
    } catch (error) {
      // Due now, so the expiry loop retries removing the policy on its next run.
      await db.accessGrant.update({ where: { id: grant.id }, data: { status: "revoke_failed", expiresAt: new Date(), revokeError: String((error as Error)?.message ?? error) } });
      out.revokeFailed++;
      logger.error({ component: "offboard", grantId: grant.id, error: errorFields(error) }, "Could not remove a removed user's NetBird policy; will retry");
    }
  }

  const pending = await db.accessRequest.findMany({ where: { requesterSlackUserId: slackUserId, status: "pending" } });
  for (const req of pending) {
    const claim = await db.accessRequest.updateMany({ where: { id: req.id, status: "pending" }, data: { status: "cancelled", deniedAt: new Date() } });
    if (claim.count !== 1) continue;
    out.cancelledRequests++;
    if (req.approvalMessageChannel && req.approvalMessageTs) out.messages.push({ channel: req.approvalMessageChannel, ts: req.approvalMessageTs });
  }
  return out;
}

export function offboardSummary(o: Offboarded): string {
  const parts: string[] = [];
  if (o.revoked) parts.push(`${o.revoked} active grant${o.revoked === 1 ? " was" : "s were"} revoked`);
  if (o.revokeFailed) parts.push(`${o.revokeFailed} grant${o.revokeFailed === 1 ? "" : "s"} couldn't be removed from NetBird yet (retrying)`);
  if (o.cancelledRequests) parts.push(`${o.cancelledRequests} pending request${o.cancelledRequests === 1 ? " was" : "s were"} cancelled`);
  return parts.length ? `Their ${parts.join(", ")}.` : "";
}
