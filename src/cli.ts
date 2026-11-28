#!/usr/bin/env node
import { initDatabase, db } from "./db/index.js";
import { env } from "./config/env.js";
import { linkedNetBirdAccounts, loadRoleState, NO_NETBIRD_ACCOUNT, setGlobalRole, setNetBirdLink, setOwner, validateAssignableRole } from "./config/roles.js";
import { removeUser, resolveNetBirdAccounts } from "./commands/roles.js";
import { netbirdUserIdsByEmail, parseNetBirdAccounts, peersOwnedByEmail, peersOwnedByUserIds } from "./netbird/ownership.js";
import { slackEmailOf, slackUserIdByEmail } from "./utils/slack-users.js";

function usage(): never {
  console.log(`NetBird JITA CLI

Usage:
  netbird-jita user add --slack-user-email jane@example.com --role admin|user
  netbird-jita user remove --slack-user-email jane@example.com
  netbird-jita owner set --slack-user-email jane@example.com
  netbird-jita user link --slack-user-email jane@example.com --netbird-user-email jane@company.com
  netbird-jita user unlink --slack-user-email jane@example.com
  netbird-jita user no-netbird --slack-user-email jane@example.com
  netbird-jita user list
  netbird-jita db info
`);
  process.exit(1);
}

function flag(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  if (idx === -1) return undefined;
  return process.argv[idx + 1];
}

async function person(): Promise<{ email: string; id: string }> {
  const email = flag("--slack-user-email")?.trim();
  if (!email) usage();
  return { email, id: await slackUserIdByEmail(email, env.SLACK_BOT_TOKEN) };
}

const shown = (p: { email: string; id: string }) => `${p.email} (${p.id})`;

async function main() {
  await initDatabase();

  const [, , group, command] = process.argv;
  if (!group || ["-h", "--help", "help"].includes(group)) usage();

  if (group === "owner" && command === "set") {
    const who = await person();
    const { previous } = await setOwner(who.id);
    const before = previous ? `${(await slackEmailOf(previous, env.SLACK_BOT_TOKEN)) ?? "the previous owner"} (${previous})` : "";
    console.log(`OK: ${shown(who)} is now the owner.${before ? ` ${before} is now an admin.` : ""}`);
    return;
  }

  if (group === "user" && command === "add") {
    await loadRoleState();
    const role = validateAssignableRole(flag("--role") ?? "");
    const who = await person();
    await setGlobalRole(who.id, role);
    console.log(`OK: ${shown(who)} is now ${role}.`);
    return;
  }

  if (group === "user" && command === "remove") {
    await loadRoleState();
    const who = await person();
    const linked = linkedNetBirdAccounts(who.id);
    const peers = linked.length ? await peersOwnedByUserIds(linked.map((a) => a.id)).catch(() => []) : await peersOwnedByEmail(who.email).catch(() => []);
    const { text } = await removeUser(who.id, undefined, peers.map((p) => String(p.id)));
    console.log(`OK: ${text.replace(`<@${who.id}>`, shown(who)).replace(/<@(\w+)>/g, "$1")}`);
    return;
  }

  if (group === "user" && command === "no-netbird") {
    const who = await person();
    await setNetBirdLink(who.id, NO_NETBIRD_ACCOUNT);
    console.log(`OK: ${shown(who)} is marked as having no NetBird account.`);
    return;
  }

  if (group === "user" && (command === "link" || command === "unlink")) {
    await loadRoleState();
    let ids: string[] = [];
    if (command === "link") {
      const netbirdEmail = flag("--netbird-user-email")?.trim();
      if (!netbirdEmail) usage();
      ids = await netbirdUserIdsByEmail(netbirdEmail);
      if (!ids.length) throw new Error(`No active NetBird user has the email ${netbirdEmail}.`);
    }
    const who = await person();
    const accounts = await resolveNetBirdAccounts(ids);
    await setNetBirdLink(who.id, accounts);
    console.log(accounts.length
      ? `OK: ${shown(who)} now uses the devices of NetBird user ${accounts.map((a) => a.name).join(", ")}.`
      : `OK: ${shown(who)} is matched by Slack email again.`);
    return;
  }

  if (group === "user" && command === "list") {
    const users = await db.globalRole.findMany({ orderBy: { createdAt: "asc" } });
    if (!users.length) {
      console.log("No users configured.");
      return;
    }
    console.log("Email\tSlack User ID\tRole\tNetBird account\tCreated At");
    for (const user of users) {
      const email = (await slackEmailOf(user.slackUserId, env.SLACK_BOT_TOKEN)) ?? "-";
      const netbird = user.netbirdUsers === JSON.stringify(NO_NETBIRD_ACCOUNT)
        ? "none"
        : parseNetBirdAccounts(user.netbirdUsers).map((a) => `${a.name} (${a.id})`).join(", ") || "matched by email";
      console.log(`${email}\t${user.slackUserId}\t${user.role}\t${netbird}\t${user.createdAt instanceof Date ? user.createdAt.toISOString() : user.createdAt}`);
    }
    return;
  }

  if (group === "db" && command === "info") {
    console.log(`Users: ${await db.globalRole.count()}`);
    console.log(`Access requests: ${await db.accessRequest.count()}`);
    console.log(`Access grants: ${await db.accessGrant.count()}`);
    return;
  }

  usage();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
