import { db } from "../db/index.js";
import { jsonList } from "../utils/json-list.js";
import { userText } from "../utils/slack-format.js";
import type { Profile } from "./profiles.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const DUPLICATE_ACCESS = "You already have this access on this device. Use Request extension.";

export type AutoApproval = { auto: true } | { auto: false; reason?: string };

export function autoApproveUsersOf(profile: { autoApproveUsers?: unknown } | null | undefined): string[] {
  return jsonList(profile?.autoApproveUsers).filter((id): id is string => typeof id === "string" && /^[UW][A-Z0-9]+$/.test(id));
}

export async function removeFromAutoApproval(slackUserId: string): Promise<void> {
  for (const profile of await db.accessProfile.findMany()) {
    const users = autoApproveUsersOf(profile);
    if (!users.includes(slackUserId)) continue;
    const rest = users.filter((u) => u !== slackUserId);
    await db.accessProfile.update({ where: { id: profile.id }, data: { autoApproveUsers: rest.length ? rest : null, ...(rest.length ? {} : { autoApproveDailyLimit: null }) } });
  }
}

/** Auto-approvals this person used for this profile in the last 24 hours: approved requests plus approved extensions. */
async function autoApprovalsUsedToday(profileId: string, requesterSlackUserId: string, now = new Date()): Promise<number> {
  const since = new Date(now.getTime() - DAY_MS);
  const requests = await db.accessRequest.findMany({ where: { requesterSlackUserId, profileId, approvedVia: "auto", approvedAt: { gte: since } } });
  const extensions = await db.accessExtension.findMany({ where: { requesterSlackUserId, approvedVia: "auto", decidedAt: { gte: since } } });
  let fromProfile = 0;
  for (const extension of extensions) {
    const grant = await db.accessGrant.findUnique({ where: { id: extension.grantId }, include: { accessRequest: true } });
    if (grant?.accessRequest?.profileId === profileId) fromProfile++;
  }
  return requests.length + fromProfile;
}

function dailyLimitReached(profile: Profile, used: number): string | undefined {
  const limit = profile.autoApproveDailyLimit;
  if (!limit || used < limit) return undefined;
  return `You've used today's ${limit} auto-approval${limit === 1 ? "" : "s"} for ${userText(profile.name)}.`;
}

export async function duplicateAccess(profileId: string, requesterSlackUserId: string, peerId: string): Promise<boolean> {
  const requests = await db.accessRequest.findMany({ where: { requesterSlackUserId, profileId, status: "approved" }, include: { grants: true } });
  const now = new Date();
  return requests.some((r: any) => (r.grants ?? []).some((g: any) => g.status === "active" && new Date(g.expiresAt) > now && g.netbirdPeerId === peerId));
}

export async function autoApprovalForRequest(profile: Profile | null | undefined, requesterSlackUserId: string): Promise<AutoApproval> {
  if (!profile || !autoApproveUsersOf(profile).includes(requesterSlackUserId)) return { auto: false };
  const reason = dailyLimitReached(profile, await autoApprovalsUsedToday(profile.id, requesterSlackUserId));
  return reason ? { auto: false, reason } : { auto: true };
}

export async function autoApprovalForExtension(profile: Profile | null | undefined, requesterSlackUserId: string): Promise<AutoApproval> {
  if (!profile || !autoApproveUsersOf(profile).includes(requesterSlackUserId)) return { auto: false };
  const reason = dailyLimitReached(profile, await autoApprovalsUsedToday(profile.id, requesterSlackUserId));
  return reason ? { auto: false, reason } : { auto: true };
}
