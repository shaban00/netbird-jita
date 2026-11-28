import { randomUUID } from "node:crypto";
import { db } from "../db/index.js";
import { parseDurationToMinutes, minutesFromNow, durationLabel } from "../utils/duration.js";
import { createTemporaryPeerPolicy, deletePolicyIfPresent, sameLocalUsers, storedLocalUsers, type TargetKind } from "../netbird/resources.js";
import { getUserRole, requireRole, isAdminRole } from "../config/roles.js";
import { slackDateWithRemaining, SYSTEM_ACTOR, userText } from "../utils/slack-format.js";
import { serialized } from "../utils/serialize.js";
import { checkLength, MAX_REASON_LENGTH } from "../utils/limits.js";
import { autoApprovalForRequest, duplicateAccess, DUPLICATE_ACCESS } from "./auto-approval.js";
import { errorFields, logger } from "../utils/logger.js";
import { getProfile, profileSummary, type Profile } from "./profiles.js";
import { parsePostureChecks, postureCheckNames, type PostureCheck } from "../netbird/posture.js";

const NOT_PENDING = "This request is already being processed or is no longer pending.";
const SELF_APPROVAL = "You cannot approve your own request. Choose a different admin.";
export const LIVE_GRANT_STATUSES = ["active", "revoke_failed"] as const;

type Granted = { targetKind: string; targetId: string; targetLabel?: string | null; protocol: string; ports?: string | null; sshLocalUsers?: unknown };

export type AccessSelection = {
  peerId: string;
  peerLabel?: string;
  targetKind: TargetKind;
  targetId: string;
  targetLabel?: string;
  targetResourceType?: string;
  protocol: string;
  ports?: string;
  bidirectional?: boolean;
  postureChecks?: PostureCheck[];
  sshLocalUsers?: string[];
};

/** A pending request as shown to its approver. */
export type ApprovalItem = {
  id: string;
  requesterSlackUserId: string;
  duration: string;
  durationMinutes: number;
  reason: string;
  profile?: Profile | null;
  requestedPeerId?: string | null;
  requestedPeerLabel?: string | null;
  requestedAt?: Date | string | null;
};

export type MessageRef = { channel: string; ts: string };

/** One of the requester's own pending or active requests. */
export type RequestItem = {
  id: string;
  status: "pending" | "accepted";
  destination: string;
  peer: string;
  duration: string;
  approverSlackUserId?: string | null;
  expiresAt?: Date | null;
  reason: string;
  requires?: string;
  grantId?: string;
  extensionPendingWith?: string | null;
};

/** A grant that may still be live in NetBird, as shown to admins. */
export type GrantItem = {
  id: string;
  peerId: string;
  access: string;
  device: string;
  requires?: string;
  pendingExtension?: { approverSlackUserId?: string | null; extendBy: string } | null;
  requesterSlackUserId?: string | null;
  createdBySlackUserId?: string | null;
  expiresAt: Date | string;
  reason?: string | null;
  status: string;
  revokeError?: string | null;
};

export type Decision = {
  requesterSlackUserId: string;
  access: string;
  device: string;
  duration: string;
  reason: string;
  expiresAt?: Date;
  shortenedFrom?: string;
  requires?: string;
};

function prettyName(value?: string | null): string {
  return userText(value) || "Unknown";
}

function grantedAccessLabel(g: Granted, profileName?: string): string {
  const what = profileSummary({
    id: "", name: "", maxDurationMinutes: 0, targetKind: g.targetKind as Profile["targetKind"], targetId: g.targetId, targetLabel: g.targetLabel,
    policyProtocol: g.protocol, policyPorts: g.protocol === "tcp" || g.protocol === "udp" ? g.ports : null, sshLocalUsers: storedLocalUsers(g.sshLocalUsers)
  }, false);
  return profileName ? `${userText(profileName)} — ${what}` : what;
}

