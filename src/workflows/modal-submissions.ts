import { env } from "../config/env.js";
import { getUserRole, hasNoNetBirdAccount, isAdminRole, linkedNetBirdAccounts, ownerUserId, transferOwnership, PermissionDeniedError, registeredUsers, requireRole, roleAccessSummary } from "../config/roles.js";
import { db } from "../db/index.js";
import { audit } from "./audit.js";
import { autoApprovalForRequest, duplicateAccess } from "../commands/auto-approval.js";
import { errorFields, errorMessage, logger, userMessage } from "../utils/logger.js";
import { parseDurationToMinutes } from "../utils/duration.js";
import {
  accessRequest, accessRequestItems, approvalItem, approvalItems, approvalMessageOf, approveAccess, cancelAccessRequest, changeAccessRequestApprover,
  describeGrantAccess, directGrantAccess, grantItems, profileSelection, rejectAccess, revokeAccessGrant, setApprovalMessage,
  type AccessSelection, type ApprovalItem, type Decision, type MessageRef
} from "../commands/access.js";
import { clip, slackDateWithRemaining, SYSTEM_ACTOR, userText } from "../utils/slack-format.js";
import { slackUserLabel } from "../utils/slack-users.js";
import { deleteProfile, findProfileByName, getProfile, listProfiles, saveProfileDetailed } from "../commands/profiles.js";
import { changeUserRole, linkNetBirdAccounts, markNoNetBirdAccount, removeUser, resolveNetBirdAccounts } from "../commands/roles.js";
import { offboardSummary } from "../commands/offboard.js";
import { normalizePolicyPortSpec, parseLocalUsers } from "../netbird/resources.js";
import { parseDestinationOptionValue, parsePeerOptionValue } from "../netbird/options.js";
import { allPeers, netbirdUserIdsByEmail, NoNetBirdAccountError, peersOwnedByEmail, peersOwnedByUserIds } from "../netbird/ownership.js";
import { inlineChoices } from "../slack/choices.js";
import type { PostureCheck } from "../netbird/posture.js";
import {
  approveExtension, closePendingExtensions, extendableGrant, extendGrantDirectly, extensionLimitMinutes, extensionMessageOf,
  pendingExtensionsFor, rejectExtension, requestExtension, setExtensionMessage, type ExtensionFacts, OWN_GRANT, extensionAutoApproval } from "../commands/extensions.js";
import type { NetBirdObject } from "../netbird/types.js";
import {
  accessApprovalsModalView, accessCancelRequestModalView, accessChangeApproverModalView, accessGrantModalView,
  accessRejectModalView, accessRequestModalView, extensionApprovalBlocks, extensionRequestModalView, grantExtendModalView, isCloudDestination, accessReviewModalView, accessRevokeGrantModalView, addUserModalView, messageModalView, userNetBirdModalView, userRoleModalView, approvalBlocks, CUSTOM_PROFILE, durationLabel,
  profileEditModalView, profilesModalView, usersModalView,
  NETBIRD_ACCESS_GRANT_MODAL_CALLBACK_ID, NETBIRD_ACCESS_REQUEST_MODAL_CALLBACK_ID, NETBIRD_ACCESS_REVIEW_MODAL_CALLBACK_ID, NETBIRD_PROFILE_EDIT_MODAL_CALLBACK_ID, type ModalMetadata
} from "../slack/modals.js";

const DEVICE_NOT_YOURS_ANYMORE = "This device isn't registered to you in NetBird anymore, so the access can't be extended.";
const NEEDS_NETBIRD_ACCOUNT = "No NetBird user has this person's Slack email. Pick their NetBird account, or No NetBird account.";
const OWN_DEVICE_APPROVAL = "You can't approve access for your own device. Ask another admin.";
const OWN_DEVICE = "You can't give access to your own device. Ask another admin.";

export type SlackApiClient = {
  chat: {
    postEphemeral(input: { channel: string; user: string; text: string }): Promise<unknown>;
    postMessage(input: { channel: string; text: string; blocks?: object[]; mrkdwn?: boolean; unfurl_links?: boolean; unfurl_media?: boolean }): Promise<{ channel?: string; ts?: string } | unknown>;
    update(input: { channel: string; ts: string; text: string; blocks: object[] }): Promise<unknown>;
  };
  conversations: { open(input: { users: string }): Promise<{ channel?: { id?: string } }> };
  users: { info(input: { user: string }): Promise<{ user?: { name?: string; real_name?: string; profile?: { email?: string; display_name?: string; real_name?: string } } }> };
  views: {
    open(input: { trigger_id: string; view: object }): Promise<unknown>;
    push(input: { trigger_id: string; view: object }): Promise<unknown>;
    update(input: { view_id: string; view: object }): Promise<unknown>;
  };
};

type ActionInput = { client: SlackApiClient; body: any };
type SubmissionInput = ActionInput & { view: any };
type Errors = Record<string, string>;

export async function dmUser(client: SlackApiClient, slackUserId: string, text: string, blocks?: object[]): Promise<MessageRef | null> {
  const dm = await client.conversations.open({ users: slackUserId });
  if (!dm?.channel?.id) throw new Error(`Could not open a DM with ${slackUserId}.`);
  const sent = await client.chat.postMessage({ channel: dm.channel.id, text, ...(blocks ? { blocks } : {}), mrkdwn: true, unfurl_links: false, unfurl_media: false }) as { channel?: string; ts?: string } | undefined;
  return sent?.ts ? { channel: sent.channel ?? dm.channel.id, ts: sent.ts } : null;
}

async function replyToUser(client: SlackApiClient, channelId: string | undefined, slackUserId: string, text: string): Promise<void> {
  if (channelId) {
    try {
      await client.chat.postEphemeral({ channel: channelId, user: slackUserId, text });
      return;
    } catch (error) {
      logger.debug({ component: "slack_reply", channelId, userId: slackUserId, error: errorFields(error) }, "Ephemeral reply failed; falling back to DM");
    }
  }
  await dmUser(client, slackUserId, text).catch((error) => logger.warn({ component: "slack_reply", userId: slackUserId, error: errorFields(error) }, "Could not deliver reply to user"));
}

async function sendApprovalRequest(client: SlackApiClient, approverSlackUserId: string, item: ApprovalItem, title: string) {
  const ref = await dmUser(client, approverSlackUserId, `${title} from <@${item.requesterSlackUserId}>`, [
    { type: "section", text: { type: "mrkdwn", text: `*${title}*` } },
    ...approvalBlocks(item)
  ]);
  if (ref) await setApprovalMessage(item.id, ref);
}

export async function closeApprovalRequest(client: SlackApiClient, ref: MessageRef | null, text: string): Promise<string | undefined> {
  if (!ref) return undefined;
  try {
    await client.chat.update({ channel: ref.channel, ts: ref.ts, text, blocks: [{ type: "section", text: { type: "mrkdwn", text: clip(text, 3000) } }] });
    return ref.channel;
  } catch (error) {
    logger.warn({ component: "approval_message", error: errorFields(error) }, "Could not update approver DM");
    return undefined;
  }
}

