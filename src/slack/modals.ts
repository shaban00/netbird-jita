import { DUPLICATE_ACCESS, type AutoApproval } from "../commands/auto-approval.js";
import { clip, slackDateWithRemaining, slackWho, userText } from "../utils/slack-format.js";
import { MAX_DESCRIPTION_LENGTH, MAX_NAME_LENGTH, MAX_REASON_LENGTH } from "../utils/limits.js";
import type { ExtensionFacts } from "../commands/extensions.js";
import { durationLabel } from "../utils/duration.js";
import type { ApprovalItem, GrantItem, RequestItem } from "../commands/access.js";
import { profileSummary, type Profile } from "../commands/profiles.js";
import { autoApproveUsersOf } from "../commands/auto-approval.js";
import { parsePostureChecks, postureCheckNames, type PostureCheck } from "../netbird/posture.js";
import { storedLocalUsers } from "../netbird/resources.js";

export const NETBIRD_ACCESS_REQUEST_MODAL_CALLBACK_ID = "netbird_access_request_modal";
export const NETBIRD_ACCESS_REVIEW_MODAL_CALLBACK_ID = "netbird_access_review_modal";
export const NETBIRD_ACCESS_REJECT_MODAL_CALLBACK_ID = "netbird_access_reject_modal";
export const NETBIRD_ACCESS_CHANGE_APPROVER_MODAL_CALLBACK_ID = "netbird_access_change_approver_modal";
export const NETBIRD_ACCESS_CANCEL_REQUEST_MODAL_CALLBACK_ID = "netbird_access_cancel_request_modal";
export const NETBIRD_ACCESS_GRANT_MODAL_CALLBACK_ID = "netbird_access_grant_modal";
export const NETBIRD_ACCESS_REVOKE_GRANT_MODAL_CALLBACK_ID = "netbird_access_revoke_grant_modal";
export const NETBIRD_PROFILE_EDIT_MODAL_CALLBACK_ID = "netbird_profile_edit_modal";
export const NETBIRD_USER_ADD_MODAL_CALLBACK_ID = "netbird_user_add_modal";
export const NETBIRD_USER_ROLE_MODAL_CALLBACK_ID = "netbird_user_role_modal";
export const NETBIRD_USER_NETBIRD_MODAL_CALLBACK_ID = "netbird_user_netbird_modal";
export const NETBIRD_EXTENSION_REQUEST_MODAL_CALLBACK_ID = "netbird_extension_request_modal";
export const NETBIRD_GRANT_EXTEND_MODAL_CALLBACK_ID = "netbird_grant_extend_modal";

export const CUSTOM_PROFILE = "custom";

/** Durations offered in every duration dropdown, in minutes. */
const DURATION_CHOICES = [5, 10, 15, 30, 60, 120, 240, 480, 720, 1440, 4320, 7200, 10080];

export type ModalMetadata = {
  channelId: string;
  requestId?: string;
  grantId?: string;
  profileId?: string;
  targetUserId?: string;
  role?: string;
};

type Option = { label: string; value: string };

function plain(text: string) {
  return { type: "plain_text", text: text.slice(0, 150) };
}

function mrkdwn(text: string) {
  return { type: "mrkdwn", text: clip(text, 3000) };
}

function slackOption(option: Option) {
  return { text: plain(option.label.slice(0, 75) || "item"), value: option.value };
}

/** Slack refuses a confirm dialog whose text is over 300 characters, which would break the whole message or modal. */
function confirmDialog(title: string, text: string, confirm: string) {
  return { title: plain(title), text: mrkdwn(clip(text, 300)), confirm: plain(confirm), deny: plain("Cancel") };
}

/** Default length limits per field (the server checks them too). */
const TEXT_LIMITS: Record<string, number> = { name: MAX_NAME_LENGTH, description: MAX_DESCRIPTION_LENGTH, reason: MAX_REASON_LENGTH, reject_reason: MAX_REASON_LENGTH, ports: 200, ssh_users: 200 };

function textInput(blockId: string, label: string, opts: { placeholder?: string; optional?: boolean; multiline?: boolean; initial?: string | null; hint?: string } = {}) {
  return {
    type: "input",
    block_id: blockId,
    optional: opts.optional ?? false,
    label: plain(label),
    ...(opts.hint ? { hint: plain(opts.hint) } : {}),
    element: {
      type: "plain_text_input",
      action_id: blockId,
      multiline: opts.multiline ?? false,
      ...(TEXT_LIMITS[blockId] ? { max_length: TEXT_LIMITS[blockId] } : {}),
      ...(opts.placeholder ? { placeholder: plain(opts.placeholder) } : {}),
      ...(opts.initial ? { initial_value: opts.initial } : {})
    }
  };
}

