import { db } from "../db/index.js";
import { serialized } from "../utils/serialize.js";
import { removeFromAutoApproval } from "../commands/auto-approval.js";
import { errorFields, logger } from "../utils/logger.js";
import { COMMANDS } from "../commands/catalog.js";
import { parseNetBirdAccounts, type NetBirdAccount } from "../netbird/ownership.js";

const roleRank: Record<Role, number> = { none: 0, user: 1, admin: 2, owner: 3 };
const NOT_REGISTERED = "You're not registered yet. Ask an admin to add you.";
const OWNER_PROTECTED = "That's the owner. Ownership can only be transferred by the owner.";

/** "owner" is an admin who also manages admins and can transfer ownership. There is exactly one. */
export type Role = "none" | "user" | "admin" | "owner";
type AssignableRole = "user" | "admin";

/** Admins and the owner: can approve, grant, and manage access. */
export function isAdminRole(role: Role): boolean {
  return roleRank[role] >= roleRank.admin;
}

/** "a user", "an admin", "the owner". */
function roleWithArticle(role: Role): string {
  return role === "owner" ? "the owner" : `${role === "admin" ? "an" : "a"} ${role}`;
}
/** A registered user tried something their role doesn't allow. */
export class PermissionDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermissionDeniedError";
  }
}

let roleCache = new Map<string, Role>();
/** NetBird users each Slack user is linked to by an admin. Missing or empty: match by Slack email. */
let linkCache = new Map<string, NetBirdAccount[]>();
/** People marked as having no NetBird account at all (stored as the JSON string "none"). */
let noAccountCache = new Set<string>();
/** Stored in netbird_users for someone marked as having no NetBird account. */
export const NO_NETBIRD_ACCOUNT = "none";
let roleCacheLoaded = false;
const SLACK_MEMBER_ID_RE = /^[UW][A-Z0-9]{2,}$/;
const SLACK_MENTION_RE = /^<@([UW][A-Z0-9]+)(?:\|[^>]+)?>$/;

function isValidSlackMemberId(value: string): boolean { return SLACK_MEMBER_ID_RE.test(value.trim()); }

function normalizeSlackUserId(value: string): string {
  const trimmed = value.trim();
  const mention = trimmed.match(SLACK_MENTION_RE);
  const normalized = mention?.[1] ?? trimmed;
  if (!isValidSlackMemberId(normalized)) throw new Error(`Invalid Slack user reference '${value}'. Use Slack's user picker or a member ID like U123... .`);
  return normalized;
}

export async function loadRoleState(): Promise<void> {
  let dbRoles: any[];
  try {
    dbRoles = await db.globalRole.findMany();
  } catch (error) {
    // Never fall back to "everyone is unregistered". Keep the last good state if there is one.
    if (!roleCacheLoaded) throw error;
    logger.warn({ component: "roles", error: errorFields(error) }, "Failed to reload roles; using last known role state");
    return;
  }
  const next = new Map<string, Role>();
  const links = new Map<string, NetBirdAccount[]>();
  const none = new Set<string>();
  for (const row of dbRoles) {
    if (!isValidSlackMemberId(row.slackUserId)) continue;
    next.set(row.slackUserId, row.role === "owner" ? "owner" : row.role === "admin" ? "admin" : "user");
    if (row.netbirdUsers === JSON.stringify(NO_NETBIRD_ACCOUNT)) none.add(row.slackUserId);
    const accounts = parseNetBirdAccounts(row.netbirdUsers);
    if (accounts.length) links.set(row.slackUserId, accounts);
  }
  roleCache = next;
  linkCache = links;
  noAccountCache = none;
  roleCacheLoaded = true;
  logger.debug({ component: "roles", dbRoleCount: dbRoles.length }, "Role state loaded");
}

export function getUserRole(slackUserId: string): Role {
  const userId = normalizeSlackUserId(slackUserId);
  return roleCache.get(userId) ?? "none";
}

export function linkedNetBirdAccounts(slackUserId: string): NetBirdAccount[] {
  return linkCache.get(slackUserId) ?? [];
}

export function hasNoNetBirdAccount(slackUserId: string): boolean {
  return noAccountCache.has(slackUserId);
}