function decisionText(d: Decision, opts: { approved: boolean; forRequester: boolean; approverSlackUserId: string; rejectReason?: string }): string {
  const title = opts.forRequester
    ? (opts.approved ? "✅ *Your access request was approved*" : "❌ *Your access request was rejected*")
    : (opts.approved ? "✅ *Approved*" : "❌ *Rejected*");
  return [
    title,
    opts.forRequester ? `*${opts.approved ? "Approved" : "Rejected"} by:* <@${opts.approverSlackUserId}>` : `*Requester:* <@${d.requesterSlackUserId}>`,
    `*Access:* ${d.access}`,
    `*Device:* ${d.device}`,
    d.requires ? `*Requires:* ${d.requires}` : "",
    opts.approved && d.shortenedFrom ? `*Duration:* ${d.duration} (shortened from ${d.shortenedFrom})` : "",
    opts.approved && d.expiresAt ? `*Expires:* ${slackDateWithRemaining(d.expiresAt)}` : `*Duration:* ${d.duration}`,
    opts.rejectReason ? `*Rejection reason:* ${userText(opts.rejectReason)}` : ""
  ].filter(Boolean).join("\n");
}

function closedRequestText(title: string, d: Decision): string {
  return [title, `*Requester:* <@${d.requesterSlackUserId}>`, `*Access:* ${d.access}`, `*Device:* ${d.device}`, ...(d.requires ? [`*Requires:* ${d.requires}`] : []), `*Duration:* ${d.duration}`, `*Reason:* ${d.reason}`].join("\n");
}

function decisionDetails(d: Decision) {
  return { requesterSlackUserId: d.requesterSlackUserId, access: d.access, device: d.device, requires: d.requires, duration: d.duration, shortenedFrom: d.shortenedFrom };
}

function notifyRequesterOfRevoke(client: SlackApiClient, requesterSlackUserId: string, adminSlackUserId: string, message: string) {
  return dmUser(client, requesterSlackUserId, [`⛔ *Your access was revoked*`, `*Revoked by:* <@${adminSlackUserId}>`, message].join("\n"));
}

const emailCache = new Map<string, { email: string; expiresAt: number }>();

async function slackEmail(client: SlackApiClient, slackUserId: string): Promise<string> {
  const cached = emailCache.get(slackUserId);
  if (cached && cached.expiresAt > Date.now()) return cached.email;
  const email = (await client.users.info({ user: slackUserId }))?.user?.profile?.email;
  if (!email) throw new Error("The bot cannot see this Slack user's email. Add the users:read.email scope to the Slack app.");
  emailCache.set(slackUserId, { email, expiresAt: Date.now() + 10 * 60_000 });
  return email;
}

export async function slackUserPeers(client: SlackApiClient, slackUserId: string): Promise<NetBirdObject[]> {
  if (hasNoNetBirdAccount(slackUserId)) return [];
  const linked = linkedNetBirdAccounts(slackUserId);
  if (linked.length) return peersOwnedByUserIds(linked.map((a) => a.id));
  return peersOwnedByEmail(await slackEmail(client, slackUserId));
}

export async function requesterDeviceName(client: SlackApiClient, requesterSlackUserId: string, peerId: string, notTheirs?: string): Promise<string> {
  let peers: NetBirdObject[];
  try {
    peers = env.ENFORCE_PEER_OWNERSHIP ? await slackUserPeers(client, requesterSlackUserId) : await allPeers();
  } catch (error) {
    if (!(error instanceof NoNetBirdAccountError)) throw error;
    peers = [];
  }
  const peer = peers.find((p) => String(p.id) === peerId);
  if (!peer) {
    throw new Error(!env.ENFORCE_PEER_OWNERSHIP
      ? "That device no longer exists in NetBird."
      : notTheirs ?? `That device is not registered to <@${requesterSlackUserId}> in NetBird. Choose one of their own devices.`);
  }
  return String(peer.name ?? peer.hostname ?? peerId);
}

/**
 * Whether the bot knows which NetBird account this person uses: linked, marked as having none, or matched by email.
 * If NetBird or Slack can't be reached right now, it says yes rather than ask for something it can't check.
 */
async function netbirdAccountKnown(client: SlackApiClient, slackUserId: string): Promise<boolean> {
  if (hasNoNetBirdAccount(slackUserId) || linkedNetBirdAccounts(slackUserId).length) return true;
  try {
    return (await netbirdUserIdsByEmail(await slackEmail(client, slackUserId))).length > 0;
  } catch {
    return true;
  }
}

const ownerToldAbout = new Set<string>();

async function tellOwnerAccountMissing(client: SlackApiClient, slackUserId: string, action: string) {
  const owner = ownerUserId();
  if (!owner || owner === slackUserId || ownerToldAbout.has(slackUserId)) return;
  ownerToldAbout.add(slackUserId);
  await dmUser(client, owner, `⚠️ *<@${slackUserId}> can't ${action} yet*\nThe bot can't find their NetBird account. Set it in /netbird users: their dropdown → *NetBird account*.`)
    .catch((error) => logger.warn({ component: "netbird_account", slackUserId, error: errorFields(error) }, "Could not tell the owner about a missing NetBird account"));
}

/**
 * The person's own NetBird devices. Without a known NetBird account the bot can't tell which devices are theirs, so it
 * refuses (and tells the owner what to set) rather than risk them giving access to themselves.
 */
async function actorPeerIds(client: SlackApiClient, slackUserId: string, action: string): Promise<string[]> {
  try {
    return (await slackUserPeers(client, slackUserId)).map((p) => String(p.id));
  } catch (error) {
    if (!(error instanceof NoNetBirdAccountError)) throw error;
    if (slackUserId === ownerUserId()) {
      throw new Error(`You can't ${action} yet: your NetBird account isn't set. Set it in the bot's container with \`netbird-jita user link\` (or \`user no-netbird\`).`);
    }
    await tellOwnerAccountMissing(client, slackUserId, action);
    throw new Error(`You can't ${action} yet: the owner needs to set your NetBird account in /netbird users.`);
  }
}

async function isOwnDevice(client: SlackApiClient, slackUserId: string, peerId: string, action: string): Promise<boolean> {
  return (await actorPeerIds(client, slackUserId, action)).includes(peerId);
}

async function actorNetBirdUserIds(client: SlackApiClient, slackUserId: string): Promise<string[]> {
  const linked = linkedNetBirdAccounts(slackUserId);
  if (linked.length) return linked.map((a) => a.id);
  try {
    return await netbirdUserIdsByEmail(await slackEmail(client, slackUserId));
  } catch {
    return [];
  }
}

async function assertNotApproversDevice(client: SlackApiClient, approverSlackUserId: string, peerId: string) {
  if (await isOwnDevice(client, approverSlackUserId, peerId, "approve")) throw new Error(OWN_DEVICE_APPROVAL);
}

function metadataOf(view: any): ModalMetadata {
  return JSON.parse(view?.private_metadata || "{}");
}

function contextOf(body: any): ModalMetadata {
  return body.view ? metadataOf(body.view) : { channelId: body.channel?.id ?? body.container?.channel_id };
}

function inputValue(state: any, blockId: string): string {
  return String(state?.values?.[blockId]?.[blockId]?.value ?? "").trim();
}

function selectedOption(state: any, blockId: string, actionId = blockId): { value?: string; label?: string } {
  const option = state?.values?.[blockId]?.[actionId]?.selected_option;
  return { value: option?.value, label: option?.text?.text };
}

function selectedInBlock(state: any, blockId: string): { value?: string; label?: string } {
  const element: any = Object.values(state?.values?.[blockId] ?? {})[0];
  return { value: element?.selected_option?.value, label: element?.selected_option?.text?.text };
}

function selectedUser(state: any, blockId: string): string {
  return String(state?.values?.[blockId]?.[blockId]?.selected_user ?? "").trim();
}

type NetBirdChoice = { kind: "email" } | { kind: "none" } | { kind: "account"; ids: string[] };
function selectedNetBirdChoice(state: any): NetBirdChoice {
  const value = String(state?.values?.netbird_users?.netbird_user_account_select?.selected_option?.value ?? "");
  if (!value || value === "match:email" || value === "unavailable") return { kind: "email" };
  if (value === "match:none") return { kind: "none" };
  return { kind: "account", ids: value.split(",").map((id) => id.trim()).filter(Boolean) };
}