async function requestFacts(req: any): Promise<Decision> {
  const profile = req.profileId ? await getProfile(req.profileId).catch(() => null) : null;
  return {
    requesterSlackUserId: req.requesterSlackUserId,
    access: accessLabel(profile),
    device: prettyName(req.requestedPeerLabel ?? req.requestedPeerId),
    duration: durationLabel(req.requestedDurationMinutes),
    reason: userText(req.reason),
    requires: postureCheckNames(parsePostureChecks(profile?.postureChecks))
  };
}

export function grantMatchesProfile(profile: Profile | null | undefined, g: { targetId: string; protocol: string; ports?: string | null; sshLocalUsers?: unknown }): profile is Profile {
  const portsMatch = g.protocol === "netbird-ssh" || (profile?.policyPorts ?? undefined) === (g.ports ?? undefined);
  return Boolean(profile && profile.targetId === g.targetId && profile.policyProtocol === g.protocol && portsMatch
    && sameLocalUsers(profile.sshLocalUsers, g.sshLocalUsers));
}

export function isLiveGrant(grant: any, now = new Date()): boolean {
  return grant.status === "active" && new Date(grant.expiresAt) > now;
}

export function requireApproverAdmin(approverSlackUserId: string, requesterSlackUserId: string) {
  const id = (v: string) => v.trim().replace(/^<@([UW][A-Z0-9]+)(\|[^>]*)?>$/, "$1");
  if (id(approverSlackUserId) === id(requesterSlackUserId)) throw new Error(SELF_APPROVAL);
  const role = getUserRole(approverSlackUserId);
  if (!isAdminRole(role)) throw new Error(`The selected approver <@${approverSlackUserId}> must be an admin. Their current role is ${role}.`);
}

async function loadOwnPendingRequest(requesterSlackUserId: string, requestId: string) {
  const req = await db.accessRequest.findUnique({ where: { id: requestId } });
  if (!req) throw new Error("Access request not found.");
  if (req.requesterSlackUserId !== requesterSlackUserId) throw new Error("You can only change your own requests.");
  if (req.status !== "pending") throw new Error(`Access request is ${req.status}, not pending.`);
  return req;
}

function accessLabel(profile?: Profile | null): string {
  return profile ? `${userText(profile.name)} — ${profileSummary(profile, false)}` : "Something else (the approver chooses)";
}

/**
 * Creates a request. Without an approver it must be auto-approved (the owner listed the requester on the profile and no limit is reached)
 */
export function accessRequest(input: Parameters<typeof createAccessRequest>[0]): ReturnType<typeof createAccessRequest> {
  // One at a time per person (requests and extensions share the key), so submissions sent together can't all pass the
  // daily auto-approval limit or the duplicate check.
  return serialized(`person:${input.requesterSlackUserId}`, () => createAccessRequest(input));
}