export function registeredUsers(): Array<{ slackUserId: string; role: Exclude<Role, "none"> }> {
  return Array.from(roleCache.entries())
    .map(([slackUserId, role]) => ({ slackUserId, role: role as Exclude<Role, "none"> }))
    .sort((a, b) => a.slackUserId.localeCompare(b.slackUserId));
}

export function ownerUserId(): string | undefined {
  return Array.from(roleCache.entries()).find(([, role]) => role === "owner")?.[0];
}

/** Everyone who can approve: admins and the owner. */
export function adminUserIds(): string[] {
  return Array.from(roleCache.entries())
    .filter(([, role]) => isAdminRole(role))
    .map(([slackUserId]) => slackUserId)
    .sort()
    .slice(0, 100);
}

export function requireRole(slackUserId: string, required: Role) {
  const actual = getUserRole(slackUserId);
  if (roleRank[actual] < roleRank[required]) {
    if (actual === "none") throw new Error(NOT_REGISTERED);
    const who = required === "owner" ? "the owner" : `${required}s`;
    throw new PermissionDeniedError(`Only ${who} can do that. You're ${roleWithArticle(actual)}.`);
  }
}

/** Roles that can be given with a role change. The owner role only moves by transfer (or the CLI's `owner set`). */
export function validateAssignableRole(role: string): AssignableRole {
  const normalized = role.toLowerCase();
  if (normalized === "owner") throw new Error("There is only one owner. The owner can transfer ownership instead.");
  if (!["user", "admin"].includes(normalized)) throw new Error("Assignable roles are user and admin.");
  return normalized as AssignableRole;
}

/**
 * The rules for changing someone else from Slack: admins manage users; only the owner adds, changes, or removes admins;
 * nobody changes the owner.
 */
function checkCanManage(target: string, newRole: AssignableRole | "remove", actorSlackUserId?: string) {
  const current = getUserRole(target);
  if (current === "owner") throw new Error(actorSlackUserId ? OWNER_PROTECTED : "That's the owner. Make someone else the owner first with `netbird-jita owner set`.");
  if (!actorSlackUserId) return;
  requireRole(actorSlackUserId, "admin");
  if ((current === "admin" || newRole === "admin") && getUserRole(actorSlackUserId) !== "owner") {
    throw new PermissionDeniedError("Only the owner can add, change, or remove admins.");
  }
}

export function setGlobalRole(targetSlackUserId: string, role: AssignableRole, actorSlackUserId?: string): Promise<string> {
  return serialized("roles", async () => {
    await loadRoleState();
    return setGlobalRoleNow(targetSlackUserId, role, actorSlackUserId);
  });
}

async function setGlobalRoleNow(targetSlackUserId: string, role: AssignableRole, actorSlackUserId?: string): Promise<string> {
  if (actorSlackUserId) requireRole(actorSlackUserId, "admin");
  const target = normalizeSlackUserId(targetSlackUserId);
  if (actorSlackUserId && target === actorSlackUserId) throw new Error("You can't change your own role from Slack. Ask the owner, or use the container CLI.");
  checkCanManage(target, role, actorSlackUserId);
  await db.globalRole.upsert({ where: { slackUserId: target }, update: { role }, create: { slackUserId: target, role } });
  await loadRoleState();
  return target;
}

export function removeGlobalRole(targetSlackUserId: string, actorSlackUserId?: string): Promise<string> {
  return serialized("roles", async () => {
    await loadRoleState();
    return removeGlobalRoleNow(targetSlackUserId, actorSlackUserId);
  });
}

async function removeGlobalRoleNow(targetSlackUserId: string, actorSlackUserId?: string): Promise<string> {
  if (actorSlackUserId) requireRole(actorSlackUserId, "admin");
  const target = normalizeSlackUserId(targetSlackUserId);
  if (actorSlackUserId && target === actorSlackUserId) throw new Error("You can't remove yourself from Slack. Use the container CLI for emergency role changes.");
  checkCanManage(target, "remove", actorSlackUserId);
  await db.globalRole.delete({ where: { slackUserId: target } });
  await loadRoleState();
  return target;
}

export function setNetBirdLink(targetSlackUserId: string, accounts: NetBirdAccount[] | typeof NO_NETBIRD_ACCOUNT, actorSlackUserId?: string): Promise<string> {
  return serialized("roles", async () => {
    await loadRoleState();
    return setNetBirdLinkNow(targetSlackUserId, accounts, actorSlackUserId);
  });
}