async function applyNetBirdChoice(client: SlackApiClient, actor: string, target: string, choice: NetBirdChoice) {
  if (choice.kind === "none") return { text: await markNoNetBirdAccount(actor, target), shown: "none" };
  const { text, accounts } = await linkNetBirdAccounts(actor, target, choice.kind === "account" ? choice.ids : [], await actorNetBirdUserIds(client, actor));
  return { text, shown: accounts.length ? accounts.map((a) => a.name).join(", ") : "matched by Slack email" };
}

function selectedAutoApproveUsers(state: any): string[] {
  return (state?.values?.auto_approve_users?.auto_approve_users?.selected_users ?? []).map(String);
}

function autoApproveFromForm(state: any): { users: string[]; dailyLimit: number | null } | undefined {
  if (!state?.values?.auto_approve_users) return undefined;
  const limit = Number(selectedOption(state, "auto_approve_limit").value ?? 0);
  return { users: selectedAutoApproveUsers(state), dailyLimit: limit > 0 ? limit : null };
}

function hasBlock(view: any, blockId: string): boolean {
  return (view?.blocks ?? []).some((b: any) => b.block_id === blockId);
}

function selectedApprover(state: any): string {
  return String(selectedOption(state, "approver", "netbird_admin_user_select").value ?? "").trim();
}

function checkboxChecked(state: any, blockId: string, defaultValue: boolean): boolean {
  const options = state?.values?.[blockId]?.[blockId]?.selected_options;
  return Array.isArray(options) ? options.some((option: any) => option?.value === "true") : defaultValue;
}

function durationText(state: any): string {
  const minutes = selectedOption(state, "duration").value;
  return minutes ? `${minutes}m` : "";
}

function selectionFromState(state: any): AccessSelection {
  const peer = selectedInBlock(state, "peer");
  const destination = selectedOption(state, "destination", "netbird_destination_select");
  if (!peer.value) throw new Error("Select the requester's device before granting.");
  if (!destination.value) throw new Error("Select the NetBird destination before granting.");
  return {
    peerId: parsePeerOptionValue(peer.value),
    peerLabel: peer.label,
    ...parseDestinationOptionValue(destination.value),
    targetLabel: destination.label,
    protocol: selectedOption(state, "protocol").value ?? "tcp",
    ports: inputValue(state, "ports") || undefined,
    bidirectional: checkboxChecked(state, "bidirectional", false),
    postureChecks: selectedPostureChecks(state),
    sshLocalUsers: selectedSshLocalUsers(state)
  };
}

function selectedSshLocalUsers(state: any): string[] {
  if (selectedOption(state, "protocol").value !== "netbird-ssh" || selectedOption(state, "ssh_access").value !== "limited") return [];
  return parseLocalUsers(inputValue(state, "ssh_users"));
}

function selectedPostureChecks(state: any): PostureCheck[] {
  const options = state?.values?.posture_checks?.netbird_posture_check_select?.selected_options ?? [];
  return options
    .filter((o: any) => o?.value && o.value !== "unavailable")
    .map((o: any) => ({ id: String(o.value), name: String(o.text?.text ?? o.value) }));
}

function addDurationErrors(state: any, errors: Errors) {
  if (!/^[1-9]\d*$/.test(selectedOption(state, "duration").value ?? "")) errors.duration = "Choose a duration.";
}

function addSelectionErrors(state: any, errors: Errors, needsPeer: boolean) {
  if (needsPeer) {
    const peer = selectedInBlock(state, "peer").value;
    if (!peer?.startsWith("peer:")) errors.peer = "Select the device to grant access from.";
  }
  const destination = selectedOption(state, "destination", "netbird_destination_select").value;
  if (!destination) errors.destination = "Select the NetBird destination.";
  if (isCloudDestination(destination)) return; // cloud roles have no protocol, ports, or direction
  const protocol = selectedOption(state, "protocol").value;
  if (!protocol) errors.protocol = "Select a protocol.";
  if (protocol === "tcp" || protocol === "udp") {
    try {
      normalizePolicyPortSpec(inputValue(state, "ports"));
    } catch (error) {
      errors.ports = errorMessage(error).slice(0, 150);
    }
  }
  if (protocol === "netbird-ssh" && selectedOption(state, "ssh_access").value === "limited") {
    try {
      if (!parseLocalUsers(inputValue(state, "ssh_users")).length) errors.ssh_users = "List the local users, e.g. ubuntu, ec2-user.";
    } catch (error) {
      errors.ssh_users = errorMessage(error).slice(0, 150);
    }
  }
}

export async function accessRequestModalErrors(view: any, body?: any): Promise<Errors> {
  const state = view.state;
  const errors: Errors = {};
  if (!inputValue(state, "reason")) errors.reason = "Enter a reason.";
  addDurationErrors(state, errors);
  if (!selectedApprover(state)) {
    if (hasBlock(view, "approver")) errors.approver = "Select an admin approver.";
    else {
      const profileId = selectedOption(state, "profile").value;
      const profile = profileId && profileId !== CUSTOM_PROFILE ? await getProfile(profileId) : null;
      const auto = await autoApprovalForRequest(profile, body?.user?.id ?? "");
      if (!auto.auto) errors.profile = `${auto.reason ?? "This request needs an approver."} Pick the profile again to choose an approver.`;
    }
  }
  const device = selectedOption(state, "device", "netbird_my_peer_select").value;
  if (!device?.startsWith("peer:")) errors.device = "Choose the device you will connect from.";
  const profileId = selectedOption(state, "profile").value;
  if (profileId && profileId !== CUSTOM_PROFILE) {
    const profile = await getProfile(profileId);
    if (!profile) errors.profile = "That profile no longer exists. Pick another one.";
    else if (!errors.device && body?.user?.id && await duplicateAccess(profile.id, body.user.id, parsePeerOptionValue(device!))) errors.device = "Pick another device.";
    else if (!errors.duration && parseDurationToMinutes(durationText(state)) > profile.maxDurationMinutes) {
      errors.duration = `${profile.name} allows at most ${durationLabel(profile.maxDurationMinutes)}.`;
    }
  }
  return errors;
}

export function accessGrantModalErrors(view: any): Errors {
  const errors: Errors = {};
  addSelectionErrors(view.state, errors, true);
  addDurationErrors(view.state, errors);
  if (!inputValue(view.state, "reason")) errors.reason = "Enter a reason or note.";
  return errors;
}

export function accessReviewModalErrors(view: any): Errors {
  const errors: Errors = {};
  addSelectionErrors(view.state, errors, true);
  addDurationErrors(view.state, errors);
  return errors;
}

function autoApproveDetail(a: { users: string[]; dailyLimit: number | null }): string {
  if (!a.users.length) return "nobody";
  return `${a.users.map((u) => `<@${u}>`).join(", ")}${a.dailyLimit ? ` (${a.dailyLimit} a day)` : ""}`;
}

export async function profileEditModalErrors(view: any, body?: any): Promise<Errors> {
  const errors: Errors = {};
  const auto = autoApproveFromForm(view.state);
  if (auto) {
    const unregistered = auto.users.filter((u) => getUserRole(u) === "none");
    if (body?.user?.id && auto.users.includes(body.user.id)) errors.auto_approve_users = "You can't auto-approve yourself. Your requests need another admin's approval.";
    else if (unregistered.length) errors.auto_approve_users = `${unregistered.map((u) => `<@${u}>`).join(", ")} ${unregistered.length === 1 ? "isn't" : "aren't"} registered. Add them in /netbird users first.`;
  }
  const name = inputValue(view.state, "name");
  if (!name) errors.name = "Enter a name.";
  else {
    const clash = await findProfileByName(name);
    if (clash && clash.id !== metadataOf(view).profileId) errors.name = `A profile named '${clash.name}' already exists. Choose another name.`;
  }
  addSelectionErrors(view.state, errors, false);
  addDurationErrors(view.state, errors);
  return errors;
}

