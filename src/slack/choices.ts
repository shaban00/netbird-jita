import { env } from "../config/env.js";
import { adminUserIds, requireRole, type Role } from "../config/roles.js";
import { db } from "../db/index.js";
import { netbirdDestinationOptionGroups, netbirdPeerOptions, netbirdUserOptions, peerOptions, postureCheckOptions } from "../netbird/options.js";
import { activeNetBirdUsers, allPeers, NoNetBirdAccountError } from "../netbird/ownership.js";
import { listPostureChecks } from "../netbird/posture.js";
import { elapsedMs, logger, userMessage } from "../utils/logger.js";
import { MATCH_BY_EMAIL, NO_ACCOUNT } from "./modals.js";
import { slackUserLabel } from "../utils/slack-users.js";
import { slackUserPeers } from "../workflows/modal-submissions.js";

const INLINE_WAIT_MS = 1500;
const MAX_INLINE = 100;
const EXTERNAL = new Set(["external_select", "multi_external_select"]);

type SlackOption = { text: { type: "plain_text"; text: string }; value: string };
type Choices = { options: SlackOption[] } | { option_groups: Array<{ label: { type: "plain_text"; text: string }; options: SlackOption[] }> };
type ChoiceContext = { userId: string; metadata: Record<string, any>; client: any };
type Loader = (query: string, ctx: ChoiceContext) => Promise<Choices>;


function problemOption(error: unknown, noAccountText: string): Choices {
  const text = error instanceof NoNetBirdAccountError ? noAccountText : userMessage(error);
  return { options: [{ text: { type: "plain_text", text: `⚠️ ${text}`.slice(0, 75) }, value: "unavailable" }] };
}

export const OPTION_LOADERS: Record<string, Loader> = {
  netbird_source_peer_select: async (query) => ({ options: await netbirdPeerOptions(query) }),

  netbird_my_peer_select: async (query, ctx) => {
    try {
      return { options: peerOptions(await slackUserPeers(ctx.client, ctx.userId), query) };
    } catch (error) {
      return problemOption(error, "No NetBird account found for you. Ask an admin to link it");
    }
  },

  netbird_requester_peer_select: async (query, ctx) => {
    if (!env.ENFORCE_PEER_OWNERSHIP) return { options: peerOptions(await allPeers(), query) };
    try {
      const requestId = ctx.metadata.requestId;
      const request = requestId ? await db.accessRequest.findUnique({ where: { id: requestId } }) : null;
      if (!request || request.approverSlackUserId !== ctx.userId) throw new Error("Request not found.");
      return { options: peerOptions(await slackUserPeers(ctx.client, request.requesterSlackUserId), query) };
    } catch (error) {
      return problemOption(error, "The requester has no NetBird account");
    }
  },

  netbird_destination_select: async (query) => ({ option_groups: await netbirdDestinationOptionGroups(query) }),

  netbird_posture_check_select: async (query) => {
    try {
      return { options: postureCheckOptions(await listPostureChecks(), query) };
    } catch (error) {
      return problemOption(error, "Could not load posture checks");
    }
  },

  netbird_user_account_select: async (query) => {
    const q = query.trim().toLowerCase();
    const fixed = [MATCH_BY_EMAIL, NO_ACCOUNT]
      .filter((o) => !q || o.label.toLowerCase().includes(q))
      .map((o) => ({ text: { type: "plain_text" as const, text: o.label }, value: o.value }));
    try {
      return { options: [...fixed, ...netbirdUserOptions(await activeNetBirdUsers(), query)].slice(0, 100) };
    } catch {
      return { options: fixed };
    }
  },

  netbird_admin_user_select: async (query, ctx) => {
    const q = query.trim().toLowerCase();
    const options: SlackOption[] = [];
    for (const slackUserId of adminUserIds().filter((id) => id !== ctx.userId)) {
      const label = await slackUserLabel(ctx.client, slackUserId);
      if (q && !`${label} ${slackUserId}`.toLowerCase().includes(q)) continue;
      options.push({ text: { type: "plain_text", text: label.slice(0, 75) }, value: slackUserId });
    }
    return { options: options.sort((a, b) => a.text.text.localeCompare(b.text.text)).slice(0, 100) };
  }
};