function selectInput(blockId: string, label: string, options: Option[], initialValue?: string, dispatchAction = false, placeholder?: string) {
  const slackOptions = options.map(slackOption);
  const initial = slackOptions.find((option) => option.value === initialValue);
  return {
    type: "input",
    block_id: blockId,
    ...(dispatchAction ? { dispatch_action: true } : {}),
    label: plain(label),
    element: { type: "static_select", action_id: blockId, options: slackOptions, ...(placeholder ? { placeholder: plain(placeholder) } : {}), ...(initial ? { initial_option: initial } : {}) }
  };
}

function externalSelectInput(blockId: string, actionId: string, label: string, placeholder: string, opts: { initial?: Option | null; optional?: boolean; loadOnOpen?: boolean; hint?: string; dispatchAction?: boolean } = {}) {
  return {
    type: "input",
    block_id: blockId,
    ...(opts.dispatchAction ? { dispatch_action: true } : {}),
    optional: opts.optional ?? false,
    label: plain(label),
    ...(opts.hint ? { hint: plain(opts.hint) } : {}),
    element: {
      type: "external_select",
      action_id: actionId,
      min_query_length: opts.loadOnOpen ? 0 : 1,
      placeholder: plain(placeholder),
      ...(opts.initial ? { initial_option: slackOption(opts.initial) } : {})
    }
  };
}

function postureChecksInput(initial: PostureCheck[]) {
  const initialOptions = initial.map((c) => slackOption({ label: c.name, value: c.id }));
  return {
    type: "input",
    block_id: "posture_checks",
    optional: true,
    label: plain("Posture checks"),
    element: {
      type: "multi_external_select",
      action_id: "netbird_posture_check_select",
      min_query_length: 0,
      placeholder: plain("None"),
      ...(initialOptions.length ? { initial_options: initialOptions } : {})
    }
  };
}

function checkboxInput(blockId: string, label: string, optionLabel: string, checked: boolean) {
  const option = { text: plain(optionLabel), value: "true" };
  return {
    type: "input",
    block_id: blockId,
    optional: true,
    label: plain(label),
    element: { type: "checkboxes", action_id: blockId, options: [option], ...(checked ? { initial_options: [option] } : {}) }
  };
}

export { durationLabel };

function durationSelect(label: string, initialMinutes: number, maxMinutes = Infinity) {
  const minutes = [...new Set([...DURATION_CHOICES, initialMinutes])].filter((m) => m <= maxMinutes).sort((a, b) => a - b);
  return selectInput("duration", label, minutes.map((m) => ({ label: durationLabel(m), value: String(m) })), String(initialMinutes));
}

function modal(callbackId: string | undefined, metadata: ModalMetadata, title: string, blocks: any[], submit?: string, close = "Cancel") {
  return {
    type: "modal",
    ...(callbackId ? { callback_id: callbackId } : {}),
    private_metadata: JSON.stringify(metadata),
    title: plain(title),
    ...(submit ? { submit: plain(submit) } : {}),
    close: plain(close),
    blocks
  };
}

function destinationOption(kind: string, id: string, label?: string | null, resourceType?: string | null): Option {
  const value = kind === "resource" ? `resource:${id}:${resourceType || "subnet"}` : `${kind}:${id}`;
  return { label: label ?? id, value };
}

export function accessRequestModalView(input: { metadata: ModalMetadata; profiles: Profile[]; selectedProfileId?: string; autoApproval?: AutoApproval; device?: Option | null; duplicate?: boolean }) {
  const auto = input.autoApproval?.auto === true;
  const blocks: any[] = [];
  if (input.profiles.length) {
    blocks.push(selectInput("profile", "What do you need access to?", [
      ...input.profiles.map((p) => ({ label: p.name, value: p.id })),
      { label: "Something else (the approver chooses)", value: CUSTOM_PROFILE }
    ], input.selectedProfileId, true, "Choose a profile"));
    const chosen = input.profiles.find((p) => p.id === input.selectedProfileId);
    const about = chosen
      ? `${chosen.description ? `${userText(chosen.description)} ` : ""}_(${profileSummary(chosen)})_`
      : undefined;
    if (about) blocks.push({ type: "context", block_id: "profile_about", elements: [mrkdwn(about)] });
  }
  blocks.push(
    externalSelectInput("device", "netbird_my_peer_select", "Your device", "Choose the device you will connect from", { loadOnOpen: true, dispatchAction: true, initial: input.device }),
    ...(input.duplicate ? [{ type: "context", block_id: "device_warning", elements: [mrkdwn(`⚠️ ${DUPLICATE_ACCESS}`)] }] : []),
    textInput("reason", "Reason", { placeholder: "Why do you need temporary access?", multiline: true }),
    durationSelect("Duration", 60),
    ...(auto ? [] : [externalSelectInput("approver", "netbird_admin_user_select", "Approver", "Choose an admin", { loadOnOpen: true })])
  );
  return modal(NETBIRD_ACCESS_REQUEST_MODAL_CALLBACK_ID, input.metadata, "Request access", blocks, "Request");
}