async function createAccessRequest(input: {
  requesterSlackUserId: string;
  durationText: string;
  reason: string;
  approverSlackUserId?: string;
  profileId?: string;
  requestedPeerId?: string;
  requestedPeerLabel?: string;
  deviceName?: (peerId: string) => Promise<string>;
}): Promise<{ text: string; requestId: string; access: string; decision?: Decision }> {
  requireRole(input.requesterSlackUserId, "user");
  const minutes = parseDurationToMinutes(input.durationText);
  if (!input.requestedPeerId) throw new Error("Select the device you will connect from.");
  checkLength(input.reason, MAX_REASON_LENGTH, "The reason");
  if (input.deviceName) input = { ...input, requestedPeerLabel: await input.deviceName(input.requestedPeerId) };
  let profile: Profile | null = null;
  if (input.profileId) {
    profile = await getProfile(input.profileId);
    if (!profile) throw new Error("That access profile no longer exists. Pick another one.");
    if (minutes > profile.maxDurationMinutes) throw new Error(`*${userText(profile.name)}* allows at most ${durationLabel(profile.maxDurationMinutes)}.`);
    if (await duplicateAccess(profile.id, input.requesterSlackUserId, input.requestedPeerId!)) throw new Error(DUPLICATE_ACCESS);
  }
  if (input.approverSlackUserId) {
    requireApproverAdmin(input.approverSlackUserId, input.requesterSlackUserId);
  } else {
    const auto = await autoApprovalForRequest(profile, input.requesterSlackUserId);
    if (!auto.auto) throw new Error(auto.reason ? `${auto.reason} Choose an approver.` : "Select an approver.");
    if (!input.deviceName) throw new Error("The device could not be checked, so this can't be approved automatically.");
  }

  const req = await db.accessRequest.create({
    data: {
      requesterSlackUserId: input.requesterSlackUserId,
      reason: input.reason,
      requestedDurationMinutes: minutes,
      status: "pending",
      approverSlackUserId: input.approverSlackUserId ?? SYSTEM_ACTOR,
      profileId: profile?.id ?? null,
      requestedPeerId: input.requestedPeerId ?? null,
      requestedPeerLabel: input.requestedPeerLabel ?? null
    }
  });

  if (!input.approverSlackUserId) {
    let decision: Decision;
    try {
      decision = await approveLoaded(req, SYSTEM_ACTOR, profileSelection(toApprovalItem(req, profile)), minutes, "auto");
    } catch (error) {
      await db.accessRequest.updateMany({ where: { id: req.id, status: "pending" }, data: { status: "failed", deniedAt: new Date() } }).catch(() => undefined);
      throw error;
    }
    return {
      requestId: req.id,
      access: decision.access,
      decision,
      text: [
        `✅ *Access granted*`,
        `*Approved by:* NetBird JITA (automatic)`,
        `*Access:* ${decision.access}`,
        `*Device:* ${decision.device}`,
        ...(decision.requires ? [`*Requires:* ${decision.requires}`] : []),
        `*Expires:* ${slackDateWithRemaining(decision.expiresAt!)}`,
        `*Reason:* ${userText(input.reason)}`
      ].join("\n")
    };
  }

  return {
    requestId: req.id,
    access: accessLabel(profile),
    text: [
      `✅ *Request sent*`,
      `*Approver:* <@${input.approverSlackUserId}>`,
      `*Access:* ${accessLabel(profile)}`,
      `*Device:* ${prettyName(input.requestedPeerLabel ?? input.requestedPeerId)}`,
      ...(postureCheckNames(parsePostureChecks(profile?.postureChecks)) ? [`*Requires:* ${postureCheckNames(parsePostureChecks(profile?.postureChecks))}`] : []),
      `*Duration:* ${durationLabel(minutes)}`,
      `*Reason:* ${userText(input.reason)}`
    ].join("\n")
  };
}

export async function accessRequestItems(slackUserId: string): Promise<RequestItem[]> {
  const requests = await db.accessRequest.findMany({
    where: { requesterSlackUserId: slackUserId, status: { in: ["pending", "approved"] } },
    orderBy: { requestedAt: "desc" },
    take: 50,
    include: { grants: true }
  });

  const profiles = await profilesById(requests.map((r: any) => r.profileId));
  const items: RequestItem[] = [];
  for (const r of requests) {
    if (r.status === "pending") {
      const profile = profiles.get(r.profileId);
      items.push({
        id: r.id,
        status: "pending",
        destination: accessLabel(profile),
        peer: r.requestedPeerLabel ? prettyName(r.requestedPeerLabel) : "Not chosen",
        duration: durationLabel(r.requestedDurationMinutes),
        approverSlackUserId: r.approverSlackUserId,
        reason: userText(r.reason),
        requires: postureCheckNames(parsePostureChecks(profile?.postureChecks))
      });
      continue;
    }
    const grant = (r.grants ?? []).find((g: any) => isLiveGrant(g));
    if (!grant) continue;
    const profile = profiles.get(r.profileId);
    const granted = { targetKind: grant.targetKind, targetId: grant.targetId, targetLabel: grant.targetLabel, protocol: grant.policyProtocol, ports: grant.policyPorts, sshLocalUsers: grant.sshLocalUsers };
    items.push({
      id: r.id,
      status: "accepted",
      destination: grantedAccessLabel(granted, grantMatchesProfile(profile, granted) ? profile.name : undefined),
      peer: prettyName(grant.netbirdPeerName ?? grant.netbirdPeerId),
      duration: durationLabel(r.requestedDurationMinutes),
      approverSlackUserId: r.approverSlackUserId,
      expiresAt: grant.expiresAt,
      reason: userText(r.reason),
      requires: postureCheckNames(parsePostureChecks(grant.postureChecks)),
      grantId: grant.id,
      extensionPendingWith: (await db.accessExtension.findMany({ where: { grantId: grant.id, status: "pending" }, take: 1 }))[0]?.approverSlackUserId ?? null
    });
  }
  return items.slice(0, 25);
}