/**
 * Who may see each list. NetBird's peers, users (with emails), groups, resources, and posture checks are for admins;
 * people requesting access only see their own devices and the approvers.
 */
const REQUIRED_ROLE: Record<string, Role> = {
  netbird_my_peer_select: "user",
  netbird_admin_user_select: "user",
  netbird_source_peer_select: "admin",
  netbird_requester_peer_select: "admin",
  netbird_destination_select: "admin",
  netbird_posture_check_select: "admin",
  netbird_user_account_select: "admin"
};

export async function loadChoices(actionId: string, query: string, ctx: ChoiceContext): Promise<Choices> {
  const load = OPTION_LOADERS[actionId];
  const required = REQUIRED_ROLE[actionId];
  if (!load || !required || !hasRole(ctx.userId, required)) return { options: [] };
  return load(query, ctx);
}

function hasRole(slackUserId: string, required: Role): boolean {
  try {
    requireRole(slackUserId, required);
    return true;
  } catch {
    return false;
  }
}

function optionCount(choices: Choices): number {
  return "options" in choices ? choices.options.length : choices.option_groups.reduce((n, g) => n + g.options.length, 0);
}

function allOptions(choices: Choices): SlackOption[] {
  return "options" in choices ? choices.options : choices.option_groups.flatMap((g) => g.options);
}

function externalElements(view: any): any[] {
  const out: any[] = [];
  for (const block of view?.blocks ?? []) {
    for (const element of [block.element, block.accessory, ...(block.elements ?? [])]) {
      if (element && EXTERNAL.has(element.type) && OPTION_LOADERS[element.action_id]) out.push(element);
    }
  }
  return out;
}

function convert(element: any, choices: Choices): boolean {
  const count = optionCount(choices);
  if (count === 0 || count >= MAX_INLINE) return false;
  const byValue = new Map(allOptions(choices).map((o) => [o.value, o]));
  const multi = element.type === "multi_external_select";
  let initial: any;
  if (multi && element.initial_options) {
    initial = element.initial_options.map((o: any) => byValue.get(o.value));
    if (initial.some((o: any) => !o)) return false;
  } else if (!multi && element.initial_option) {
    initial = byValue.get(element.initial_option.value);
    if (!initial) return false;
  }
  element.type = multi ? "multi_static_select" : "static_select";
  delete element.min_query_length;
  if ("options" in choices) element.options = choices.options;
  else element.option_groups = choices.option_groups;
  if (initial) element[multi ? "initial_options" : "initial_option"] = initial;
  return true;
}

export async function inlineChoices<T>(view: T, ctx: { userId: string; client: any }): Promise<T> {
  const elements = externalElements(view);
  if (!elements.length) return view;
  const startedAt = process.hrtime.bigint();
  let metadata: Record<string, any> = {};
  try {
    metadata = JSON.parse((view as any).private_metadata || "{}");
  } catch {
    // no metadata: loaders that need it report the problem in their list
  }
  const full: ChoiceContext = { ...ctx, metadata };
  const timeout = new Promise<undefined>((resolve) => { setTimeout(resolve, INLINE_WAIT_MS); });
  const results = await Promise.all(elements.map((element) =>
    Promise.race([loadChoices(element.action_id, "", full).catch(() => undefined), timeout])
  ));
  const inlined: string[] = [];
  elements.forEach((element, i) => {
    const choices = results[i];
    if (choices && convert(element, choices)) inlined.push(element.action_id);
  });
  logger.debug({ component: "slack_options", userId: ctx.userId, inlined, total: elements.length, durationMs: elapsedMs(startedAt) }, "Built dropdown options into the form");
  return view;
}