export function accessChangeApproverModalErrors(view: any): Errors {
  return selectedApprover(view.state) ? {} : { approver: "Select the new admin approver." };
}

export async function addUserModalErrors(view: any, _body?: any, client?: SlackApiClient): Promise<Errors> {
  const errors: Errors = {};
  const target = selectedUser(view.state, "target");
  const role = selectedOption(view.state, "role").value;
  if (!target) errors.target = "Select a user.";
  if (!role) errors.role = "Select a role.";
  if (!Object.keys(errors).length && client && role === "admin" && selectedNetBirdChoice(view.state).kind === "email" && !await netbirdAccountKnown(client, target)) {
    errors.netbird_users = NEEDS_NETBIRD_ACCOUNT;
  }
  return errors;
}

export function userRoleModalErrors(view: any): Errors {
  if (!hasBlock(view, "netbird_users")) return {};
  return selectedNetBirdChoice(view.state).kind === "email" ? { netbird_users: "Pick their NetBird account, or No NetBird account." } : {};
}

type Outcome = { text: string; details?: Record<string, unknown>; notify?: () => Promise<string | void> };
type OperationContext = { userId: string; metadata: ModalMetadata; state: any };

/** Runs a state-changing action: audit it, send follow-up notifications, and tell the user what happened. */
async function runOperation(input: ActionInput, metadata: ModalMetadata, state: any, spec: { event: string; failure: string; details?: Record<string, unknown>; run: (ctx: OperationContext) => Promise<Outcome> }): Promise<boolean> {
  const userId: string = input.body.user.id;
  const base = { slackUserId: userId, slackChannelId: metadata.channelId, event: spec.event };
  try {
    const outcome = await spec.run({ userId, metadata, state });
    await audit({ ...base, details: { ...spec.details, ...outcome.details }, status: "succeeded" }, input.client);
    const shownIn = await outcome.notify?.().catch((error) => logger.warn({ component: "operation", event: spec.event, error: errorFields(error) }, "Follow-up notification failed"));
    if (!shownIn || shownIn !== metadata.channelId) await replyToUser(input.client, metadata.channelId, userId, outcome.text);
    return true;
  } catch (error) {
    await audit({ ...base, details: spec.details, status: "failed", errorMessage: userMessage(error) }, input.client);
    logger.warn({ component: "operation", event: spec.event, userId, error: errorFields(error) }, "Operation failed");
    const message = userMessage(error);
    const help = error instanceof PermissionDeniedError ? `\n\n${roleAccessSummary(userId)}` : "";
    await replyToUser(input.client, metadata.channelId, userId, `${spec.failure}: ${message}${help}`);
    return false;
  }
}

function runSubmission(input: SubmissionInput, spec: Parameters<typeof runOperation>[3]) {
  return runOperation(input, metadataOf(input.view), input.view.state, spec);
}

type ActionContext = { userId: string; parent: ModalMetadata; id: string };

async function openFromButton(input: ActionInput, what: string, build: (ctx: ActionContext) => Promise<object>) {
  const userId: string = input.body.user.id;
  const parent = contextOf(input.body);
  try {
    const view = await inlineChoices(await build({ userId, parent, id: String(input.body.actions?.[0]?.value ?? "") }), { userId, client: input.client });
    if (input.body.view) await input.client.views.push({ trigger_id: input.body.trigger_id, view });
    else await input.client.views.open({ trigger_id: input.body.trigger_id, view });
  } catch (error) {
    logger.warn({ component: "modal_action", what, userId, error: errorFields(error) }, "Could not open modal");
    if (/expired_trigger_id/.test(errorMessage(error))) {
      await replyToUser(input.client, parent.channelId, userId, `Could not open ${what}: Slack took too long to deliver your click. Please click the button again.`);
      return;
    }
    try {
      const view = messageModalView(parent, "Can't do that", userMessage(error));
      if (input.body.view) await input.client.views.push({ trigger_id: input.body.trigger_id, view });
      else await input.client.views.open({ trigger_id: input.body.trigger_id, view });
    } catch {
      await replyToUser(input.client, parent.channelId, userId, `Could not open ${what}: ${userMessage(error)}`);
    }
  }
}

async function refreshView(client: SlackApiClient, viewId: string | undefined, build: () => Promise<object>) {
  if (!viewId) return;
  try {
    await client.views.update({ view_id: viewId, view: await build() });
  } catch (error) {
    logger.debug({ component: "modal_refresh", error: errorFields(error) }, "Could not refresh modal");
  }
}

async function ownPendingRequest(ctx: ActionContext) {
  requireRole(ctx.userId, "user");
  const request = (await accessRequestItems(ctx.userId)).find((r) => r.id === ctx.id && r.status === "pending");
  if (!request) throw new Error("This request is no longer pending or does not belong to you.");
  return request;
}

async function assignedPendingRequest(requestId: string, approverSlackUserId: string) {
  requireRole(approverSlackUserId, "admin");
  const request = await approvalItem(requestId, approverSlackUserId);
  if (!request) throw new Error("This request is no longer pending or is not assigned to you.");
  return request;
}

async function liveGrant(ctx: ActionContext) {
  requireRole(ctx.userId, "admin");
  const grant = (await grantItems()).find((g) => g.id === ctx.id);
  if (!grant) throw new Error("This grant is no longer active.");
  return grant;
}

export function handleAccessRequestModalSubmission(input: SubmissionInput) {
  const state = input.view.state;
  const profileChoice = selectedOption(state, "profile").value;
  const device = selectedOption(state, "device", "netbird_my_peer_select");
  const details = {
    reason: inputValue(state, "reason"),
    duration: durationText(state),
    approverSlackUserId: selectedApprover(state) || undefined,
    profileId: profileChoice && profileChoice !== CUSTOM_PROFILE ? profileChoice : undefined,
    requestedPeerId: device.value?.startsWith("peer:") ? parsePeerOptionValue(device.value) : undefined,
    requestedPeerLabel: device.value?.startsWith("peer:") ? device.label : undefined
  };
  return runSubmission(input, {
    event: "access.requested",
    failure: "Access request failed",
    details,
    run: async ({ userId }) => {
      const created = await accessRequest({ requesterSlackUserId: userId, durationText: details.duration, reason: details.reason, approverSlackUserId: details.approverSlackUserId, profileId: details.profileId, requestedPeerId: details.requestedPeerId, requestedPeerLabel: details.requestedPeerLabel,
        deviceName: (peerId) => requesterDeviceName(input.client, userId, peerId) });
      const decision = created.decision;
      if (decision) {
        return {
          text: created.text,
          details: { requestId: created.requestId, access: created.access, via: "auto-approval" },
          notify: async () => {
            await audit({ slackUserId: SYSTEM_ACTOR, slackChannelId: metadataOf(input.view).channelId, event: "access.approved", status: "succeeded",
              details: { requestId: created.requestId, ...decisionDetails(decision), via: "auto-approval" } }, input.client);
          }
        };
      }
      const approver = details.approverSlackUserId!;
      return {
        text: created.text,
        details: { requestId: created.requestId, access: created.access },
        notify: async () => {
          const item = await approvalItem(created.requestId, approver);
          if (item) await sendApprovalRequest(input.client, approver, item, "New NetBird access request");
        }
      };
    }
  });
}

