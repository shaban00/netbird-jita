import fs from "node:fs";
import os from "node:os";
import path from "node:path";

Object.assign(process.env, {
  SLACK_BOT_TOKEN: "xoxb-test",
  SLACK_APP_TOKEN: "xapp-test",
  NETBIRD_URL: "https://netbird.test",
  NETBIRD_TOKEN: "test-token",
  SLACK_AUDIT_CHANNEL: "",
  ENFORCE_PEER_OWNERSHIP: "true",
  NODE_ENV: "test",
  LOG_LEVEL: process.env.TEST_LOG_LEVEL ?? "silent",
  DATABASE_URL: process.env.TEST_DATABASE_URL || `sqlite:${path.join(fs.mkdtempSync(path.join(os.tmpdir(), "netbird-jita-test-")), "test.db")}`
});

export const isPostgres = process.env.DATABASE_URL!.startsWith("postgres");

export const netbird = {
  users: [
    { id: "nbu-user1", email: "User1@Example.com" },
    { id: "nbu-other", email: "other@example.com" },
    { id: "nbu-admin1", email: "admin1@example.com" },
    { id: "nbu-admin2", email: "admin2@example.com" }
  ] as Array<Record<string, unknown>>,
  peers: [
    { id: "p1", name: "laptop-1", user_id: "nbu-user1" },
    { id: "p2", name: "someone-elses-laptop", user_id: "nbu-other" }
  ] as Array<Record<string, unknown>>,
  cloudRoles: [
    { id: "role-admin", name: "AWS Administrator", cloud_access_id: "acc-1", status: "connected" },
    { id: "role-pending", name: "AWS ReadOnly", cloud_access_id: "acc-1", status: "pending" }
  ] as any[],
  postureChecks: [
    { id: "pc-os", name: "Up-to-date OS", checks: {} },
    { id: "pc-disk", name: "Disk encryption", checks: {} }
  ] as any[],
  cloudAccess: [{ id: "acc-1", name: "Sandbox", provider: "aws", provider_account_id: "123456789012", status: "connected" }] as any[],
  puts: [] as Array<{ id: string; body: any }>,
  policies: [] as any[],
  calls: [] as string[],
  failDeletes: false,
  slowPosts: false,
  failPosts: false,
  deleted: new Set<string>()
};

globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
  const method = init.method ?? "GET";
  const route = String(url).replace(process.env.NETBIRD_URL!, "");
  netbird.calls.push(`${method} ${route}`);
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  if (method === "GET" && route === "/api/users") return json(netbird.users);
  if (method === "GET" && route === "/api/peers") return json(netbird.peers);
  if (method === "GET" && route === "/api/groups") return json([{ id: "g-all", name: "All" }]);
  if (method === "GET" && route === "/api/networks") return json([]);
  if (method === "GET" && route === "/api/cloud-roles") return json(netbird.cloudRoles);
  if (method === "GET" && route === "/api/posture-checks") return json(netbird.postureChecks);
  if (method === "GET" && route === "/api/cloud-access") return json(netbird.cloudAccess);
  if (method === "POST" && route === "/api/policies") {
    if (netbird.slowPosts) await new Promise((resolve) => setTimeout(resolve, 30));
    if (netbird.failPosts) return new Response("boom", { status: 500 });
    netbird.policies.push(JSON.parse(String(init.body)));
    return json({ id: `pol-${netbird.policies.length}` });
  }
  if (method === "GET" && route === "/api/policies") {
    return json(netbird.policies.map((p, i) => ({ id: `pol-${i + 1}`, ...p })).filter((p) => !netbird.deleted.has(p.id)));
  }
  if (method === "GET" && route.startsWith("/api/policies/")) {
    const index = Number(route.split("pol-")[1]) - 1;
    return json({ id: route.split("/").pop(), ...(netbird.policies[index] ?? { name: "unknown" }) });
  }
  if (method === "PUT" && route.startsWith("/api/policies/")) {
    netbird.puts.push({ id: String(route.split("/").pop()), body: JSON.parse(String(init.body)) });
    return json({ id: route.split("/").pop() });
  }
  if (method === "DELETE" && route.startsWith("/api/policies/")) {
    if (netbird.failDeletes) return new Response("boom", { status: 500 });
    netbird.deleted.add(String(route.split("/").pop()));
    return new Response(null, { status: 200 });
  }
  return new Response("not found", { status: 404 });
}) as typeof fetch;

