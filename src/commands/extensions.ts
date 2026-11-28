import { db } from "../db/index.js";
import { getUserRole, requireRole } from "../config/roles.js";
import { describeGrantAccess, grantMatchesProfile, isLiveGrant, requireApproverAdmin, type MessageRef } from "./access.js";
import { getProfile } from "./profiles.js";
import { storedLocalUsers, updateTemporaryPolicyExpiry } from "../netbird/resources.js";
import { parsePostureChecks } from "../netbird/posture.js";
import { durationLabel, MAX_GRANT_LIFETIME_MINUTES } from "../utils/duration.js";
import { SYSTEM_ACTOR, userText } from "../utils/slack-format.js";
import { autoApprovalForExtension } from "./auto-approval.js";
import { serialized } from "../utils/serialize.js";
import { checkLength, MAX_REASON_LENGTH } from "../utils/limits.js";
import { errorFields, logger } from "../utils/logger.js";

const NOT_PENDING = "This extension request was already handled or is no longer pending.";
const ACCESS_ENDED = "This access has already ended, so it can't be extended. Make a new request instead.";
export const OWN_GRANT = "You can't extend your own access directly. Use Request extension in /netbird requests so another admin approves it.";

export type ExtensionFacts = {
  extensionId: string;
  grantId: string;
  requesterSlackUserId: string;
  approverSlackUserId?: string | null;
  access: string;
  device: string;
  expiresAt: Date;
  extendBy: string;
  reason?: string | null;
};

async function loadGrant(grantId: string) {
  const grant = await db.accessGrant.findUnique({ where: { id: grantId }, include: { accessRequest: true } });
  if (!grant) throw new Error("Access grant not found.");
  return grant;
}

async function facts(extension: any, grant: any): Promise<ExtensionFacts> {
  return {
    extensionId: extension.id,
    grantId: grant.id,
    requesterSlackUserId: extension.requesterSlackUserId,
    approverSlackUserId: extension.approverSlackUserId,
    access: await describeGrantAccess(grant),
    device: userText(grant.netbirdPeerName ?? grant.netbirdPeerId),
    expiresAt: new Date(grant.expiresAt),
    extendBy: durationLabel(extension.extendMinutes),
    reason: extension.reason ? userText(extension.reason) : extension.reason
  };
}

/** The longest extension allowed for a grant: the profile's maximum for profile grants, otherwise no limit beyond the dropdown. */
export async function extensionLimitMinutes(grant: any): Promise<number | undefined> {
  const profileId = grant.accessRequest?.profileId;
  const profile = profileId ? await getProfile(profileId).catch(() => null) : null;
  return profile?.maxDurationMinutes;
}

async function pendingExtensionForGrant(grantId: string) {
  const [pending] = await db.accessExtension.findMany({ where: { grantId, status: "pending" }, take: 1 });
  return pending ?? null;
}

export async function extendableGrant(requesterSlackUserId: string, grantId: string) {
  requireRole(requesterSlackUserId, "user");
  const grant = await loadGrant(grantId);
  if (grant.accessRequest?.requesterSlackUserId !== requesterSlackUserId) throw new Error("You can only extend your own access.");
  if (!isLiveGrant(grant)) throw new Error(ACCESS_ENDED);
  if (await pendingExtensionForGrant(grantId)) throw new Error("An extension for this access is already waiting for approval.");
  return { grant, limit: await extensionLimitMinutes(grant), approverSlackUserId: grant.accessRequest?.approverSlackUserId as string | undefined };
}

export async function extensionAutoApproval(grant: any, requesterSlackUserId: string) {
  const profileId = grant.accessRequest?.profileId;
  const profile = profileId ? await getProfile(profileId).catch(() => null) : null;
  // Only grants that are exactly what the profile gives, on the device that was requested. A grant an approver changed
  // in Review (another target, ports, direction, or device) needs an approver to extend it too.
  const exact = profile
    && grantMatchesProfile(profile, { targetId: grant.targetId, protocol: grant.policyProtocol, ports: grant.policyPorts ?? null, sshLocalUsers: grant.sshLocalUsers })
    && String(grant.policyBidirectional) === String(String(profile.policyBidirectional) === "true")
    && grant.netbirdPeerId === grant.accessRequest?.requestedPeerId;
  return autoApprovalForExtension(exact ? profile : null, requesterSlackUserId);
}