export const handleAccessChangeApproverAction = (input: ActionInput) => openFromButton(input, "the change approver modal", async (ctx) =>
  accessChangeApproverModalView({ metadata: { ...ctx.parent, requestId: ctx.id }, request: await ownPendingRequest(ctx) }));

export const handleAccessCancelRequestAction = (input: ActionInput) => openFromButton(input, "the cancel request modal", async (ctx) =>
  accessCancelRequestModalView({ metadata: { ...ctx.parent, requestId: ctx.id }, request: await ownPendingRequest(ctx) }));

export function handleAccessChangeApproverModalSubmission(input: SubmissionInput) {
  const requestId = metadataOf(input.view).requestId ?? "";
  const newApproverSlackUserId = selectedApprover(input.view.state);
  return runSubmission(input, {
    event: "access.approver_changed",
    failure: "Change approver failed",
    details: { requestId, newApproverSlackUserId },
    run: async ({ userId }) => {
      const oldMessage = await approvalMessageOf(requestId);
      const out = await changeAccessRequestApprover({ requesterSlackUserId: userId, requestId, newApproverSlackUserId });
      return {
        text: out.text,
        details: { ...decisionDetails(out), oldApproverSlackUserId: out.oldApproverSlackUserId },
        notify: async () => {
          await closeApprovalRequest(input.client, oldMessage, closedRequestText(`↪️ *Moved to <@${newApproverSlackUserId}> by the requester*`, out));
          const item = await approvalItem(requestId, newApproverSlackUserId);
          if (item) await sendApprovalRequest(input.client, newApproverSlackUserId, item, "NetBird access request reassigned to you");
        }
      };
    }
  });
}

export function handleAccessCancelRequestModalSubmission(input: SubmissionInput) {
  const requestId = metadataOf(input.view).requestId ?? "";
  return runSubmission(input, {
    event: "access.cancelled",
    failure: "Cancel request failed",
    details: { requestId },
    run: async ({ userId }) => {
      const out = await cancelAccessRequest({ requesterSlackUserId: userId, requestId });
      return {
        text: out.text,
        details: { ...decisionDetails(out), approverSlackUserId: out.approverSlackUserId },
        notify: async () => closeApprovalRequest(input.client, await approvalMessageOf(requestId), closedRequestText("🚫 *Cancelled by the requester*", out))
      };
    }
  });
}

function approvedOutcome(input: ActionInput, userId: string, requestId: string, out: Decision): Outcome {
  const approverText = decisionText(out, { approved: true, forRequester: false, approverSlackUserId: userId });
  return {
    text: approverText,
    details: decisionDetails(out),
    notify: async () => {
      const message = await approvalMessageOf(requestId);
      await dmUser(input.client, out.requesterSlackUserId, decisionText(out, { approved: true, forRequester: true, approverSlackUserId: userId }));
      return closeApprovalRequest(input.client, message, approverText);
    }
  };
}

export async function handleAccessApproveAction(input: ActionInput) {
  const requestId = String(input.body.actions?.[0]?.value ?? "");
  const metadata = contextOf(input.body);
  await runOperation(input, metadata, undefined, {
    event: "access.approved",
    failure: "Approval failed",
    details: { requestId, via: "one-click" },
    run: async ({ userId }) => {
      const item = await assignedPendingRequest(requestId, userId);
      const selection = profileSelection(item);
      await requesterDeviceName(input.client, item.requesterSlackUserId, selection.peerId);
      await assertNotApproversDevice(input.client, userId, selection.peerId);
      return approvedOutcome(input, userId, requestId, await approveAccess(requestId, userId, selection));
    }
  });
  if (input.body.view) {
    await refreshView(input.client, input.body.view.id, async () => {
      return accessApprovalsModalView({ metadata, requests: await approvalItems(input.body.user.id), extensions: await pendingExtensionsFor(input.body.user.id) });
    });
  }
}

export const handleAccessReviewAction = (input: ActionInput) => openFromButton(input, "the review modal", async (ctx) =>
  accessReviewModalView({ metadata: { ...ctx.parent, requestId: ctx.id }, request: await assignedPendingRequest(ctx.id, ctx.userId) }));

export const handleAccessRejectAction = (input: ActionInput) => openFromButton(input, "the reject modal", async (ctx) =>
  accessRejectModalView({ metadata: { ...ctx.parent, requestId: ctx.id }, request: await assignedPendingRequest(ctx.id, ctx.userId) }));

export function handleAccessReviewModalSubmission(input: SubmissionInput) {
  const requestId = metadataOf(input.view).requestId ?? "";
  return runSubmission(input, {
    event: "access.approved",
    failure: "Access grant failed",
    details: { requestId, via: "review" },
    run: async ({ userId, state }) => {
      const item = await assignedPendingRequest(requestId, userId);
      const selection = selectionFromState(state);
      await requesterDeviceName(input.client, item.requesterSlackUserId, selection.peerId);
      await assertNotApproversDevice(input.client, userId, selection.peerId);
      const durationMinutes = parseDurationToMinutes(durationText(state) || `${item.durationMinutes}m`);
      return approvedOutcome(input, userId, requestId, await approveAccess(requestId, userId, selection, { durationMinutes }));
    }
  });
}

export function handleAccessRejectModalSubmission(input: SubmissionInput) {
  const requestId = metadataOf(input.view).requestId ?? "";
  const reason = clip(inputValue(input.view.state, "reject_reason"), 500);
  return runSubmission(input, {
    event: "access.rejected",
    failure: "Access reject failed",
    details: { requestId, rejectionReason: reason },
    run: async ({ userId }) => {
      const message = await approvalMessageOf(requestId);
      const out = await rejectAccess(requestId, userId);
      const approverText = decisionText(out, { approved: false, forRequester: false, approverSlackUserId: userId, rejectReason: reason });
      return {
        text: approverText,
        details: decisionDetails(out),
        notify: async () => {
          await dmUser(input.client, out.requesterSlackUserId, decisionText(out, { approved: false, forRequester: true, approverSlackUserId: userId, rejectReason: reason }));
          return closeApprovalRequest(input.client, message, approverText);
        }
      };
    }
  });
}

export function handleAccessGrantModalSubmission(input: SubmissionInput) {
  const duration = durationText(input.view.state);
  const reason = inputValue(input.view.state, "reason");
  return runSubmission(input, {
    event: "access.granted",
    failure: "Direct grant failed",
    details: { duration, reason },
    run: async ({ userId, state }) => {
      const selection = selectionFromState(state);
      if (await isOwnDevice(input.client, userId, selection.peerId, "grant access")) throw new Error(OWN_DEVICE);
      const out = await directGrantAccess({ actorSlackUserId: userId, durationText: duration, reason, ...selection });
      return { text: out.text, details: { access: out.access, device: out.device, requires: out.requires } };
    }
  });
}

export const handleAccessRevokeGrantAction = (input: ActionInput) => openFromButton(input, "the revoke modal", async (ctx) =>
  accessRevokeGrantModalView({ metadata: { ...ctx.parent, grantId: ctx.id }, grant: await liveGrant(ctx) }));

