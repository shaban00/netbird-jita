import { errorFields, logger } from "./logger.js";

const labelCache = new Map<string, { label: string; expiresAt: number }>();

export async function slackUserLabel(client: any, slackUserId: string): Promise<string> {
  const cached = labelCache.get(slackUserId);
  if (cached && cached.expiresAt > Date.now()) return cached.label;
  try {
    const { user = {} } = await client.users.info({ user: slackUserId });
    const profile = user.profile ?? {};
    const label = [profile.display_name_normalized, profile.display_name, profile.real_name_normalized, profile.real_name, user.real_name, user.name]
      .map((v) => (typeof v === "string" ? v.trim() : ""))
      .find(Boolean) ?? slackUserId;
    labelCache.set(slackUserId, { label, expiresAt: Date.now() + 5 * 60 * 1000 });
    return label;
  } catch (error) {
    logger.warn({ component: "slack_users", slackUserId, error: errorFields(error) }, "Failed to load Slack user label");
    return slackUserId;
  }
}

/** Calls a Slack Web API method with the bot token (for the CLI, which has no Bolt app). Throws with Slack's error code. */
async function slackApi(method: string, params: Record<string, string>, token: string): Promise<any> {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(15_000)
  });
  const body = await res.json().catch(() => ({ ok: false, error: `http_${res.status}` }));
  if (!body?.ok) throw Object.assign(new Error(String(body?.error ?? "unknown_error")), { slackError: String(body?.error ?? "") });
  return body;
}

/** The Slack user ID for an email address (needs the users:read.email scope). */
export async function slackUserIdByEmail(email: string, token: string): Promise<string> {
  const wanted = email.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(wanted)) throw new Error(`'${email}' isn't an email address. Use the person's Slack email, e.g. --slack-user-email jane@example.com.`);
  try {
    const body = await slackApi("users.lookupByEmail", { email: wanted }, token);
    const id = String(body.user?.id ?? "");
    if (!id) throw new Error(`Slack didn't return a user for ${wanted}.`);
    return id;
  } catch (error) {
    const code = (error as { slackError?: string }).slackError;
    if (code === "users_not_found") throw new Error(`No Slack user has the email ${wanted}.`);
    if (code === "missing_scope") throw new Error("The Slack app needs the users:read.email scope to look people up by email.");
    throw error;
  }
}

/** A Slack user's email, or undefined if Slack can't tell us (for showing people in the CLI). */
export async function slackEmailOf(slackUserId: string, token: string): Promise<string | undefined> {
  try {
    const body = await slackApi("users.info", { user: slackUserId }, token);
    return body.user?.profile?.email || undefined;
  } catch {
    return undefined;
  }
}