export function requestExtension(input: Parameters<typeof createExtension>[0]): ReturnType<typeof createExtension> {
  // One at a time per person (shared with new requests), so the "already pending" check and the daily auto-approval
  // limit (which counts requests and extensions together)
  return serialized(`person:${input.requesterSlackUserId}`, () => createExtension(input));
}

async function createExtension(input: {
  requesterSlackUserId: string; grantId: string; minutes: number; reason: string; approverSlackUserId?: string;
  /** Checks the grant's device is still the requester's own. Required for auto-approval. */
  deviceName?: (peerId: string) => Promise<string>;
}): Promise<ExtensionFacts & { autoApproved?: boolean }> {
  const { grant, limit } = await extendableGrant(input.requesterSlackUserId, input.grantId);
  // The device may have changed hands since the grant was made.
  if (input.deviceName) await input.deviceName(grant.netbirdPeerId);
  if (!Number.isInteger(input.minutes) || input.minutes <= 0) throw new Error("Choose how much longer you need.");
  if (limit && input.minutes > limit) throw new Error(`You can extend by at most ${durationLabel(limit)} at a time.`);
  checkLifetime(grant, input.minutes);
  if (!input.reason.trim()) throw new Error("Enter a reason.");
  checkLength(input.reason, MAX_REASON_LENGTH, "The reason");
  if (input.approverSlackUserId) {
    requireApproverAdmin(input.approverSlackUserId, input.requesterSlackUserId);
  } else {
    const auto = await extensionAutoApproval(grant, input.requesterSlackUserId);
    if (!auto.auto) throw new Error(auto.reason ? `${auto.reason} Choose an approver.` : "Select an approver.");
    if (!input.deviceName) throw new Error("The device could not be checked, so this can't be approved automatically.");
  }

  const extension = await db.accessExtension.create({
    data: {
      grantId: grant.id,
      requesterSlackUserId: input.requesterSlackUserId,
      approverSlackUserId: input.approverSlackUserId ?? SYSTEM_ACTOR,
      extendMinutes: input.minutes,
      reason: input.reason.trim(),
      status: "pending"
    }
  });
  if (!input.approverSlackUserId) return { ...(await approveLoadedExtension(extension, grant, "auto")), autoApproved: true };
  return facts(extension, grant);
}

/** Refuses an extension that would make the grant last longer than MAX_GRANT_LIFETIME_MINUTES in total. */
function checkLifetime(grant: any, minutes: number) {
  const start = new Date(grant.grantedAt ?? grant.createdAt ?? Date.now()).getTime();
  const end = new Date(grant.expiresAt).getTime() + minutes * 60_000;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end - start > MAX_GRANT_LIFETIME_MINUTES * 60_000) {
    throw new Error(`Access can last at most ${durationLabel(MAX_GRANT_LIFETIME_MINUTES)} in total, so it can't be extended that far. Make a new request instead.`);
  }
}

