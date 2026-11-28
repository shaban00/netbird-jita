import { env } from "../config/env.js";
import { db } from "../db/index.js";
import { errorFields, logger } from "../utils/logger.js";
import { clip, slackDate, slackWho, SYSTEM_ACTOR, userText } from "../utils/slack-format.js";
import { durationLabel, parseDurationToMinutes } from "../utils/duration.js";

type SlackPoster = {
  chat: { postMessage(args: { channel: string; text: string; mrkdwn?: boolean; unfurl_links?: boolean; unfurl_media?: boolean }): Promise<unknown> };
};

type AuditInput = {
  slackUserId: string;
  slackChannelId?: string;
  event: string;
  details?: unknown;
  status: "succeeded" | "failed";
  netbirdObjectType?: string;
  netbirdObjectId?: string;
  errorMessage?: string;
};

/** Actor for things the bot does on its own, such as expiring grants. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Friendly names for detail keys. Keys not listed keep their own name; keys ending in "Id"/"Ids" are internal and left out. */
const DETAIL_LABELS: Record<string, string> = {
  requesterSlackUserId: "requester", approverSlackUserId: "approver", newApproverSlackUserId: "new approver", oldApproverSlackUserId: "old approver",
  access: "access", device: "device",
  target: "user", previousOwner: "previous owner", role: "role", netbirdAccount: "NetBird account", profile: "profile", name: "profile", requestedPeerLabel: "device", requires: "requires", autoApprovedFor: "auto-approved for", autoApprovalTurnedOffFor: "auto-approval turned off for", duration: "duration", extendBy: "extend by", shortenedFrom: "shortened from",
  via: "via", note: "note", reason: "reason", rejectionReason: "rejection reason"
};
const DETAIL_ORDER = Object.keys(DETAIL_LABELS);

function detailValue(key: string, value: unknown): string | undefined {
  if (value === undefined || value === null || value === "" || typeof value === "object") return undefined;
  const text = String(value);
  if (UUID.test(text)) return undefined;
  if (key.endsWith("SlackUserId") || key === "target" || key === "previousOwner") return /^[UW][A-Z0-9]+$/.test(text) || text === SYSTEM_ACTOR ? slackWho(text) : userText(text);
  if (key === "duration" && /^\d+[mhd]?$/i.test(text)) {
    try {
      return durationLabel(parseDurationToMinutes(text));
    } catch {
      return userText(text);
    }
  }
  if (key === "autoApprovedFor" || key === "autoApprovalTurnedOffFor") return text;
  return clip(userText(text), 80);
}

/** One-line, human-readable summary of an audit event's details, e.g. "profile: test-tcp · device: shab · duration: 1 hour". The database keeps everything. */
export function auditDetailsLine(details: unknown): string | undefined {
  if (!details || typeof details !== "object") return undefined;
  const entries = Object.entries(details as Record<string, unknown>)
    .filter(([key]) => DETAIL_LABELS[key] || !/Ids?$/.test(key))
    .sort(([a], [b]) => (DETAIL_ORDER.indexOf(a) + 1 || 50) - (DETAIL_ORDER.indexOf(b) + 1 || 50));
  const parts: string[] = [];
  for (const [key, value] of entries) {
    if (key === "role" && value === "remove") continue; // the event name already says it
    if (key === "via") continue; // how it was done (one-click, Review, auto-approval…) stays in the database only
    const shown = Array.isArray(value) ? `${value.length}` : detailValue(key, value);
    if (shown !== undefined) parts.push(`${DETAIL_LABELS[key] ?? key}: ${shown}`);
  }
  return parts.length ? parts.join(" · ") : undefined;
}

export async function audit(input: AuditInput, slackClient?: SlackPoster): Promise<void> {
  try {
    const record = await db.commandAuditLog.create({
      data: {
        slackUserId: input.slackUserId,
        slackChannelId: input.slackChannelId,
        command: input.event,
        commandArgs: input.details,
        status: input.status,
        netbirdObjectType: input.netbirdObjectType,
        netbirdObjectId: input.netbirdObjectId,
        errorMessage: input.errorMessage
      }
    });
    logger.info({ component: "audit", auditLogId: record.id, event: input.event, slackUserId: input.slackUserId, status: input.status, errorMessage: input.errorMessage }, "Audit record written");
  } catch (error) {
    logger.error({ component: "audit", event: input.event, slackUserId: input.slackUserId, error: errorFields(error) }, "Failed to write audit record");
  }

  if (env.SLACK_AUDIT_CHANNEL && slackClient) {
    await slackClient.chat.postMessage({
      channel: env.SLACK_AUDIT_CHANNEL,
      mrkdwn: true,
      unfurl_links: false,
      unfurl_media: false,
      text: [
        `Actor: ${slackWho(input.slackUserId)}`,
        `Action: \`${input.event}\``,
        ...(auditDetailsLine(input.details) ? [`Details: ${auditDetailsLine(input.details)}`] : []),
        `Status: *${input.status}*${input.errorMessage ? ` — ${clip(userText(input.errorMessage), 200)}` : ""}`,
        `Time: ${slackDate(new Date())}`
      ].join("\n")
    }).catch((error) => logger.warn({ component: "audit", error: errorFields(error) }, "Failed to post audit message to Slack"));
  }
}