export async function changeAccessRequestApprover(input: { requesterSlackUserId: string; requestId: string; newApproverSlackUserId: string }) {
  requireRole(input.requesterSlackUserId, "user");
  requireApproverAdmin(input.newApproverSlackUserId, input.requesterSlackUserId);
  const req = await loadOwnPendingRequest(input.requesterSlackUserId, input.requestId);
  if (req.approverSlackUserId === input.newApproverSlackUserId) throw new Error("That user is already the approver for this request.");

  const result = await db.accessRequest.updateMany({ where: { id: req.id, status: "pending" }, data: { approverSlackUserId: input.newApproverSlackUserId } });
  if (result.count !== 1) throw new Error(NOT_PENDING);

  return {
    ...(await requestFacts(req)),
    oldApproverSlackUserId: req.approverSlackUserId as string | null,
    text: `✅ Approver changed to <@${input.newApproverSlackUserId}>.`
  };
}

export async function cancelAccessRequest(input: { requesterSlackUserId: string; requestId: string }) {
  requireRole(input.requesterSlackUserId, "user");
  const req = await loadOwnPendingRequest(input.requesterSlackUserId, input.requestId);

  const result = await db.accessRequest.updateMany({ where: { id: req.id, status: "pending" }, data: { status: "cancelled", deniedAt: new Date() } });
  if (result.count !== 1) throw new Error(NOT_PENDING);

  return {
    ...(await requestFacts(req)),
    approverSlackUserId: req.approverSlackUserId as string | null,
    text: "✅ Request cancelled."
  };
}

async function profilesById(ids: Array<string | null | undefined>): Promise<Map<string, Profile>> {
  const out = new Map<string, Profile>();
  for (const id of new Set(ids.filter((id): id is string => Boolean(id)))) {
    const profile = await getProfile(id);
    if (profile) out.set(id, profile);
  }
  return out;
}

function toApprovalItem(r: any, profile?: Profile | null): ApprovalItem {
  return {
    id: r.id,
    requesterSlackUserId: r.requesterSlackUserId,
    duration: durationLabel(r.requestedDurationMinutes),
    durationMinutes: r.requestedDurationMinutes,
    reason: userText(r.reason),
    profile: profile ?? null,
    requestedPeerId: r.requestedPeerId ?? null,
    requestedPeerLabel: r.requestedPeerLabel ?? null,
    requestedAt: r.requestedAt ?? null
  };
}

export async function approvalItems(approverSlackUserId: string): Promise<ApprovalItem[]> {
  const requests = await db.accessRequest.findMany({
    where: { status: "pending", approverSlackUserId },
    orderBy: { requestedAt: "asc" },
    take: 20
  });
  const profiles = await profilesById(requests.map((r: any) => r.profileId));
  return requests.map((r: any) => toApprovalItem(r, profiles.get(r.profileId)));
}

export async function approvalItem(requestId: string, approverSlackUserId: string): Promise<ApprovalItem | null> {
  const r = await db.accessRequest.findUnique({ where: { id: requestId } });
  if (!r || r.status !== "pending" || r.approverSlackUserId !== approverSlackUserId) return null;
  return toApprovalItem(r, r.profileId ? await getProfile(r.profileId) : null);
}