function requestDetails(request: ApprovalItem): string {
  return [
    `*Requester:* <@${request.requesterSlackUserId}>`,
    `*Access:* ${request.profile ? `${userText(request.profile.name)} — ${profileSummary(request.profile, false)}` : "Something else — choose it in Review"}`,
    `*Device:* ${request.requestedPeerLabel ? userText(request.requestedPeerLabel) : "Not chosen"}`,
    ...(postureCheckNames(parsePostureChecks(request.profile?.postureChecks)) ? [`*Requires:* ${postureCheckNames(parsePostureChecks(request.profile?.postureChecks))}`] : []),
    `*Duration:* ${request.duration}`,
    `*Reason:* ${userText(request.reason)}`
  ].join("\n");
}

export function approvalBlocks(request: ApprovalItem): any[] {
  const value = request.id;
  const oneClick = Boolean(request.profile && request.requestedPeerId);
  const buttons: any[] = [];
  if (oneClick) {
    buttons.push({
      type: "button", action_id: "netbird_access_approve", text: plain("Approve"), style: "primary", value,
      confirm: confirmDialog("Approve access?", `Grant <@${request.requesterSlackUserId}> ${userText(request.profile!.name)} from ${userText(request.requestedPeerLabel)} for ${request.duration}?`, "Approve")
    });
  }
  buttons.push({ type: "button", action_id: "netbird_access_review", text: plain(oneClick ? "Review & edit" : "Review"), ...(oneClick ? {} : { style: "primary" }), value });
  buttons.push({ type: "button", action_id: "netbird_access_reject", text: plain("Reject"), style: "danger", value });
  return [{ type: "section", text: mrkdwn(requestDetails(request)) }, { type: "actions", elements: buttons }];
}

export function accessApprovalsModalView(input: { metadata: ModalMetadata; requests: ApprovalItem[]; extensions?: ExtensionFacts[] }) {
  const blocks: any[] = [];
  const extensions = input.extensions ?? [];
  if (!input.requests.length && !extensions.length) {
    blocks.push({ type: "section", text: mrkdwn("✅ No requests are waiting for your approval.") });
  } else {
    blocks.push({ type: "section", text: mrkdwn("Requests waiting for your approval.") });
    for (const request of input.requests.slice(0, 10)) blocks.push({ type: "divider" }, ...approvalBlocks(request));
    for (const extension of extensions) blocks.push({ type: "divider" }, ...extensionApprovalBlocks(extension));
  }
  return modal(undefined, input.metadata, "Access approvals", blocks, undefined, "Close");
}

const PROTOCOLS: Option[] = [
  { label: "TCP", value: "tcp" },
  { label: "UDP", value: "udp" },
  { label: "NetBird SSH", value: "netbird-ssh" },
  { label: "ICMP", value: "icmp" },
  { label: "All traffic", value: "all" }
];

type SelectionDefaults = {
  protocol?: string;
  ports?: string | null;
  bidirectional?: boolean;
  peer?: Option | null;
  destination?: Option | null;
  postureChecks?: PostureCheck[];
  sshLocalUsers?: string[];
  sshAccess?: string;
};

/** NetBird SSH's two kinds of access, as in NetBird's dashboard. */
const SSH_ACCESS: Option[] = [{ label: "Full access", value: "full" }, { label: "Limited access", value: "limited" }];

type SelectionOverride = { protocol?: string; destination?: Option; sshAccess?: string };

function withOverride(defaults: SelectionDefaults, override: SelectionOverride = {}): SelectionDefaults {
  return { ...defaults, protocol: override.protocol ?? defaults.protocol, destination: override.destination ?? defaults.destination, sshAccess: override.sshAccess ?? defaults.sshAccess };
}

