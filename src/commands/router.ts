import { slackUserPeers } from "../workflows/modal-submissions.js";
import { inlineChoices } from "../slack/choices.js";
import type { AllMiddlewareArgs, SlackCommandMiddlewareArgs } from "@slack/bolt";
import { registeredUsers, requireRole, roleAccessSummary, getUserRole } from "../config/roles.js";
import { COMMANDS, type CommandName } from "./catalog.js";
import { accessRequestItems, approvalItems, grantItems } from "./access.js";
import { listProfiles } from "./profiles.js";
import { pendingExtensionsFor } from "./extensions.js";
import {
  accessApprovalsModalView, accessGrantModalView, accessRequestModalView, accessRequestsModalView, activeGrantsModalView,
  profilesModalView, usersModalView, type ModalMetadata
} from "../slack/modals.js";

type Ctx = SlackCommandMiddlewareArgs & AllMiddlewareArgs;

function resolveCommand(text: string): CommandName {
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length || words.includes("--help") || words[1] === "help") return "help";
  const name = COMMANDS.find((c) => c.name === words[0])?.name;
  if (name) return name;
  throw new Error(`\`/netbird ${text.trim()}\` isn't a command. Run \`/netbird help\` to see the ones you can use.`);
}

const MODALS: Record<Exclude<CommandName, "help">, (metadata: ModalMetadata, userId: string, client: any) => Promise<object>> = {
  request: async (metadata) => accessRequestModalView({ metadata, profiles: await listProfiles() }),
  requests: async (metadata, userId) => accessRequestsModalView({ metadata, requests: await accessRequestItems(userId) }),
  approvals: async (metadata, userId) => accessApprovalsModalView({ metadata, requests: await approvalItems(userId), extensions: await pendingExtensionsFor(userId) }),
  grant: async (metadata) => accessGrantModalView({ metadata }),
  grants: async (metadata, userId, client) => activeGrantsModalView({
    metadata, grants: await grantItems(), viewerSlackUserId: userId,
    viewerPeerIds: (await Promise.race([
      slackUserPeers(client, userId).catch(() => []),
      new Promise<[]>((resolve) => { setTimeout(() => resolve([]), 1500); })
    ])).map((p: any) => String(p.id))
  }),
  profiles: async (metadata) => profilesModalView({ metadata, profiles: await listProfiles() }),
  users: async (metadata, userId) => usersModalView({ metadata, users: registeredUsers(), viewerSlackUserId: userId, viewerRole: getUserRole(userId) })
};

export async function routeNetBirdCommand(ctx: Ctx) {
  const { command } = ctx;
  const name = resolveCommand(command.text);
  requireRole(command.user_id, COMMANDS.find((c) => c.name === name)!.role);

  if (name === "help") {
    await ctx.respond({ response_type: "ephemeral", mrkdwn: true, text: roleAccessSummary(command.user_id) });
    return;
  }

  const metadata: ModalMetadata = { channelId: command.channel_id };
  const view = await MODALS[name](metadata, command.user_id, ctx.client);
  await ctx.client.views.open({ trigger_id: command.trigger_id, view: (await inlineChoices(view, { userId: command.user_id, client: ctx.client })) as any });
}