export function handleAccessRevokeGrantModalSubmission(input: SubmissionInput) {
  const grantId = metadataOf(input.view).grantId ?? "";
  return runSubmission(input, {
    event: "access.revoked",
    failure: "Revoke failed",
    details: { grantId },
    run: async ({ userId }) => {
      const out = await revokeAccessGrant({ grantId, actorSlackUserId: userId });
      const requester = out.requesterSlackUserId ? `*Requester:* <@${out.requesterSlackUserId}>\n` : "";
      const closed = await closePendingExtensions(grantId, "cancelled");
      return {
        text: `✅ *Access revoked*\n${requester}${out.text}`,
        details: { requesterSlackUserId: out.requesterSlackUserId ?? undefined, access: out.access, device: out.device },
        notify: async () => {
          if (out.requesterSlackUserId) await notifyRequesterOfRevoke(input.client, out.requesterSlackUserId, userId, out.text);
          for (const e of closed) await closeApprovalRequest(input.client, e.ref, `↪️ *Extension no longer needed*\nThe access was revoked by <@${userId}>.`);
        }
      };
    }
  });
}

export const handleExtensionRequestAction = (input: ActionInput) => openFromButton(input, "the extension form", async (ctx) => {
  const { grant, limit, approverSlackUserId } = await extendableGrant(ctx.userId, ctx.id);
  await requesterDeviceName(input.client, ctx.userId, String(grant.netbirdPeerId), DEVICE_NOT_YOURS_ANYMORE);
  const approver = approverSlackUserId && approverSlackUserId !== ctx.userId && approverSlackUserId !== SYSTEM_ACTOR && isAdminRole(getUserRole(approverSlackUserId))
    ? { value: approverSlackUserId, label: await slackUserLabel(input.client, approverSlackUserId) }
    : null;
  return extensionRequestModalView({
    metadata: { ...ctx.parent, grantId: ctx.id },
    grant: { access: await describeGrantAccess(grant), device: userText(grant.netbirdPeerName ?? grant.netbirdPeerId), expiresAt: new Date(grant.expiresAt) },
    limitMinutes: limit,
    approver,
    autoApproval: await extensionAutoApproval(grant, ctx.userId)
  });
});

export async function extensionRequestModalErrors(view: any, body?: any): Promise<Errors> {
  const state = view.state;
  const errors: Errors = {};
  if (!inputValue(state, "reason")) errors.reason = "Enter a reason.";
  addDurationErrors(state, errors);
  const grantId = metadataOf(view).grantId;
  if (!selectedApprover(state)) {
    if (hasBlock(view, "approver")) errors.approver = "Select an admin approver.";
    else if (grantId) {
      const grant = await db.accessGrant.findUnique({ where: { id: grantId }, include: { accessRequest: true } });
      const auto = grant ? await extensionAutoApproval(grant, body?.user?.id ?? "") : { auto: false as const };
      if (!auto.auto) errors.duration = `${("reason" in auto && auto.reason) || "This extension needs an approver."} Open the form again to choose an approver.`;
    }
  }
  if (!errors.duration && grantId) {
    const grant = await db.accessGrant.findUnique({ where: { id: grantId }, include: { accessRequest: true } });
    const limit = grant ? await extensionLimitMinutes(grant) : undefined;
    if (limit && parseDurationToMinutes(durationText(state)) > limit) errors.duration = `You can extend by at most ${durationLabel(limit)} at a time.`;
  }
  return errors;
}

function extensionText(title: string, who: string, f: ExtensionFacts, extra: string[] = []): string {
  return [title, who, `*Access:* ${f.access}`, `*Device:* ${f.device}`, ...extra].join("\n");
}

export function handleExtensionRequestSubmission(input: SubmissionInput) {
  const { grantId = "" } = metadataOf(input.view);
  const state = input.view.state;
  const approverSlackUserId = selectedApprover(state) || undefined;
  const reason = inputValue(state, "reason");
  return runSubmission(input, {
    event: "access.extension_requested",
    failure: "Extension request failed",
    details: { grantId, approverSlackUserId, reason },
    run: async ({ userId }) => {
      const f = await requestExtension({ requesterSlackUserId: userId, grantId, minutes: parseDurationToMinutes(durationText(state) || "0m"), reason, approverSlackUserId,
        deviceName: (peerId) => requesterDeviceName(input.client, userId, peerId, DEVICE_NOT_YOURS_ANYMORE) });
      if (f.autoApproved) {
        return {
          text: extensionText("✅ *Access extended*", "*Approved by:* NetBird JITA (automatic)", f, [`*Added:* ${f.extendBy}`, `*Expires:* ${slackDateWithRemaining(f.expiresAt)}`, `*Reason:* ${userText(reason)}`]),
          details: { access: f.access, device: f.device, extendBy: f.extendBy, via: "auto-approval" },
          notify: async () => {
            await audit({ slackUserId: SYSTEM_ACTOR, slackChannelId: metadataOf(input.view).channelId, event: "access.extended", status: "succeeded",
              details: { extensionId: f.extensionId, via: "auto-approval", requesterSlackUserId: userId, access: f.access, device: f.device, extendBy: f.extendBy } }, input.client);
          }
        };
      }
      return {
        text: extensionText("✅ *Extension requested*", `*Approver:* <@${approverSlackUserId}>`, f, [`*Expires:* ${slackDateWithRemaining(f.expiresAt)}`, `*Extend by:* ${f.extendBy}`, `*Reason:* ${userText(reason)}`]),
        details: { access: f.access, device: f.device, extendBy: f.extendBy },
        notify: async () => {
          const ref = await dmUser(input.client, approverSlackUserId!, `Extension request from <@${userId}>`, [
            { type: "section", text: { type: "mrkdwn", text: "*Extension request*" } },
            ...extensionApprovalBlocks(f)
          ]);
          if (ref) await setExtensionMessage(f.extensionId, ref);
        }
      };
    }
  });
}

async function refreshApprovals(input: ActionInput, metadata: ModalMetadata) {
  if (!input.body.view) return;
  await refreshView(input.client, input.body.view.id, async () => accessApprovalsModalView({
    metadata, requests: await approvalItems(input.body.user.id), extensions: await pendingExtensionsFor(input.body.user.id)
  }));
}

export async function handleExtensionApproveAction(input: ActionInput) {
  const extensionId = String(input.body.actions?.[0]?.value ?? "");
  const metadata = contextOf(input.body);
  await runOperation(input, metadata, undefined, {
    event: "access.extended",
    failure: "Extension approval failed",
    details: { extensionId, via: "request" },
    run: async ({ userId }) => {
      const message = await extensionMessageOf(extensionId);
      const f = await approveExtension(extensionId, userId, async (requester, peerId) => {
        await requesterDeviceName(input.client, requester, peerId);
        await assertNotApproversDevice(input.client, userId, peerId);
      });
      const extra = [`*Added:* ${f.extendBy}`, `*Expires:* ${slackDateWithRemaining(f.expiresAt)}`];
      const approverText = extensionText("✅ *Extension approved*", `*Requester:* <@${f.requesterSlackUserId}>`, f, extra);
      return {
        text: approverText,
        details: { requesterSlackUserId: f.requesterSlackUserId, access: f.access, device: f.device, extendBy: f.extendBy },
        notify: async () => {
          await dmUser(input.client, f.requesterSlackUserId, extensionText("✅ *Your extension was approved*", `*Approved by:* <@${userId}>`, f, extra));
          return closeApprovalRequest(input.client, message, approverText);
        }
      };
    }
  });
  await refreshApprovals(input, metadata);
}