function accessSelectionBlocks(defaults: SelectionDefaults, peerField?: { actionId: string; label: string }): any[] {
  const protocol = String(defaults.protocol ?? "tcp").toLowerCase();
  const blocks: any[] = [];
  if (peerField) blocks.push(externalSelectInput("peer", peerField.actionId, peerField.label, "Search NetBird peers", { initial: defaults.peer, loadOnOpen: true }));
  blocks.push(externalSelectInput("destination", "netbird_destination_select", "Destination", "Search groups, peers, resources, or cloud roles", { initial: defaults.destination, dispatchAction: true }));
  // Posture checks apply to every destination, cloud roles included.
  if (isCloudDestination(defaults.destination?.value)) return [...blocks, postureChecksInput(defaults.postureChecks ?? [])];
  blocks.push(selectInput("protocol", "Protocol", PROTOCOLS, protocol, true));
  if (protocol === "tcp" || protocol === "udp") {
    blocks.push(textInput("ports", "Ports / ranges", { placeholder: "e.g. 22, 5432, 9000-9999", optional: true, initial: defaults.ports, hint: "Leave empty to allow all ports." }));
  }
  if (protocol !== "netbird-ssh") {
    blocks.push(checkboxInput("bidirectional", "Direction", "Two-way: the destination can also connect back to the device", defaults.bidirectional ?? false));
  } else {
    // Full access: log in as any local user. Limited access: only the users listed (picking it redraws the form).
    const access = defaults.sshAccess ?? (defaults.sshLocalUsers?.length ? "limited" : "full");
    blocks.push(selectInput("ssh_access", "SSH access", SSH_ACCESS, access, true));
    if (access === "limited") {
      blocks.push(textInput("ssh_users", "Local users", { placeholder: "e.g. ubuntu, ec2-user", initial: defaults.sshLocalUsers?.join(", ") }));
    }
  }
  blocks.push(postureChecksInput(defaults.postureChecks ?? []));
  return blocks;
}

export function isCloudDestination(value?: string | null): boolean {
  return String(value ?? "").startsWith("cloud:");
}

/** Defaults for the review modal: whatever the requester picked (profile + device), with an optional protocol override. */
function reviewDefaults(request: ApprovalItem): SelectionDefaults {
  const p = request.profile;
  return {
    protocol: p?.policyProtocol,
    ports: p?.policyPorts,
    bidirectional: p ? String(p.policyBidirectional) === "true" : undefined,
    peer: request.requestedPeerId ? { label: request.requestedPeerLabel ?? request.requestedPeerId, value: `peer:${request.requestedPeerId}` } : null,
    destination: p ? destinationOption(p.targetKind, p.targetId, p.targetLabel, p.targetResourceType) : null,
    postureChecks: parsePostureChecks(p?.postureChecks),
    sshLocalUsers: storedLocalUsers(p?.sshLocalUsers)
  };
}

export function accessReviewModalView(input: { metadata: ModalMetadata; request: ApprovalItem; override?: SelectionOverride }) {
  const blocks = [
    { type: "section", text: mrkdwn(requestDetails(input.request)) },
    { type: "divider" },
    ...accessSelectionBlocks(withOverride(reviewDefaults(input.request), input.override), { actionId: "netbird_requester_peer_select", label: "Requester's device" }),
    durationSelect("Duration", input.request.durationMinutes, input.request.durationMinutes)
  ];
  return modal(NETBIRD_ACCESS_REVIEW_MODAL_CALLBACK_ID, input.metadata, "Review request", blocks, "Grant");
}

export function accessRejectModalView(input: { metadata: ModalMetadata; request: ApprovalItem }) {
  return modal(NETBIRD_ACCESS_REJECT_MODAL_CALLBACK_ID, input.metadata, "Reject request", [
    { type: "section", text: mrkdwn(requestDetails(input.request)) },
    textInput("reject_reason", "Reason for rejecting", { placeholder: "Shown to the requester", optional: true, multiline: true })
  ], "Reject");
}

export function accessGrantModalView(input: { metadata: ModalMetadata; override?: SelectionOverride }) {
  const blocks = [
    ...accessSelectionBlocks(withOverride({}, input.override), { actionId: "netbird_source_peer_select", label: "Peer/device" }),
    durationSelect("Duration", 60),
    textInput("reason", "Reason / note", { placeholder: "Why is this direct temporary access needed?", multiline: true })
  ];
  return modal(NETBIRD_ACCESS_GRANT_MODAL_CALLBACK_ID, input.metadata, "Grant access", blocks, "Grant");
}

export function profilesModalView(input: { metadata: ModalMetadata; profiles: Profile[] }) {
  const blocks: any[] = [
    {
      type: "section",
      text: mrkdwn("Preset access that users can request."),
      accessory: { type: "button", action_id: "netbird_profile_new", text: plain("New profile"), style: "primary", value: "new" }
    }
  ];
  if (!input.profiles.length) blocks.push({ type: "section", text: mrkdwn("No profiles yet. Until you add one, approvers choose the access for every request.") });
  for (const profile of input.profiles.slice(0, 30)) {
    blocks.push(
      { type: "divider" },
      { type: "section", text: mrkdwn(`*${userText(profile.name)}*${profile.description ? `\n${userText(profile.description)}` : ""}\n${profileSummary(profile)}`) },
      { type: "actions", elements: [
        { type: "button", action_id: "netbird_profile_edit", text: plain("Edit"), value: profile.id },
        { type: "button", action_id: "netbird_profile_delete", text: plain("Delete"), style: "danger", value: profile.id,
          confirm: confirmDialog("Delete profile?", `Delete ${userText(profile.name)}? Pending requests that use it will need a manual review.`, "Delete") }
      ] }
    );
  }
  return modal(undefined, input.metadata, "Access profiles", blocks, undefined, "Close");
}