export function profileSelection(item: ApprovalItem): AccessSelection {
  const { profile } = item;
  if (!profile) throw new Error("This request has no access profile (or it was deleted). Use Review to choose the access manually.");

  const updated = (profile as any).updatedAt ? new Date((profile as any).updatedAt).getTime() : 0;
  if (item.requestedAt && updated > new Date(item.requestedAt).getTime()) {
    throw new Error(`*${userText(profile.name)}* changed after this request was made. Use Review to see what you're granting.`);
  }
  if (!item.requestedPeerId) throw new Error("The requester did not choose a device. Use Review to choose it manually.");
  return {
    peerId: item.requestedPeerId,
    peerLabel: item.requestedPeerLabel ?? undefined,
    targetKind: profile.targetKind,
    targetId: profile.targetId,
    targetLabel: profile.targetLabel ?? undefined,
    targetResourceType: profile.targetResourceType ?? undefined,
    protocol: profile.policyProtocol,
    ports: profile.policyPorts ?? undefined,
    bidirectional: String(profile.policyBidirectional) === "true",
    postureChecks: parsePostureChecks(profile.postureChecks),
    sshLocalUsers: storedLocalUsers(profile.sshLocalUsers)
  };
}

/** The approver's DM about a request, so it can be updated once the request is decided. */
export async function approvalMessageOf(requestId: string): Promise<MessageRef | null> {
  const r = await db.accessRequest.findUnique({ where: { id: requestId } });
  return r?.approvalMessageChannel && r?.approvalMessageTs ? { channel: r.approvalMessageChannel, ts: r.approvalMessageTs } : null;
}

export async function setApprovalMessage(requestId: string, ref: MessageRef): Promise<void> {
  await db.accessRequest.update({ where: { id: requestId }, data: { approvalMessageChannel: ref.channel, approvalMessageTs: ref.ts } });
}

/**
 * Creates the NetBird policy and the grant row that tracks it
 */
async function createPolicyAndGrant(input: { accessRequestId?: string; actorSlackUserId: string; selection: AccessSelection; expiresAt: Date; reason: string; requestIdForPolicy: string }) {
  const { selection } = input;
  const targetLabel = selection.targetLabel ?? selection.targetId;
  const peerLabel = selection.peerLabel ?? selection.peerId;
  const { policy, protocol, ports, bidirectional } = await createTemporaryPeerPolicy({
    peerId: selection.peerId,
    targetKind: selection.targetKind,
    targetId: selection.targetId,
    targetResourceType: selection.targetResourceType,
    targetLabel,
    peerLabel,
    requestId: input.requestIdForPolicy,
    expiresAt: input.expiresAt,
    protocol: selection.protocol,
    portSpec: selection.ports,
    bidirectional: selection.bidirectional,
    postureCheckIds: (selection.postureChecks ?? []).map((c) => c.id),
    sshLocalUsers: selection.sshLocalUsers
  });

  // Only NetBird SSH can be limited to local users.
  const sshLocalUsers = protocol === "netbird-ssh" && selection.sshLocalUsers?.length ? selection.sshLocalUsers : null;

  const policyId = String(policy.id);
  try {
    const grant = await db.accessGrant.create({
      data: {
        accessRequestId: input.accessRequestId ?? null,
        createdBySlackUserId: input.actorSlackUserId,
        reason: input.reason,
        netbirdPeerId: selection.peerId,
        netbirdPeerName: peerLabel,
        netbirdPolicyId: policyId,
        targetKind: selection.targetKind,
        targetId: selection.targetId,
        targetLabel,
        targetResourceType: selection.targetResourceType,
        policyProtocol: protocol,
        policyPorts: ports,
        policyBidirectional: bidirectional,
        postureChecks: selection.postureChecks?.length ? selection.postureChecks : null,
        sshLocalUsers,
        status: "active",
        expiresAt: input.expiresAt
      }
    });
    return { grant, targetLabel, peerLabel, protocol, ports, sshLocalUsers };
  } catch (error) {
    try {
      await deletePolicyIfPresent(policyId);
      logger.warn({ component: "access_grant", policyId, error: errorFields(error) }, "Grant record could not be saved; NetBird policy rolled back");
    } catch (rollbackError) {
      logger.error({ component: "access_grant", policyId, error: errorFields(error), rollbackError: errorFields(rollbackError) }, "ORPHANED NetBird policy: grant record could not be saved and policy rollback failed. Delete this policy manually.");
    }
    throw error;
  }
}