/**
 * Links a registered user to NetBird user(s), so their devices are found even when the NetBird email differs from Slack.
 */
async function setNetBirdLinkNow(targetSlackUserId: string, accounts: NetBirdAccount[] | typeof NO_NETBIRD_ACCOUNT, actorSlackUserId?: string): Promise<string> {
  if (actorSlackUserId) requireRole(actorSlackUserId, "admin");
  const target = normalizeSlackUserId(targetSlackUserId);
  if (actorSlackUserId && target === actorSlackUserId) throw new Error("You can't link your own NetBird account. Ask another admin, or use the container CLI.");
  if (!roleCache.has(target)) throw new Error(`<@${target}> isn't registered. Add them first.`);
  // Linking decides whose devices count as theirs, so an admin's or the owner's link is the owner's call.
  if (actorSlackUserId && isAdminRole(getUserRole(target)) && getUserRole(actorSlackUserId) !== "owner") {
    throw new PermissionDeniedError("Only the owner can link an admin's NetBird account.");
  }
  if (accounts === NO_NETBIRD_ACCOUNT) {
    await db.globalRole.update({ where: { slackUserId: target }, data: { netbirdUsers: JSON.stringify(NO_NETBIRD_ACCOUNT) } });
    await loadRoleState();
    return target;
  }
  const unique = [...new Map(accounts.map((a) => [a.id, a])).values()];
  // One NetBird account belongs to one person: linking it to a second Slack user would let them approve each other's devices.
  for (const account of unique) {
    const other = [...linkCache.entries()].find(([slackUserId, linked]) => slackUserId !== target && linked.some((a) => a.id === account.id));
    if (other) throw new Error(`That NetBird account is already linked to <@${other[0]}>.`);
  }
  await db.globalRole.update({ where: { slackUserId: target }, data: { netbirdUsers: unique.length ? JSON.stringify(unique) : null } });
  await loadRoleState();
  return target;
}

export function transferOwnership(actorSlackUserId: string, targetSlackUserId: string): Promise<string> {
  return serialized("roles", async () => {
    await loadRoleState();
    return transferOwnershipNow(actorSlackUserId, targetSlackUserId);
  });
}

// Whoever becomes owner is taken off every auto-approve list: the owner decides those lists, so being on one would be
// approving their own access.

/** The owner hands ownership to an admin and becomes an admin */
async function transferOwnershipNow(actorSlackUserId: string, targetSlackUserId: string): Promise<string> {
  requireRole(actorSlackUserId, "owner");
  const target = normalizeSlackUserId(targetSlackUserId);
  if (target === actorSlackUserId) throw new Error("You're already the owner.");
  if (getUserRole(target) !== "admin") throw new Error(`<@${target}> must be an admin first. Make them an admin, then transfer ownership.`);
  const done = await db.globalRole.transferOwnership(actorSlackUserId, target);
  await loadRoleState();
  if (!done) throw new Error("Ownership could not be transferred because roles changed in the meantime. Run `/netbird users` again.");
  await removeFromAutoApproval(target);
  return target;
}

export function setOwner(targetSlackUserId: string): Promise<{ owner: string; previous?: string }> {
  return serialized("roles", () => setOwnerNow(targetSlackUserId));
}

async function setOwnerNow(targetSlackUserId: string): Promise<{ owner: string; previous?: string }> {
  const target = normalizeSlackUserId(targetSlackUserId);
  await loadRoleState();
  const previous = ownerUserId();
  await db.globalRole.demoteOtherOwners(target);
  await db.globalRole.upsert({ where: { slackUserId: target }, update: { role: "owner" }, create: { slackUserId: target, role: "owner" } });
  await loadRoleState();
  await removeFromAutoApproval(target);
  return { owner: target, previous: previous !== target ? previous : undefined };
}

export function roleAccessSummary(slackUserId: string): string {
  const role = getUserRole(slackUserId);
  // Unregistered users can only run help, so listing commands would just repeat it.
  if (role === "none") return NOT_REGISTERED;
  const intro = [role === "owner" ? "You're the *owner*." : `You're ${role === "admin" ? "an" : "a"} *${role}*.`];
  const commands = COMMANDS.filter((c) => roleRank[role] >= roleRank[c.role]).map((c) => `• \`/netbird ${c.name}\` — ${c.description}`);
  return [...intro, "", "*Commands you can run:*", ...commands].join("\n");
}
