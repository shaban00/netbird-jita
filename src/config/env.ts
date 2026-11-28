import dotenv from "dotenv";

// Quiet: dotenv 17+ otherwise logs a line every time it loads.
dotenv.config({ quiet: true });

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}.`);
  return value;
}

function optionalEnv(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

const netbirdUrl = requireEnv("NETBIRD_URL").replace(/\/+$/, "");
let parsedNetbirdUrl: URL;
try {
  parsedNetbirdUrl = new URL(netbirdUrl);
} catch {
  throw new Error("NETBIRD_URL must be a valid URL, for example https://api.netbird.io.");
}

// The NetBird token is sent with every call, so it must not travel unencrypted (plain http is fine on the same machine).
if (parsedNetbirdUrl.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(parsedNetbirdUrl.hostname)) {
  throw new Error("NETBIRD_URL must use https:// (http:// is only allowed for localhost).");
}

/** A DATABASE_URL that's set must be one we understand, so a typo doesn't silently fall back to SQLite. */
function databaseUrl(value?: string): string | undefined {
  if (value && !/^(sqlite:|postgres:\/\/|postgresql:\/\/)/.test(value)) {
    throw new Error("DATABASE_URL must start with postgres://, postgresql://, or sqlite: (or be left empty for the default SQLite file).");
  }
  return value;
}

/** Slack accepts a channel name ("#netbird-audit") or ID ("C0123ABCD") when posting; names get their "#". */
export function auditChannel(value?: string): string | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  if (/^[CG][A-Z0-9]{8,}$/.test(v)) return v;
  return `#${v.replace(/^#/, "").toLowerCase()}`;
}

export const env = {
  SLACK_BOT_TOKEN: requireEnv("SLACK_BOT_TOKEN"),
  SLACK_APP_TOKEN: requireEnv("SLACK_APP_TOKEN"),
  NETBIRD_URL: netbirdUrl,
  NETBIRD_TOKEN: requireEnv("NETBIRD_TOKEN"),
  DATABASE_URL: databaseUrl(optionalEnv("DATABASE_URL")),
  /** Where audit events are posted: a channel name ("netbird-audit" or "#netbird-audit"), or a channel ID. */
  SLACK_AUDIT_CHANNEL: auditChannel(optionalEnv("SLACK_AUDIT_CHANNEL")),
  NODE_ENV: optionalEnv("NODE_ENV") ?? "production",
  LOG_LEVEL: optionalEnv("LOG_LEVEL") ?? "info",
  /** Only grant access from peers owned by the requester (matched by Slack email to NetBird user). Default on. */
  ENFORCE_PEER_OWNERSHIP: optionalEnv("ENFORCE_PEER_OWNERSHIP")?.toLowerCase() !== "false"
};