export async function directGrantAccess(input: AccessSelection & { actorSlackUserId: string; durationText: string; reason: string }): Promise<{ text: string; access: string; device: string; requires?: string }> {
  requireRole(input.actorSlackUserId, "admin");
  const minutes = parseDurationToMinutes(input.durationText);
  if (!input.reason.trim()) throw new Error("Enter a reason for this direct grant.");
  checkLength(input.reason, MAX_REASON_LENGTH, "The reason");

  const expiresAt = minutesFromNow(minutes);
  const { targetLabel, peerLabel, protocol, ports } = await createPolicyAndGrant({
    actorSlackUserId: input.actorSlackUserId,
    selection: input,
    expiresAt,
    reason: input.reason,
    requestIdForPolicy: randomUUID()
  });
  const access = grantedAccessLabel({ targetKind: input.targetKind, targetId: input.targetId, targetLabel, protocol, ports });
  const device = prettyName(peerLabel);
  return {
    access,
    device,
    requires: postureCheckNames(input.postureChecks),
    text: [
      `✅ *Access granted*`,
      `*Access:* ${access}`,
      `*Device:* ${device}`,
      ...(postureCheckNames(input.postureChecks) ? [`*Requires:* ${postureCheckNames(input.postureChecks)}`] : []),
      `*Expires:* ${slackDateWithRemaining(expiresAt)}`,
      `*Reason:* ${userText(input.reason)}`
    ].join("\n")
  };
}

async function pendingRequestFor(requestId: string, approverSlackUserId: string) {
  requireRole(approverSlackUserId, "admin");
  const req = await db.accessRequest.findUnique({ where: { id: requestId } });
  if (!req) throw new Error("Access request not found.");
  if (req.status !== "pending") throw new Error(`Access request is ${req.status}, not pending.`);
  if (req.approverSlackUserId && req.approverSlackUserId !== approverSlackUserId) throw new Error("You are not the approver for this request.");
  return req;
}

/**
 * Approves a pending request with the given access
 */
export async function approveAccess(requestId: string, approverSlackUserId: string, selection: AccessSelection, opts: { durationMinutes?: number } = {}): Promise<Decision> {
  const req = await pendingRequestFor(requestId, approverSlackUserId);
  const minutes = opts.durationMinutes ?? req.requestedDurationMinutes;
  if (!Number.isInteger(minutes) || minutes <= 0) throw new Error("Choose a duration.");
  if (minutes > req.requestedDurationMinutes) throw new Error(`You can shorten the duration, not extend it. ${durationLabel(req.requestedDurationMinutes)} was requested.`);
  if (getUserRole(req.requesterSlackUserId) === "none") throw new Error(`<@${req.requesterSlackUserId}> is no longer registered, so this can't be approved.`);
  
  const profile = req.profileId ? await getProfile(req.profileId).catch(() => null) : null;
  
  const allowed = profile?.policyProtocol === "netbird-ssh" ? storedLocalUsers(profile.sshLocalUsers) : [];
  if (allowed.length && selection.protocol === "netbird-ssh") {
    const chosen = selection.sshLocalUsers ?? [];
    if (!chosen.length || chosen.some((u) => !allowed.includes(u))) {
      throw new Error(`${userText(profile!.name)} allows SSH only as ${allowed.map(userText).join(", ")}. You can narrow that, not widen it.`);
    }
  }
  if (profile && grantMatchesProfile(profile, { targetId: selection.targetId, protocol: selection.protocol, ports: selection.ports ?? null, sshLocalUsers: selection.sshLocalUsers })
    && await duplicateAccess(profile.id, req.requesterSlackUserId, selection.peerId)) {
    throw new Error(`<@${req.requesterSlackUserId}> already has this access on that device.`);
  }
  return approveLoaded(req, approverSlackUserId, selection, minutes);
}