type SlackCall = { t: "eph" | "dm" | "upd" | "open" | "push" | "update"; [key: string]: any };

/** A Slack Web API stand-in that records every call. `emails` maps Slack user IDs to profile emails. */
export function fakeSlack(emails: Record<string, string> = {}, opts: { ephemeralFails?: boolean } = {}) {
  const log: SlackCall[] = [];
  let ts = 0;
  const client = {
    chat: {
      postEphemeral: async (i: any) => {
        if (opts.ephemeralFails) throw new Error("channel_not_found");
        log.push({ t: "eph", ...i });
      },
      postMessage: async (i: any) => {
        const m = { t: "dm" as const, ts: String(++ts), ...i };
        log.push(m);
        return { channel: i.channel, ts: m.ts };
      },
      update: async (i: any) => { log.push({ t: "upd", ...i }); }
    },
    conversations: { open: async (i: any) => ({ channel: { id: `D-${i.users}` } }) },
    users: { info: async (i: any) => ({ user: { profile: { email: emails[i.user] } } }) },
    views: {
      open: async (i: any) => { log.push({ t: "open", ...i }); },
      push: async (i: any) => { log.push({ t: "push", ...i }); },
      update: async (i: any) => { log.push({ t: "update", ...i }); }
    }
  };
  return {
    client: client as any,
    log,
    last: (t: SlackCall["t"]) => [...log].reverse().find((c) => c.t === t),
    count: (t: SlackCall["t"]) => log.filter((c) => c.t === t).length,
    /** Latest DM to a user, optionally one whose content includes `text`. */
    dmTo: (user: string, text = "") => [...log].reverse().find((c) => c.t === "dm" && c.channel === `D-${user}` && JSON.stringify(c).includes(text)),
    /** Like dmTo, but fails the test if there is no such DM. */
    expectDm(user: string, text = ""): SlackCall {
      const dm = this.dmTo(user, text);
      if (!dm) throw new Error(`Expected a DM to ${user}${text ? ` containing "${text}"` : ""}`);
      return dm;
    }
  };
}

// ---------------------------------------------------------------------------
// Modal state builders
// ---------------------------------------------------------------------------

export const selected = (value: string, label = value) => ({ selected_option: { value, text: { text: label } } });
export const typed = (value: string) => ({ value });
/** State of the posture checks picker with these checks picked. */
export const picked = (...checks: Array<[id: string, name: string]>) => ({ netbird_posture_check_select: { selected_options: checks.map(([value, text]) => ({ value, text: { text } })) } });
/** All buttons in a list of blocks. */
export const buttons = (blocks: any[]) => blocks.flatMap((b: any) => b.elements ?? []);
export const button = (blocks: any[], actionId: string) => buttons(blocks).find((e: any) => e.action_id === actionId);

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

const TABLES = ["access_extensions", "access_grants", "access_requests", "access_profiles", "command_audit_logs", "global_roles"];

/** Runs raw SQL (one or more statements) against the test database, bypassing the app's schema setup. */
async function rawSql(sql: string): Promise<void> {
  if (isPostgres) {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    try { await pool.query(sql); } finally { await pool.end(); }
  } else {
    const Database = (await import("better-sqlite3")).default;
    const db = new Database(process.env.DATABASE_URL!.slice("sqlite:".length));
    try { db.exec(sql); } finally { db.close(); }
  }
}

/** Runs one SELECT and returns its rows. */
export async function rawQuery(sql: string): Promise<any[]> {
  if (isPostgres) {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    try { return (await pool.query(sql)).rows; } finally { await pool.end(); }
  }
  const Database = (await import("better-sqlite3")).default;
  const db = new Database(process.env.DATABASE_URL!.slice("sqlite:".length));
  try { return db.prepare(sql).all(); } finally { db.close(); }
}

/** Number of audit records for an event, e.g. "access.approved". */
export async function auditCount(event: string): Promise<number> {
  const [row] = await rawQuery(`SELECT COUNT(*) AS n FROM command_audit_logs WHERE command = '${event.replace(/'/g, "''")}'`);
  return Number(row?.n ?? 0);
}

/** Drops all tables (Postgres runs share one database), then creates the schema. */
export async function freshDatabase(): Promise<void> {
  if (isPostgres) await rawSql(TABLES.map((t) => `DROP TABLE IF EXISTS ${t} CASCADE;`).join("\n"));
  const { initDatabase } = await import("../../src/db/index.js");
  await initDatabase();
}