/** Choices for "Auto-approvals per day"; "0" means no limit. */
const AUTO_LIMIT_CHOICES: Option[] = [
  { label: "No limit", value: "0" },
  ...[1, 2, 3, 5, 10].map((n) => ({ label: `${n} per person`, value: String(n) }))
];

/**
 * Who a profile is auto-approved for. Only the owner gets these fields.
 * `override` keeps what the owner already picked when the form is redrawn (protocol or destination changed).
 */
function autoApprovalBlocks(p: Profile | null | undefined, viewerRole: string | undefined, override?: { users: string[]; limit?: string }): any[] {
  // Only the owner sees (and changes) who is auto-approved.
  if (viewerRole !== "owner") return [];
  const users = override?.users ?? autoApproveUsersOf(p);
  const limit = override?.limit ?? String(p?.autoApproveDailyLimit ?? 0);
  return [
    {
      type: "input",
      block_id: "auto_approve_users",
      optional: true,
      label: plain("Auto-approve for"),
      element: { type: "multi_users_select", action_id: "auto_approve_users", placeholder: plain("Nobody"), ...(users.length ? { initial_users: users } : {}) }
    },
    { ...selectInput("auto_approve_limit", "Auto-approvals per day", AUTO_LIMIT_CHOICES, AUTO_LIMIT_CHOICES.some((o) => o.value === limit) ? limit : "0"), optional: true }
  ];
}

export function profileEditModalView(input: { metadata: ModalMetadata; profile?: Profile | null; override?: SelectionOverride; viewerRole?: string; autoOverride?: { users: string[]; limit?: string } }) {
  const p = input.profile;
  const blocks = [
    textInput("name", "Name", { placeholder: "e.g. prod-db", initial: p?.name }),
    textInput("description", "Description", { placeholder: "Shown to requesters", optional: true, initial: p?.description }),
    ...accessSelectionBlocks(withOverride({
      protocol: p?.policyProtocol,
      ports: p?.policyPorts,
      bidirectional: p ? String(p.policyBidirectional) === "true" : undefined,
      destination: p ? destinationOption(p.targetKind, p.targetId, p.targetLabel, p.targetResourceType) : null,
      postureChecks: parsePostureChecks(p?.postureChecks),
      sshLocalUsers: storedLocalUsers(p?.sshLocalUsers)
    }, input.override)),
    durationSelect("Maximum duration", p?.maxDurationMinutes ?? 240),
    ...autoApprovalBlocks(p, input.viewerRole, input.autoOverride)
  ];
  return modal(NETBIRD_PROFILE_EDIT_MODAL_CALLBACK_ID, { ...input.metadata, profileId: p?.id }, p ? "Edit profile" : "New profile", blocks, "Save");
}

function formatExpiry(value?: Date | string | null): string {
  return value ? slackDateWithRemaining(value) : "No expiry";
}

export function accessRequestsModalView(input: { metadata: ModalMetadata; requests: RequestItem[] }) {
  const blocks: any[] = [
    { type: "section", text: mrkdwn("Your pending and active requests.") }
  ];
  const pending = input.requests.filter((request) => request.status === "pending");
  const active = input.requests.filter((request) => request.status === "accepted");

  if (!input.requests.length) {
    blocks.push({ type: "divider" }, { type: "section", text: mrkdwn("✅ You do not have any pending or active temporary access requests.") });
  }
  if (pending.length) {
    blocks.push({ type: "divider" }, { type: "header", text: plain(`Pending approval (${pending.length})`) });
    for (const request of pending) {
      blocks.push(
        { type: "section", text: mrkdwn(requesterDetails(request)) },
        { type: "actions", elements: [
          { type: "button", action_id: "netbird_access_change_approver", text: plain("Change approver"), value: request.id },
          { type: "button", action_id: "netbird_access_cancel_request", text: plain("Cancel request"), style: "danger", value: request.id }
        ] }
      );
    }
  }
  if (active.length) {
    blocks.push({ type: "divider" }, { type: "header", text: plain(`Active access (${active.length})`) });
    for (const request of active) {
      blocks.push({ type: "section", text: mrkdwn(requesterDetails(request)) });
      if (request.extensionPendingWith) {
        blocks.push({ type: "context", elements: [mrkdwn(`⏳ Extension requested, waiting for <@${request.extensionPendingWith}>.`)] });
      } else if (request.grantId) {
        blocks.push({ type: "actions", elements: [{ type: "button", action_id: "netbird_extension_request", text: plain("Request extension"), style: "primary", value: request.grantId }] });
      }
    }
  }
  return modal(undefined, input.metadata, "Access requests", blocks, undefined, "Close");
}