async function pushExpiry(grant: any, minutes: number): Promise<Date> {
  const expiresAt = new Date(new Date(grant.expiresAt).getTime() + minutes * 60_000);
  const moved = await db.accessGrant.updateMany({ where: { id: grant.id, status: "active", expiresAt: new Date(grant.expiresAt) }, data: { expiresAt, reminderSentAt: null } });
  if (moved.count !== 1) {
    const now = await db.accessGrant.findUnique({ where: { id: grant.id } });
    throw new Error(now?.status === "active" ? "This access was just extended by someone else. Check its new expiry and try again if you still need more time." : ACCESS_ENDED);
  }
  if (grant.netbirdPolicyId) {
    await updateTemporaryPolicyExpiry(grant.netbirdPolicyId, {
      peerId: grant.netbirdPeerId,
      peerLabel: grant.netbirdPeerName ?? undefined,
      targetKind: grant.targetKind,
      targetId: grant.targetId,
      targetLabel: grant.targetLabel ?? grant.targetId,
      targetResourceType: grant.targetResourceType ?? undefined,
      requestId: grant.id,
      expiresAt,
      protocol: grant.policyProtocol,
      portSpec: grant.policyPorts ?? undefined,
      bidirectional: String(grant.policyBidirectional) === "true",
      postureCheckIds: parsePostureChecks(grant.postureChecks).map((c) => c.id),
      sshLocalUsers: storedLocalUsers(grant.sshLocalUsers)
    }).catch((error) => logger.warn({ component: "access_extend", grantId: grant.id, error: errorFields(error) }, "Extended, but the NetBird policy description could not be updated"));
  }
  return expiresAt;
}

async function assignedPending(extensionId: string, approverSlackUserId: string) {
  requireRole(approverSlackUserId, "admin");
  const extension = await db.accessExtension.findUnique({ where: { id: extensionId } });
  if (!extension) throw new Error("Extension request not found.");
  if (extension.status !== "pending") throw new Error(NOT_PENDING);
  if (extension.approverSlackUserId && extension.approverSlackUserId !== approverSlackUserId) throw new Error("You are not the approver for this extension.");
  return extension;
}

/** `checkDevice` re-checks that the grant's device still belongs to the requester before more time is added. */
export async function approveExtension(extensionId: string, approverSlackUserId: string, checkDevice?: (requesterSlackUserId: string, peerId: string) => Promise<unknown>): Promise<ExtensionFacts> {
  const extension = await assignedPending(extensionId, approverSlackUserId);
  const grant = await loadGrant(extension.grantId);
  if (getUserRole(extension.requesterSlackUserId) === "none") throw new Error(`<@${extension.requesterSlackUserId}> is no longer registered, so this can't be approved.`);
  if (checkDevice) await checkDevice(extension.requesterSlackUserId, grant.netbirdPeerId);
  return approveLoadedExtension(extension, grant);
}

/** Approves a loaded pending extension */
async function approveLoadedExtension(extension: any, grant: any, via?: "auto"): Promise<ExtensionFacts> {
  const extensionId = extension.id;
  checkLifetime(grant, extension.extendMinutes);
  if (!isLiveGrant(grant)) {
    await db.accessExtension.updateMany({ where: { id: extensionId, status: "pending" }, data: { status: "expired", decidedAt: new Date() } });
    throw new Error(ACCESS_ENDED);
  }
  const claim = await db.accessExtension.updateMany({ where: { id: extensionId, status: "pending" }, data: { status: "approved", decidedAt: new Date(), ...(via ? { approvedVia: via } : {}) } });
  if (claim.count !== 1) throw new Error(NOT_PENDING);
  let expiresAt: Date;
  try {
    expiresAt = await pushExpiry(grant, extension.extendMinutes);
  } catch (error) {
    await db.accessExtension.updateMany({ where: { id: extensionId, status: "approved" }, data: { status: "expired" } });
    throw error;
  }
  return { ...(await facts(extension, grant)), expiresAt };
}

export async function rejectExtension(extensionId: string, approverSlackUserId: string): Promise<ExtensionFacts> {
  const extension = await assignedPending(extensionId, approverSlackUserId);
  const result = await db.accessExtension.updateMany({ where: { id: extensionId, status: "pending" }, data: { status: "rejected", decidedAt: new Date() } });
  if (result.count !== 1) throw new Error(NOT_PENDING);
  return facts(extension, await loadGrant(extension.grantId));
}