async function approveLoaded(req: any, approverSlackUserId: string, selection: AccessSelection, minutes: number, via?: "auto"): Promise<Decision> {
  const requestId = req.id;
  const claim = await db.accessRequest.updateMany({ where: { id: requestId, status: "pending", approverSlackUserId }, data: { status: "approving" } });
  if (claim.count !== 1) throw new Error(NOT_PENDING);

  const expiresAt = minutesFromNow(minutes);
  let created: Awaited<ReturnType<typeof createPolicyAndGrant>>;
  try {
    created = await createPolicyAndGrant({ accessRequestId: req.id, actorSlackUserId: approverSlackUserId, selection, expiresAt, reason: req.reason, requestIdForPolicy: req.id });
  } catch (error) {
    await db.accessRequest.updateMany({ where: { id: requestId, status: "approving" }, data: { status: "pending" } })
      .catch((releaseError) => logger.error({ component: "access_approve", requestId, error: errorFields(releaseError) }, "Failed to release approval claim; request is stuck in 'approving' until restart"));
    throw error;
  }

  if (!(await db.globalRole.findUnique({ where: { slackUserId: req.requesterSlackUserId } }))) {
    await deletePolicyIfPresent(created.grant.netbirdPolicyId).catch(() => undefined);
    await db.accessGrant.update({ where: { id: created.grant.id }, data: { status: "revoked", revokedAt: new Date() } });
    await db.accessRequest.updateMany({ where: { id: requestId, status: "approving" }, data: { status: "cancelled", deniedAt: new Date() } });
    throw new Error(`<@${req.requesterSlackUserId}> was removed from NetBird JITA, so this access was taken back.`);
  }

  await db.accessRequest.update({ where: { id: requestId }, data: { status: "approved", approvedAt: new Date(), ...(via ? { approvedVia: via } : {}) } })
    .catch((error) => logger.error({ component: "access_approve", requestId, grantId: created.grant.id, error: errorFields(error) }, "Grant created but request record could not be marked approved"));

  const profile = req.profileId ? await getProfile(req.profileId).catch(() => null) : null;
  const granted = { targetKind: selection.targetKind, targetId: selection.targetId, targetLabel: created.targetLabel, protocol: created.protocol, ports: created.ports, sshLocalUsers: created.sshLocalUsers };
  return {
    ...(await requestFacts(req)),
    access: grantedAccessLabel(granted, grantMatchesProfile(profile, granted) ? profile.name : undefined),
    device: prettyName(created.peerLabel),
    duration: durationLabel(minutes),
    shortenedFrom: minutes < req.requestedDurationMinutes ? durationLabel(req.requestedDurationMinutes) : undefined,
    requires: postureCheckNames(selection.postureChecks),
    expiresAt
  };
}

export async function rejectAccess(requestId: string, approverSlackUserId: string): Promise<Decision> {
  const req = await pendingRequestFor(requestId, approverSlackUserId);

  const result = await db.accessRequest.updateMany({ where: { id: requestId, status: "pending", approverSlackUserId }, data: { status: "rejected", deniedAt: new Date() } });
  if (result.count !== 1) throw new Error(NOT_PENDING);
  return requestFacts(req);
}