export async function handleExtensionRejectAction(input: ActionInput) {
  const extensionId = String(input.body.actions?.[0]?.value ?? "");
  const metadata = contextOf(input.body);
  await runOperation(input, metadata, undefined, {
    event: "access.extension_rejected",
    failure: "Extension reject failed",
    details: { extensionId },
    run: async ({ userId }) => {
      const message = await extensionMessageOf(extensionId);
      const f = await rejectExtension(extensionId, userId);
      const extra = [`*Extend by:* ${f.extendBy}`, `*Expires:* ${slackDateWithRemaining(f.expiresAt)} (unchanged)`];
      const approverText = extensionText("❌ *Extension rejected*", `*Requester:* <@${f.requesterSlackUserId}>`, f, extra);
      return {
        text: approverText,
        details: { requesterSlackUserId: f.requesterSlackUserId, access: f.access, device: f.device, extendBy: f.extendBy },
        notify: async () => {
          await dmUser(input.client, f.requesterSlackUserId, extensionText("❌ *Your extension was rejected*", `*Rejected by:* <@${userId}>`, f, extra));
          return closeApprovalRequest(input.client, message, approverText);
        }
      };
    }
  });
  await refreshApprovals(input, metadata);
}

export const handleGrantExtendAction = (input: ActionInput) => openFromButton(input, "the extend form", async (ctx) => {
  const grant = await liveGrant(ctx);
  if (grant.requesterSlackUserId === ctx.userId) throw new Error(OWN_GRANT);
  if (await isOwnDevice(input.client, ctx.userId, grant.peerId, "extend access")) throw new Error(OWN_DEVICE);
  return grantExtendModalView({ metadata: { ...ctx.parent, grantId: ctx.id }, grant });
});

export function handleGrantExtendSubmission(input: SubmissionInput) {
  const { grantId = "" } = metadataOf(input.view);
  return runSubmission(input, {
    event: "access.extended",
    failure: "Extend failed",
    details: { grantId, via: "admin" },
    run: async ({ userId, state }) => {
      const target = await db.accessGrant.findUnique({ where: { id: grantId } });
      if (target && await isOwnDevice(input.client, userId, String(target.netbirdPeerId), "extend access")) throw new Error(OWN_DEVICE);
      const out = await extendGrantDirectly({ actorSlackUserId: userId, grantId, minutes: parseDurationToMinutes(durationText(state) || "0m") });
      const lines = [`*Access:* ${out.access}`, `*Device:* ${out.device}`, `*Added:* ${out.extendBy}`, `*Expires:* ${slackDateWithRemaining(out.expiresAt)}`];
      return {
        text: ["✅ *Access extended*", ...(out.requesterSlackUserId ? [`*Requester:* <@${out.requesterSlackUserId}>`] : []), ...lines].join("\n"),
        details: { requesterSlackUserId: out.requesterSlackUserId, access: out.access, device: out.device, extendBy: out.extendBy },
        notify: async () => {
          if (out.requesterSlackUserId) await dmUser(input.client, out.requesterSlackUserId, ["⏩ *Your access was extended*", `*Extended by:* <@${userId}>`, ...lines].join("\n"));
          for (const e of out.superseded) await closeApprovalRequest(input.client, e.ref, `↪️ *Extension no longer needed*\n<@${userId}> extended this access directly.`);
        }
      };
    }
  });
}

export const handleProfileNewAction = (input: ActionInput) => openFromButton(input, "the profile editor", async (ctx) => {
  requireRole(ctx.userId, "admin");
  return profileEditModalView({ metadata: ctx.parent, viewerRole: getUserRole(ctx.userId) });
});

export const handleProfileEditAction = (input: ActionInput) => openFromButton(input, "the profile editor", async (ctx) => {
  requireRole(ctx.userId, "admin");
  const profile = await getProfile(ctx.id);
  if (!profile) throw new Error("That profile no longer exists.");
  return profileEditModalView({ metadata: ctx.parent, profile, viewerRole: getUserRole(ctx.userId) });
});

export async function handleProfileDeleteAction(input: ActionInput) {
  const id = String(input.body.actions?.[0]?.value ?? "");
  const metadata = contextOf(input.body);
  const existing = await getProfile(id).catch(() => undefined);
  await runOperation(input, metadata, undefined, {
    event: "profile.deleted",
    failure: "Delete profile failed",
    details: { name: existing?.name, profileId: id },
    run: async ({ userId }) => ({ text: await deleteProfile(userId, id) })
  });
  await refreshView(input.client, input.body.view?.id, async () => profilesModalView({ metadata, profiles: await listProfiles() }));
}

export async function handleProfileSaveSubmission(input: SubmissionInput) {
  const metadata = metadataOf(input.view);
  const state = input.view.state;
  const destination = selectedOption(state, "destination", "netbird_destination_select");
  const details = { profileId: metadata.profileId, name: inputValue(state, "name") };
  await runSubmission(input, {
    event: metadata.profileId ? "profile.updated" : "profile.created",
    failure: "Save profile failed",
    details,
    run: async ({ userId }) => {
      const target = parseDestinationOptionValue(destination.value ?? "");
      const saved = await saveProfileDetailed(userId, {
          id: metadata.profileId,
          name: details.name,
          description: inputValue(state, "description"),
          ...target,
          targetLabel: destination.label,
          policyProtocol: selectedOption(state, "protocol").value ?? "tcp",
          policyPorts: inputValue(state, "ports"),
          bidirectional: checkboxChecked(state, "bidirectional", false),
          postureChecks: selectedPostureChecks(state),
          sshLocalUsers: selectedSshLocalUsers(state),
          maxDurationText: durationText(state),
          autoApprove: autoApproveFromForm(state)
        });
      const turnedOff = saved.autoApprovalTurnedOff;
      return {
        text: saved.text,
        details: autoApproveFromForm(state)
          ? { autoApprovedFor: autoApproveDetail(autoApproveFromForm(state)!) }
          : turnedOff ? { autoApprovalTurnedOffFor: turnedOff.map((u) => `<@${u}>`).join(", ") } : undefined,
        notify: turnedOff ? async () => {
          const owner = ownerUserId();
          if (!owner || owner === userId) return;
          await dmUser(input.client, owner, [
            `⚠️ *Auto-approval turned off for ${userText(details.name)}*`,
            `<@${userId}> changed what the profile grants, so ${turnedOff.map((u) => `<@${u}>`).join(", ")} ${turnedOff.length === 1 ? "is" : "are"} no longer auto-approved for it.`,
            "To turn it back on, open `/netbird profiles` → Edit."
          ].join("\n"));
        } : undefined
      };
    }
  });
  await refreshView(input.client, input.view.previous_view_id, async () => profilesModalView({ metadata, profiles: await listProfiles() }));
}

function usersView(metadata: ModalMetadata, viewerSlackUserId: string) {
  return usersModalView({ metadata, users: registeredUsers(), viewerSlackUserId, viewerRole: getUserRole(viewerSlackUserId) });
}

export const handleUserAddAction = (input: ActionInput) => openFromButton(input, "the add user modal", async (ctx) => {
  requireRole(ctx.userId, "admin");
  return addUserModalView({ metadata: ctx.parent, viewerRole: getUserRole(ctx.userId) });
});

export async function handleUserAddSubmission(input: SubmissionInput) {
  const target = selectedUser(input.view.state, "target");
  const role = selectedOption(input.view.state, "role").value ?? "";
  const netbird = selectedNetBirdChoice(input.view.state);
  await runSubmission(input, {
    event: "role.set",
    failure: "Role update failed",
    details: { target, role },
    run: async ({ userId }) => {
      if (netbird.kind === "account") await resolveNetBirdAccounts(netbird.ids);
      const text = await changeUserRole(userId, target, role);
      if (netbird.kind === "email") return { text };
      const applied = await applyNetBirdChoice(input.client, userId, target, netbird);
      return { text: `${text}\n${applied.text}`, details: { target, role, netbirdAccount: applied.shown } };
    }
  });
}