function requesterDetails(request: RequestItem): string {
  const approver = slackWho(request.approverSlackUserId, "not assigned");
  return [
    request.status === "accepted" ? `*Approved by:* ${approver}` : `*Approver:* ${approver}`,
    `*Access:* ${request.destination}`,
    `*Device:* ${request.peer}`,
    ...(request.requires ? [`*Requires:* ${request.requires}`] : []),
    request.status === "accepted" ? `*Expires:* ${formatExpiry(request.expiresAt)}` : `*Duration:* ${request.duration}`,
    `*Reason:* ${userText(request.reason)}`
  ].join("\n");
}

export function accessChangeApproverModalView(input: { metadata: ModalMetadata; request: RequestItem }) {
  return modal(NETBIRD_ACCESS_CHANGE_APPROVER_MODAL_CALLBACK_ID, input.metadata, "Change approver", [
    { type: "section", text: mrkdwn(requesterDetails(input.request)) },
    externalSelectInput("approver", "netbird_admin_user_select", "New approver", "Choose an admin", { loadOnOpen: true })
  ], "Update");
}

export function accessCancelRequestModalView(input: { metadata: ModalMetadata; request: RequestItem }) {
  return modal(NETBIRD_ACCESS_CANCEL_REQUEST_MODAL_CALLBACK_ID, input.metadata, "Cancel request", [
    { type: "section", text: mrkdwn(`${requesterDetails(input.request)}\n\nCancelling this request removes it from your pending requests and from the approver's queue.`) }
  ], "Cancel request", "Keep request");
}

function grantSummary(grant: GrantItem): string[] {
  const by = slackWho(grant.createdBySlackUserId);
  return [
    ...(grant.requesterSlackUserId ? [`• *Requester:* <@${grant.requesterSlackUserId}>`, `• *Approved by:* ${by}`] : [`• *Granted by:* ${by}`]),
    `• *Access:* ${grant.access}`,
    `• *Device:* ${grant.device}`,
    `• *Expires:* ${formatExpiry(grant.expiresAt)}`,
    ...(grant.reason ? [`• *Reason:* ${grant.reason}`] : [])
  ];
}

export function activeGrantsModalView(input: { metadata: ModalMetadata; grants: GrantItem[]; viewerSlackUserId?: string; viewerPeerIds?: string[] }) {
  const blocks: any[] = [];
  if (!input.grants.length) {
    blocks.push({ type: "section", text: mrkdwn("✅ No temporary access is active.") });
  } else {
    blocks.push({ type: "section", text: mrkdwn("Temporary access that is active now.") }, { type: "divider" });
    for (const grant of input.grants.slice(0, 20)) {
      const warning = grant.status === "revoke_failed"
        ? [`:warning: *Expired, but removing the NetBird policy failed. Retrying every minute.*${grant.revokeError ? `\nLast error: ${grant.revokeError.slice(0, 300)}` : ""}`]
        : [];
      blocks.push(
        { type: "section", text: mrkdwn([
          ...warning,
          ...grantSummary(grant)
        ].join("\n")) },
        ...(grant.pendingExtension ? [{ type: "context", elements: [mrkdwn(`⏳ Extension of ${grant.pendingExtension.extendBy} requested, waiting for ${grant.pendingExtension.approverSlackUserId ? `<@${grant.pendingExtension.approverSlackUserId}>` : "an approver"}.`)] }] : []),
        { type: "actions", elements: [
          ...(grant.status === "active" && !grant.pendingExtension && grant.requesterSlackUserId !== input.viewerSlackUserId && !(input.viewerPeerIds ?? []).includes(grant.peerId)
            && !(!grant.requesterSlackUserId && grant.createdBySlackUserId === input.viewerSlackUserId) ? [{ type: "button", action_id: "netbird_grant_extend", text: plain("Extend"), value: grant.id }] : []),
          { type: "button", action_id: "netbird_access_revoke_grant", text: plain("Revoke"), style: "danger", value: grant.id }
        ] },
        { type: "divider" }
      );
    }
  }
  return modal(undefined, input.metadata, "Active grants", blocks, undefined, "Close");
}