export async function grantItems(): Promise<GrantItem[]> {
  const grants = await db.accessGrant.findMany({
    where: { OR: [{ status: "active", expiresAt: { gt: new Date() } }, { status: "revoke_failed" }] },
    orderBy: { expiresAt: "asc" },
    take: 50,
    include: { accessRequest: true }
  });
  const profiles = await profilesById(grants.map((g: any) => g.accessRequest?.profileId));
  const pending = new Map<string, any>();
  for (const e of await db.accessExtension.findMany({ where: { status: "pending" } })) pending.set(e.grantId, e);

  return grants.map((grant: any) => ({
    id: grant.id,
    peerId: String(grant.netbirdPeerId),
    access: grantAccess(grant, profiles.get(grant.accessRequest?.profileId)),
    device: prettyName(grant.netbirdPeerName ?? grant.netbirdPeerId),
    requires: postureCheckNames(parsePostureChecks(grant.postureChecks)),
    pendingExtension: pending.has(grant.id) ? { approverSlackUserId: pending.get(grant.id).approverSlackUserId, extendBy: durationLabel(pending.get(grant.id).extendMinutes) } : null,
    requesterSlackUserId: grant.accessRequest?.requesterSlackUserId ?? null,
    createdBySlackUserId: grant.createdBySlackUserId ?? null,
    expiresAt: grant.expiresAt,
    reason: grant.reason ? userText(grant.reason) : grant.reason,
    status: grant.status,
    revokeError: grant.revokeError ?? null
  }));
}


function grantAccess(grant: any, profile?: Profile | null): string {
  const granted = { targetKind: grant.targetKind, targetId: grant.targetId, targetLabel: grant.targetLabel, protocol: grant.policyProtocol, ports: grant.policyPorts, sshLocalUsers: grant.sshLocalUsers };
  const access = grantedAccessLabel(granted, grantMatchesProfile(profile, granted) ? profile.name : undefined);
  return String(grant.policyBidirectional) === "true" ? `${access} (two-way)` : access;
}

export async function describeGrantAccess(grant: any): Promise<string> {
  const profileId = grant.accessRequest?.profileId;
  return grantAccess(grant, profileId ? await getProfile(profileId).catch(() => null) : null);
}

export async function revokeAccessGrant(input: { grantId: string; actorSlackUserId: string }): Promise<{ text: string; access: string; device: string; requesterSlackUserId?: string | null }> {
  requireRole(input.actorSlackUserId, "admin");
  const grant = await db.accessGrant.findUnique({ where: { id: input.grantId }, include: { accessRequest: true } });
  if (!grant) throw new Error("Access grant not found.");
  if (!(LIVE_GRANT_STATUSES as readonly string[]).includes(grant.status)) throw new Error(`Access grant is ${grant.status}, not active.`);

  await deletePolicyIfPresent(grant.netbirdPolicyId);
  const ended = await db.accessGrant.updateMany({ where: { id: input.grantId, status: grant.status }, data: { status: "revoked", revokedAt: new Date(), revokeError: null } });
  if (ended.count !== 1) throw new Error("This access already ended.");

  const access = await describeGrantAccess(grant);
  const device = prettyName(grant.netbirdPeerName ?? grant.netbirdPeerId);
  return {
    requesterSlackUserId: grant.accessRequest?.requesterSlackUserId ?? null,
    access,
    device,
    text: [`*Access:* ${access}`, `*Device:* ${device}`].join("\n")
  };
}

export async function recoverInterruptedApprovals(): Promise<void> {
  const stuck = await db.accessRequest.findMany({ where: { status: "approving" }, include: { grants: true } });
  for (const req of stuck) {
    const grant = (req.grants ?? [])[0];
    // An auto-approval that never finished has nobody to approve it, so it fails instead of waiting forever.
    const fallback = req.approverSlackUserId === SYSTEM_ACTOR ? { status: "failed", deniedAt: new Date() } : { status: "pending" };
    // A recovered auto-approval still counts toward the daily limit.
    const approved = { status: "approved", approvedAt: grant?.grantedAt, ...(req.approverSlackUserId === SYSTEM_ACTOR ? { approvedVia: "auto" } : {}) };
    await db.accessRequest.update({ where: { id: req.id }, data: grant ? approved : fallback });
    logger.warn({ component: "access_approve", requestId: req.id, recoveredTo: grant ? "approved" : "pending" }, "Recovered access request interrupted mid-approval");
  }
}
