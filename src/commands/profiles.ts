import { db } from "../db/index.js";
import { autoApproveUsersOf } from "./auto-approval.js";
import { parsePostureChecks, type PostureCheck } from "../netbird/posture.js";
import { getUserRole, PermissionDeniedError, requireRole } from "../config/roles.js";
import { normalizePolicyPortSpec, sameLocalUsers, storedLocalUsers, type TargetKind } from "../netbird/resources.js";
import { durationLabel, parseDurationToMinutes } from "../utils/duration.js";
import { userText } from "../utils/slack-format.js";
import { checkLength, MAX_DESCRIPTION_LENGTH, MAX_NAME_LENGTH } from "../utils/limits.js";

export type Profile = {
  id: string;
  name: string;
  description?: string | null;
  targetKind: TargetKind;
  targetId: string;
  targetLabel?: string | null;
  targetResourceType?: string | null;
  policyProtocol: string;
  policyPorts?: string | null;
  policyBidirectional?: string | boolean | null;
  postureChecks?: PostureCheck[] | string | null;
  sshLocalUsers?: string[] | string | null;
  maxDurationMinutes: number;
  autoApproveUsers?: string[] | string | null;
  autoApproveDailyLimit?: number | null;
};

type ProfileInput = Omit<Profile, "id" | "maxDurationMinutes" | "policyBidirectional" | "postureChecks" | "autoApproveUsers" | "autoApproveDailyLimit" | "sshLocalUsers"> & {
  postureChecks?: PostureCheck[];
  sshLocalUsers?: string[];
  autoApprove?: { users: string[]; dailyLimit?: number | null };
  id?: string;
  maxDurationText: string;
  bidirectional: boolean;
};

export function listProfiles(): Promise<Profile[]> {
  return db.accessProfile.findMany({ orderBy: { name: "asc" } });
}

export async function getProfile(id: string): Promise<Profile | null> {
  return (await db.accessProfile.findUnique({ where: { id } })) ?? null;
}

export async function findProfileByName(name: string): Promise<Profile | null> {
  const wanted = name.trim().toLowerCase();
  return (await listProfiles()).find((p) => p.name.toLowerCase() === wanted) ?? null;
}

/** What a profile grants, in words a requester reads: "TCP 22 to staging-dgraph, max 1 hour". */
export function profileSummary(p: Profile, withMax = true): string {
  if (p.targetKind === "cloud") {
    const what = `Cloud role ${userText(p.targetLabel ?? p.targetId)}`;
    return withMax ? `${what}, max ${durationLabel(p.maxDurationMinutes)}` : what;
  }
  const protocol = p.policyProtocol === "netbird-ssh" ? "NetBird SSH" : p.policyProtocol === "all" ? "All traffic" : p.policyProtocol.toUpperCase();
  const sshUsers = p.policyProtocol === "netbird-ssh" ? storedLocalUsers(p.sshLocalUsers) : [];
  const what = `${protocol}${p.policyPorts ? ` ${p.policyPorts}` : ""} to ${userText(p.targetLabel ?? p.targetId)}${sshUsers.length ? ` as ${sshUsers.map(userText).join(", ")}` : ""}`;
  return withMax ? `${what}, max ${durationLabel(p.maxDurationMinutes)}` : what;
}

export async function saveProfile(actorSlackUserId: string, input: ProfileInput): Promise<string> {
  return (await saveProfileDetailed(actorSlackUserId, input)).text;
}