export function accessRevokeGrantModalView(input: { metadata: ModalMetadata; grant: GrantItem }) {
  return modal(NETBIRD_ACCESS_REVOKE_GRANT_MODAL_CALLBACK_ID, input.metadata, "Revoke access", [
    { type: "section", text: mrkdwn(["*Revoke this temporary access?*", ...grantSummary(input.grant)].join("\n")) }
  ], "Revoke", "Keep access");
}

function liveGrantLines(f: { access: string; device: string; expiresAt: Date }): string[] {
  return [`*Access:* ${f.access}`, `*Device:* ${f.device}`, `*Expires:* ${formatExpiry(f.expiresAt)}`];
}

export function extensionRequestModalView(input: { metadata: ModalMetadata; grant: { access: string; device: string; expiresAt: Date }; limitMinutes?: number; approver?: Option | null; autoApproval?: AutoApproval }) {
  const max = input.limitMinutes ?? Infinity;
  const auto = input.autoApproval?.auto === true;

  return modal(NETBIRD_EXTENSION_REQUEST_MODAL_CALLBACK_ID, input.metadata, "Request extension", [
    { type: "section", text: mrkdwn(liveGrantLines(input.grant).join("\n")) },
    durationSelect("Extend by", Math.min(60, max), max),
    textInput("reason", "Reason", { placeholder: "Why do you need more time?", multiline: true }),
    ...(auto ? [] : [externalSelectInput("approver", "netbird_admin_user_select", "Approver", "Choose an admin", { loadOnOpen: true, initial: input.approver })])
  ], auto ? "Extend" : "Request");
}

export function extensionApprovalBlocks(f: ExtensionFacts): any[] {
  return [
    { type: "section", text: mrkdwn([
      `*Requester:* <@${f.requesterSlackUserId}>`,
      ...liveGrantLines(f),
      `*Extend by:* ${f.extendBy}`,
      ...(f.reason ? [`*Reason:* ${userText(f.reason)}`] : [])
    ].join("\n")) },
    { type: "actions", elements: [
      { type: "button", action_id: "netbird_extension_approve", text: plain("Approve"), style: "primary", value: f.extensionId,
        confirm: confirmDialog("Approve extension?", `Extend <@${f.requesterSlackUserId}>'s access by ${f.extendBy}?`, "Approve") },
      { type: "button", action_id: "netbird_extension_reject", text: plain("Reject"), style: "danger", value: f.extensionId,
        confirm: confirmDialog("Reject extension?", `Reject <@${f.requesterSlackUserId}>'s extension? Their access still ends as planned.`, "Reject") }
    ] }
  ];
}

export function grantExtendModalView(input: { metadata: ModalMetadata; grant: GrantItem }) {
  return modal(NETBIRD_GRANT_EXTEND_MODAL_CALLBACK_ID, input.metadata, "Extend access", [
    { type: "section", text: mrkdwn(grantSummary(input.grant).join("\n")) },
    durationSelect("Extend by", 60)
  ], "Extend");
}

export function expiryReminderBlocks(input: { grantId: string; access: string; device: string; expiresAt: Date }): any[] {
  return [
    { type: "section", text: mrkdwn([`⏰ *Your access expires soon*`, ...liveGrantLines(input)].join("\n")) },
    { type: "actions", elements: [{ type: "button", action_id: "netbird_extension_request", text: plain("Request extension"), style: "primary", value: input.grantId }] }
  ];
}

const ROLE_CHOICES: Option[] = [{ label: "User", value: "user" }, { label: "Admin", value: "admin" }];

type LinkedAccount = { id: string; name: string };

