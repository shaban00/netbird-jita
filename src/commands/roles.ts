import { removeFromAutoApproval } from "./auto-approval.js";
import { endAccessOf, offboardSummary, type Offboarded } from "./offboard.js";
import { NO_NETBIRD_ACCOUNT, removeGlobalRole, setGlobalRole, setNetBirdLink, validateAssignableRole } from "../config/roles.js";
import { userText } from "../utils/slack-format.js";
import { activeNetBirdUsers, netbirdUserName, type NetBirdAccount } from "../netbird/ownership.js";

export async function changeUserRole(actorSlackUserId: string, target: string, choice: string): Promise<string> {
  if (choice === "remove") return (await removeUser(target, actorSlackUserId)).text;
  const role = validateAssignableRole(choice);
  const targetId = await setGlobalRole(target, role, actorSlackUserId);
  return `<@${targetId}> is now *${role}*.`;
}

/** Marks someone as having no NetBird account: they have no devices, and the bot can tell they aren't granting their own access. */
export async function markNoNetBirdAccount(actorSlackUserId: string, target: string): Promise<string> {
  const targetId = await setNetBirdLink(target, NO_NETBIRD_ACCOUNT, actorSlackUserId);
  return `<@${targetId}> is marked as having no NetBird account.`;
}

/**
 * Removes someone from the bot and ends their access: live grants revoked, pending requests cancelled, and they're taken
 * off every auto-approve list. `messages` are approvers' DMs to update. Pass the actor for Slack; the CLI omits it.
 */
export async function removeUser(target: string, actorSlackUserId?: string, devicePeerIds: string[] = []): Promise<{ text: string; offboarded: Offboarded }> {
  const targetId = await removeGlobalRole(target, actorSlackUserId);
  await removeFromAutoApproval(targetId);
  const offboarded = await endAccessOf(targetId, devicePeerIds);
  return { text: [`Removed <@${targetId}>. They no longer have bot access.`, offboardSummary(offboarded)].filter(Boolean).join(" "), offboarded };
}

export async function resolveNetBirdAccounts(ids: string[]): Promise<NetBirdAccount[]> {
  if (!ids.length) return [];
  const users = new Map((await activeNetBirdUsers()).map((u) => [String(u.id), u]));
  return ids.map((id) => {
    const user = users.get(id);
    if (!user) throw new Error("That NetBird account no longer exists or isn't active. Pick another one.");
    return { id, name: netbirdUserName(user) };
  });
}

/**
 * Links (or with no IDs, unlinks) a user's NetBird account(s) from Slack. `actorAccountIds` are the NetBird accounts of
 * the person linking: they can't link someone to their own account (that would let them approve their own device).
 */
export async function linkNetBirdAccounts(actorSlackUserId: string, target: string, ids: string[], actorAccountIds: string[] = []): Promise<{ text: string; accounts: NetBirdAccount[] }> {
  if (ids.some((id) => actorAccountIds.includes(id))) throw new Error("You can't link someone to your own NetBird account.");
  const accounts = await resolveNetBirdAccounts(ids);
  const targetId = await setNetBirdLink(target, accounts, actorSlackUserId);
  const text = accounts.length
    ? `<@${targetId}>'s devices now come from NetBird account *${accounts.map((a) => userText(a.name)).join(", ")}*.`
    : `<@${targetId}>'s devices are now matched by their Slack email.`;
  return { text, accounts };
}
