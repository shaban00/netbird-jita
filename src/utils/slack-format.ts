/** The bot itself, as the approver of auto-approved access and the actor of automatic actions. */
export const SYSTEM_ACTOR = "system";

/** How a person (or the bot) is named in Slack: a mention, or "NetBird JITA (automatic)" for the bot. */
export function slackWho(slackUserId: string | null | undefined, fallback = "unknown"): string {
  if (!slackUserId) return fallback;
  return slackUserId === SYSTEM_ACTOR ? "NetBird JITA (automatic)" : `<@${slackUserId}>`;
}

export function slackDate(value: Date | string | number, format = "{date_short_pretty} at {time}"): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const epoch = Math.floor(date.getTime() / 1000);
  const fallback = date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  return `<!date^${epoch}^${format}|${fallback}>`;
}

function formatRemainingTime(date: Date, now: Date): string {
  const remainingMs = date.getTime() - now.getTime();
  if (remainingMs <= 0) return "expired";

  const totalMinutes = Math.max(1, Math.ceil(remainingMs / 60_000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;

  const parts: string[] = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (minutes || !parts.length) parts.push(`${minutes}m`);
  return `${parts.slice(0, 2).join(" ")} remaining`;
}

/** Slack-localised date plus the time left, e.g. "Nov 19 at 3:00 PM • 1h 20m remaining". */
export function slackDateWithRemaining(value: Date | string | number, now = new Date()): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return `${slackDate(date)} • ${formatRemainingTime(date, now)}`;
}

export function userText(value: unknown): string {
  return String(value ?? "").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\s*[\r\n]+\s*/g, " ").trim();
}

export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1).replace(/<[^>]*$/, "");
  return `${cut}…`;
}