export function usersModalView(input: { metadata: ModalMetadata; users: Array<{ slackUserId: string; role: string }>; viewerSlackUserId: string; viewerRole: string }) {
  const viewerIsOwner = input.viewerRole === "owner";
  const blocks: any[] = [
    {
      type: "section",
      text: mrkdwn("People who can use NetBird JITA."),
      accessory: { type: "button", action_id: "netbird_user_add", text: plain("Add user"), style: "primary", value: "add" }
    },
    { type: "divider" }
  ];
  const rank = (role: string) => (role === "owner" ? 0 : role === "admin" ? 1 : 2);
  const shown = [...input.users].sort((a, b) => rank(a.role) - rank(b.role)).slice(0, 90);
  for (const user of shown) {
    const you = user.slackUserId === input.viewerSlackUserId;
    // Read-only rows: yourself, the owner, and (unless you're the owner) admins.
    if (you || user.role === "owner" || (user.role === "admin" && !viewerIsOwner)) {
      const row: any = { type: "section", text: mrkdwn(`<@${user.slackUserId}> — *${user.role}*${you ? " (you)" : ""}`) };
      blocks.push(row);
      continue;
    }
    // Only the owner can make someone an admin.
    const roles = viewerIsOwner ? ROLE_CHOICES : ROLE_CHOICES.filter((o) => o.value === "user");
    // The owner can hand ownership to an admin from the admin's own dropdown.
    const transfer = viewerIsOwner && user.role === "admin" ? [{ label: "Make owner", value: "owner" }] : [];
    const options = [...roles, ...transfer, { label: "NetBird account", value: "netbird" }, { label: "Remove access", value: "remove" }]
      .map((o) => slackOption({ label: o.label, value: `${user.slackUserId}:${o.value}` }));
    blocks.push({
      type: "section",
      text: mrkdwn(`<@${user.slackUserId}>`),
      accessory: {
        type: "static_select",
        action_id: "netbird_user_role_change",
        options,
        initial_option: options.find((o) => o.value === `${user.slackUserId}:${user.role}`)
      }
    });
  }
  if (!input.users.length) blocks.push({ type: "section", text: mrkdwn("No users are registered yet.") });
  if (input.users.length > shown.length) blocks.push({ type: "context", elements: [mrkdwn(`Showing ${shown.length} of ${input.users.length} users. Use the container CLI \`netbird-jita user list\` for the full list.`)] });
  return modal(undefined, input.metadata, "Users", blocks, undefined, "Close");
}

export function messageModalView(metadata: ModalMetadata, title: string, text: string) {
  return modal(undefined, metadata, title, [{ type: "section", text: mrkdwn(text) }], undefined, "OK");
}

export function userRoleModalView(input: { metadata: ModalMetadata; targetUserId: string; role: string; askNetBird?: boolean }) {
  const remove = input.role === "remove";
  const owner = input.role === "owner";
  const question = remove
    ? `Remove <@${input.targetUserId}>'s access to the bot?`
    : owner
      ? `Make <@${input.targetUserId}> the *owner*? You'll become an admin.`
      : `Make <@${input.targetUserId}> ${input.role === "admin" ? "an" : "a"} *${input.role}*?`;
  return {
    ...modal(NETBIRD_USER_ROLE_MODAL_CALLBACK_ID, { ...input.metadata, targetUserId: input.targetUserId, role: input.role }, owner ? "Transfer ownership" : "Change role",
      [
        { type: "section", text: mrkdwn(question) },
        ...(input.askNetBird ? [
          { type: "section", text: mrkdwn("No NetBird user has their Slack email. Which NetBird account do they use?") },
          netbirdAccountInput([], false, false)
        ] : [])
      ], remove ? "Remove" : owner ? "Transfer" : "Change"),
    notify_on_close: true
  };
}

export const MATCH_BY_EMAIL = { label: "Match by Slack email", value: "match:email" };
export const NO_ACCOUNT = { label: "No NetBird account", value: "match:none" };

function netbirdAccountInput(initial: LinkedAccount[], noAccount = false, preselect = true) {
  const current = noAccount ? NO_ACCOUNT : initial.length ? { label: initial[0].name, value: [...initial.map((a) => a.id)].sort().join(",") } : MATCH_BY_EMAIL;
  return {
    type: "input",
    block_id: "netbird_users",
    label: plain("NetBird account"),
    element: {
      type: "external_select",
      action_id: "netbird_user_account_select",
      min_query_length: 0,
      ...(preselect ? { initial_option: slackOption(current) } : { placeholder: plain("Choose their NetBird account") })
    }
  };
}

export function userNetBirdModalView(input: { metadata: ModalMetadata; targetUserId: string; accounts: LinkedAccount[]; noAccount?: boolean }) {
  return {
    ...modal(NETBIRD_USER_NETBIRD_MODAL_CALLBACK_ID, { ...input.metadata, targetUserId: input.targetUserId }, "NetBird account", [
      { type: "section", text: mrkdwn(`Which NetBird account does <@${input.targetUserId}> use?`) },
      netbirdAccountInput(input.accounts, input.noAccount)
    ], "Save"),
    notify_on_close: true
  };
}

export function addUserModalView(input: { metadata: ModalMetadata; viewerRole?: string }) {
  const roles = input.viewerRole === "owner" ? ROLE_CHOICES : ROLE_CHOICES.filter((o) => o.value === "user");
  return modal(NETBIRD_USER_ADD_MODAL_CALLBACK_ID, input.metadata, "Add user", [
    { type: "input", block_id: "target", label: plain("User"), element: { type: "users_select", action_id: "target", placeholder: plain("Select a Slack user") } },
    selectInput("role", "Role", roles, "user"),
    netbirdAccountInput([])
  ], "Save");
}