/** saveProfile, also saying who lost auto-approval when an edit by someone other than the owner turned it off. */
export async function saveProfileDetailed(actorSlackUserId: string, input: ProfileInput): Promise<{ text: string; autoApprovalTurnedOff?: string[] }> {
  requireRole(actorSlackUserId, "admin");
  const name = input.name.trim();
  if (!name) throw new Error("Enter a profile name.");
  checkLength(name, MAX_NAME_LENGTH, "The name");
  checkLength(input.description?.trim(), MAX_DESCRIPTION_LENGTH, "The description");
  const duplicate = await findProfileByName(name);
  if (duplicate && duplicate.id !== input.id) throw new Error(`A profile named '${userText(duplicate.name)}' already exists.`);

  const cloud = input.targetKind === "cloud";
  const protocol = cloud ? "all" : input.policyProtocol.toLowerCase();
  const data = {
    name,
    description: input.description?.trim() || null,
    targetKind: input.targetKind,
    targetId: input.targetId,
    targetLabel: input.targetLabel ?? input.targetId,
    targetResourceType: input.targetResourceType ?? null,
    policyProtocol: protocol,
    policyPorts: protocol === "tcp" || protocol === "udp" ? normalizePolicyPortSpec(input.policyPorts) ?? null : null,
    policyBidirectional: protocol === "netbird-ssh" || input.targetKind === "resource" || cloud ? false : input.bidirectional,
    postureChecks: input.postureChecks?.length ? input.postureChecks : null,
    sshLocalUsers: protocol === "netbird-ssh" && input.sshLocalUsers?.length ? input.sshLocalUsers : null,
    maxDurationMinutes: parseDurationToMinutes(input.maxDurationText),
    ...autoApproveData(actorSlackUserId, input.autoApprove)
  };

  if (input.id) {
    const before = await getProfile(input.id);
    if (!before) throw new Error("Profile not found.");
    // Auto-approval was given for what the profile granted. If someone other than the owner changes that, it ends:
    // otherwise an admin on the list could widen the profile (say, to production) and approve themselves.
    const autoOff = !input.autoApprove && getUserRole(actorSlackUserId) !== "owner" && autoApproveUsersOf(before).length > 0 && grantsChanged(before, data);
    await db.accessProfile.update({ where: { id: input.id }, data: autoOff ? { ...data, autoApproveUsers: null, autoApproveDailyLimit: null } : data });
    return autoOff
      ? { text: `Updated access profile *${userText(name)}*. Auto-approval was turned off because the access changed; the owner can turn it back on.`, autoApprovalTurnedOff: autoApproveUsersOf(before) }
      : { text: `Updated access profile *${userText(name)}*.` };
  }
  await db.accessProfile.create({ data: { ...data, createdBySlackUserId: actorSlackUserId } });
  return { text: `Created access profile *${userText(name)}*.` };
}

function grantsChanged(before: Profile, after: Record<string, unknown>): boolean {
  const ids = (v: unknown) => parsePostureChecks(v).map((c) => c.id).sort().join(",");
  return before.targetKind !== after.targetKind
    || before.targetId !== after.targetId
    || (before.targetResourceType ?? null) !== (after.targetResourceType ?? null)
    || before.policyProtocol !== after.policyProtocol
    || (before.policyPorts ?? null) !== (after.policyPorts ?? null)
    || String(before.policyBidirectional) !== String(after.policyBidirectional)
    || ids(before.postureChecks) !== ids(after.postureChecks)
    || !sameLocalUsers(before.sshLocalUsers, after.sshLocalUsers)
    || Number(before.maxDurationMinutes) !== Number(after.maxDurationMinutes);
}

/**
 * The auto-approval columns to save, or nothing (keep what is there) when they were not part of the form.
 * Only the owner changes them, and nobody can auto-approve themselves: that would be approving their own access.
 */
function autoApproveData(actorSlackUserId: string, autoApprove: ProfileInput["autoApprove"]) {
  if (!autoApprove) return {};
  if (getUserRole(actorSlackUserId) !== "owner") throw new PermissionDeniedError("Only the owner can change who is auto-approved.");
  const users = [...new Set(autoApprove.users)];
  if (users.includes(actorSlackUserId)) throw new Error("You can't auto-approve yourself. Your requests need another admin's approval.");
  const unregistered = users.filter((u) => getUserRole(u) === "none");
  if (unregistered.length) throw new Error(`${unregistered.map((u) => `<@${u}>`).join(", ")} ${unregistered.length === 1 ? "isn't" : "aren't"} registered. Add them in /netbird users first.`);
  const limit = autoApprove.dailyLimit ?? null;
  if (limit !== null && (!Number.isInteger(limit) || limit <= 0)) throw new Error("Choose how many auto-approvals a day.");
  return { autoApproveUsers: users.length ? users : null, autoApproveDailyLimit: users.length ? limit : null };
}


export async function deleteProfile(actorSlackUserId: string, id: string): Promise<string> {
  requireRole(actorSlackUserId, "admin");
  const profile = await getProfile(id);
  if (!profile) throw new Error("Profile not found.");
  await db.accessProfile.delete({ where: { id } });
  return `✅ Deleted profile *${userText(profile.name)}*.`;
}