export async function extendGrantDirectly(input: { actorSlackUserId: string; grantId: string; minutes: number }) {
  requireRole(input.actorSlackUserId, "admin");
  const grant = await loadGrant(input.grantId);
  // Nobody approves their own access: an admin extends their own grant with Request extension, like anyone else.
  if (grant.accessRequest?.requesterSlackUserId === input.actorSlackUserId) throw new Error(OWN_GRANT);
  // A direct grant has no requester: the admin who made it can't extend it either (another admin can).
  if (!grant.accessRequest && grant.createdBySlackUserId === input.actorSlackUserId) throw new Error("You can't extend a grant you made yourself. Ask another admin.");
  if (!isLiveGrant(grant)) throw new Error(ACCESS_ENDED);
  if (!Number.isInteger(input.minutes) || input.minutes <= 0) throw new Error("Choose how much longer.");
  checkLifetime(grant, input.minutes);
  const superseded = await closePendingExtensions(grant.id, "cancelled");
  const expiresAt = await pushExpiry(grant, input.minutes);
  return {
    requesterSlackUserId: grant.accessRequest?.requesterSlackUserId as string | undefined,
    access: await describeGrantAccess(grant),
    device: userText(grant.netbirdPeerName ?? grant.netbirdPeerId),
    extendBy: durationLabel(input.minutes),
    expiresAt,
    superseded
  };
}

export async function closePendingExtensions(grantId: string, status: "expired" | "cancelled"): Promise<Array<{ id: string; ref: MessageRef | null }>> {
  const pending = await db.accessExtension.findMany({ where: { grantId, status: "pending" } });
  const closed: Array<{ id: string; ref: MessageRef | null }> = [];
  for (const extension of pending) {
    const result = await db.accessExtension.updateMany({ where: { id: extension.id, status: "pending" }, data: { status, decidedAt: new Date() } });
    if (result.count === 1) closed.push({ id: extension.id, ref: messageRef(extension) });
  }
  return closed;
}

function messageRef(extension: any): MessageRef | null {
  return extension.approvalMessageChannel && extension.approvalMessageTs ? { channel: extension.approvalMessageChannel, ts: extension.approvalMessageTs } : null;
}

export async function extensionMessageOf(extensionId: string): Promise<MessageRef | null> {
  return messageRef(await db.accessExtension.findUnique({ where: { id: extensionId } }));
}

export async function setExtensionMessage(extensionId: string, ref: MessageRef): Promise<void> {
  await db.accessExtension.update({ where: { id: extensionId }, data: { approvalMessageChannel: ref.channel, approvalMessageTs: ref.ts } });
}

/** Pending extensions an approver has to decide, for /netbird approvals. */
export async function pendingExtensionsFor(approverSlackUserId: string): Promise<ExtensionFacts[]> {
  const pending = await db.accessExtension.findMany({ where: { approverSlackUserId, status: "pending" }, orderBy: { requestedAt: "asc" }, take: 10 });
  const out: ExtensionFacts[] = [];
  for (const extension of pending) {
    const grant = await db.accessGrant.findUnique({ where: { id: extension.grantId }, include: { accessRequest: true } });
    if (grant && isLiveGrant(grant)) out.push(await facts(extension, grant));
  }
  return out;
}

/**
 * Grants from a request that expire within `withinMinutes` and have not been reminded yet. Marks them reminded
 */
export async function claimGrantsToRemind(withinMinutes = 10): Promise<any[]> {
  const now = new Date();
  const soon = new Date(now.getTime() + withinMinutes * 60_000);
  const candidates = await db.accessGrant.findMany({ where: { status: "active", reminderSentAt: null, expiresAt: { lte: soon } }, include: { accessRequest: true } });
  const claimed = [];
  for (const grant of candidates) {
    if (new Date(grant.expiresAt) <= now || !grant.accessRequest?.requesterSlackUserId) continue;
    const result = await db.accessGrant.updateMany({ where: { id: grant.id, reminderSentAt: null }, data: { reminderSentAt: now } });
    if (result.count === 1) claimed.push(grant);
  }
  return claimed;
}