export async function handleUserRoleChangeAction(input: ActionInput) {
  const [targetUserId = "", role = ""] = String(input.body.actions?.[0]?.selected_option?.value ?? "").split(":");
  if (role === "netbird") {
    await openFromButton(input, "the NetBird account form", async (ctx) => {
      requireRole(ctx.userId, "admin");
      return userNetBirdModalView({ metadata: ctx.parent, targetUserId, accounts: linkedNetBirdAccounts(targetUserId), noAccount: hasNoNetBirdAccount(targetUserId) });
    });
    return;
  }
  await openFromButton(input, "the role change", async (ctx) => {
    requireRole(ctx.userId, "admin");
    const askNetBird = role === "admin" && !await netbirdAccountKnown(input.client, targetUserId);
    return userRoleModalView({ metadata: ctx.parent, targetUserId, role, askNetBird });
  });
}

export async function handleUserNetBirdSubmission(input: SubmissionInput) {
  const { targetUserId: target = "" } = metadataOf(input.view);
  const choice = selectedNetBirdChoice(input.view.state);
  await runSubmission(input, {
    event: "user.netbird_linked",
    failure: "NetBird account link failed",
    details: { target },
    run: async ({ userId }) => {
      const { text, shown } = await applyNetBirdChoice(input.client, userId, target, choice);
      return { text, details: { target, netbirdAccount: shown } };
    }
  });
}

export async function handleUserRoleSubmission(input: SubmissionInput) {
  const { targetUserId: target = "", role: choice = "" } = metadataOf(input.view);
  if (choice === "owner") return transferOwnershipSubmission(input, target);
  await runSubmission(input, {
    event: choice === "remove" ? "role.remove" : "role.set",
    failure: "Role update failed",
    details: { target, role: choice },
    run: async ({ userId }) => {
      if (choice !== "remove" && hasBlock(input.view, "netbird_users")) {
        const netbird = selectedNetBirdChoice(input.view.state);
        if (netbird.kind === "account") await resolveNetBirdAccounts(netbird.ids);
        const text = await changeUserRole(userId, target, choice);
        const applied = await applyNetBirdChoice(input.client, userId, target, netbird);
        return { text: `${text}\n${applied.text}`, details: { target, role: choice, netbirdAccount: applied.shown } };
      }
      if (choice !== "remove") return { text: await changeUserRole(userId, target, choice) };
      const devices = (await slackUserPeers(input.client, target).catch(() => [])).map((p) => String(p.id));
      const { text, offboarded } = await removeUser(target, userId, devices);
      return {
        text,
        details: { target, role: choice, note: offboardSummary(offboarded) || undefined },
        notify: async () => {
          for (const ref of offboarded.messages) await closeApprovalRequest(input.client, ref, `🚫 *Closed: <@${target}> was removed from NetBird JITA*`);
        }
      };
    }
  });
}

async function transferOwnershipSubmission(input: SubmissionInput, target: string) {
  await runSubmission(input, {
    event: "owner.transferred",
    failure: "Ownership transfer failed",
    details: { target },
    run: async ({ userId }) => {
      const newOwner = await transferOwnership(userId, target);
      return {
        text: `<@${newOwner}> is now the *owner*. You're an *admin*.`,
        details: { target: newOwner, previousOwner: userId },
        notify: async () => {
          await dmUser(input.client, newOwner, `👑 *You're now the owner of NetBird JITA*\n<@${userId}> transferred ownership to you. They're an admin now.`);
        }
      };
    }
  });
}

export async function handleUserRoleModalClosed(input: { client: SlackApiClient; body: any }) {
  const view = input.body.view;
  if (input.body.is_cleared) return; // closed because the change was submitted, not cancelled
  await refreshView(input.client, view?.previous_view_id ?? view?.root_view_id, async () => usersView(metadataOf(view), input.body.user.id));
}

export async function handleRequestFormChangeAction(input: ActionInput) {
  const view = input.body.view;
  if (view?.callback_id !== NETBIRD_ACCESS_REQUEST_MODAL_CALLBACK_ID) return;
  const action = input.body.actions?.[0] ?? {};
  try {
    requireRole(input.body.user.id, "user");
    const { next } = await redrawRequestForm(view, input.body.user.id, input.client, {
      profileId: action.action_id === "profile" ? action.selected_option?.value : undefined,
      deviceOption: action.action_id === "netbird_my_peer_select" ? action.selected_option : undefined
    });
    await input.client.views.update({ view_id: view.id, view: next });
  } catch (error) {
    logger.debug({ component: "request_form_change", error: errorFields(error) }, "Could not redraw the request form");
  }
}

async function redrawRequestForm(view: any, userId: string, client: SlackApiClient, pick: { profileId?: string; deviceOption?: any } = {}) {
  const profiles = await listProfiles();
  const selectedProfileId = pick.profileId ?? selectedOption(view.state, "profile").value;
  const deviceOption = pick.deviceOption ?? view.state?.values?.device?.netbird_my_peer_select?.selected_option;
  const device = deviceOption?.value?.startsWith("peer:") ? { value: String(deviceOption.value), label: String(deviceOption.text?.text ?? deviceOption.value) } : null;
  const profile = profiles.find((p) => p.id === selectedProfileId);
  const duplicate = Boolean(profile && device && await duplicateAccess(profile.id, userId, parsePeerOptionValue(device.value)));
  const next = accessRequestModalView({
    metadata: metadataOf(view),
    profiles,
    selectedProfileId,
    autoApproval: await autoApprovalForRequest(profile, userId),
    device,
    duplicate
  });
  return { next: await inlineChoices(next, { userId, client }) };
}

export async function handleSelectionChangeAction(input: ActionInput) {
  const view = input.body.view;
  const action = input.body.actions?.[0] ?? {};
  const metadata = metadataOf(view);
  const picked = (o: any) => (o?.value ? { value: String(o.value), label: String(o.text?.text ?? o.value) } : undefined);
  const override = {
    protocol: action.action_id === "protocol" ? action.selected_option?.value : selectedOption(view.state, "protocol").value,
    sshAccess: action.action_id === "ssh_access" ? action.selected_option?.value : selectedOption(view.state, "ssh_access").value,
    destination: action.action_id === "netbird_destination_select" ? picked(action.selected_option) : picked(view.state?.values?.destination?.netbird_destination_select?.selected_option)
  };
  try {
    let next: object | undefined;
    if (view.callback_id === NETBIRD_ACCESS_GRANT_MODAL_CALLBACK_ID) {
      requireRole(input.body.user.id, "admin");
      next = accessGrantModalView({ metadata, override });
    } else if (view.callback_id === NETBIRD_ACCESS_REVIEW_MODAL_CALLBACK_ID && metadata.requestId) {
      const request = await approvalItem(metadata.requestId, input.body.user.id);
      if (request) next = accessReviewModalView({ metadata, request, override });
    } else if (view.callback_id === NETBIRD_PROFILE_EDIT_MODAL_CALLBACK_ID) {
      requireRole(input.body.user.id, "admin");
      const auto = view.state?.values?.auto_approve_users ? { users: selectedAutoApproveUsers(view.state), limit: selectedOption(view.state, "auto_approve_limit").value } : undefined;
      next = profileEditModalView({ metadata, profile: metadata.profileId ? await getProfile(metadata.profileId) : null, override, viewerRole: getUserRole(input.body.user.id), autoOverride: auto });
    }
    if (next) await input.client.views.update({ view_id: view.id, view: await inlineChoices(next, { userId: input.body.user.id, client: input.client }) });
  } catch (error) {
    logger.warn({ component: "selection_change", error: errorFields(error) }, "Could not redraw the form after a protocol or destination change");
  }
}
