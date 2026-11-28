import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { Pool } from "pg";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";

type Row = Record<string, any>;
type Where = Record<string, any> | undefined;

type SqlEngine = {
  query<T = Row>(sql: string, params?: any[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
  run(sql: string, params?: any[]): Promise<number>;
  withExclusiveLock(name: string, fn: () => Promise<void>): Promise<boolean>;
};

function nowIso(): string { return new Date().toISOString(); }
function uuid(): string { return randomUUID(); }
function toDate(value: any): any {
  if (!value) return value;
  if (value instanceof Date) return value;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d;
}
function fromDb(row: Row | undefined | null): any {
  if (!row) return row;
  const out: Row = {};
  for (const [k, v] of Object.entries(row)) {
    const camel = k.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
    out[camel] = camel.endsWith("At") ? toDate(v) : v;
  }
  return out;
}
function toDbValue(v: any): any {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "boolean") return v ? "true" : "false";
  if (v !== null && typeof v === "object") return JSON.stringify(v);
  return v ?? null;
}
function snake(s: string): string { return s.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`); }
function translate(sql: string): string {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

class SqliteEngine implements SqlEngine {
  private db: Database.Database;
  constructor(file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  }
  async query<T = Row>(sql: string, params: any[] = []): Promise<T[]> {
    const stmt = this.db.prepare(sql);
    const values = params.map(toDbValue);
    if (/^\s*(select|with|pragma)/i.test(sql)) return stmt.all(...values) as T[];
    const info = stmt.run(...values);
    return [{ changes: info.changes, lastInsertRowid: String(info.lastInsertRowid) } as T];
  }
  async exec(sql: string): Promise<void> { this.db.exec(sql); }
  async run(sql: string, params: any[] = []): Promise<number> {
    return this.db.prepare(sql).run(...params.map(toDbValue)).changes;
  }
  async withExclusiveLock(_name: string, fn: () => Promise<void>): Promise<boolean> { await fn(); return true; }
}

class PgEngine implements SqlEngine {
  private pool: Pool;

  constructor(url: string) { this.pool = new Pool({ connectionString: url, max: 20, connectionTimeoutMillis: 10_000 }); }
  async query<T = Row>(sql: string, params: any[] = []): Promise<T[]> {
    const res = await this.pool.query(translate(sql), params.map(toDbValue));
    return res.rows as T[];
  }
  async exec(sql: string): Promise<void> { await this.pool.query(sql); }
  async run(sql: string, params: any[] = []): Promise<number> {
    const res = await this.pool.query(translate(sql), params.map(toDbValue));
    return res.rowCount ?? 0;
  }
  async withExclusiveLock(name: string, fn: () => Promise<void>): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      const { rows } = await client.query("SELECT pg_try_advisory_lock(hashtext($1)) AS locked", [name]);
      if (!rows[0]?.locked) return false;
      try {
        await fn();
      } finally {
        await client.query("SELECT pg_advisory_unlock(hashtext($1))", [name]);
      }
      return true;
    } finally {
      client.release();
    }
  }
}

const DATABASE_URL = env.DATABASE_URL;
const isPostgres = DATABASE_URL?.startsWith("postgres://") || DATABASE_URL?.startsWith("postgresql://");
const sqliteFile = DATABASE_URL?.startsWith("sqlite:") ? DATABASE_URL.slice("sqlite:".length) : "/data/netbird-jita.db";
const engine: SqlEngine = isPostgres ? new PgEngine(DATABASE_URL!) : new SqliteEngine(sqliteFile);

const uuidDefault = isPostgres ? "TEXT PRIMARY KEY DEFAULT (gen_random_uuid()::text)" : "TEXT PRIMARY KEY";

export async function initDatabase(): Promise<void> {
  if (isPostgres) await engine.exec(`CREATE EXTENSION IF NOT EXISTS pgcrypto;`);
  await engine.exec(`
CREATE TABLE IF NOT EXISTS global_roles (
  id ${uuidDefault},
  slack_user_id TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL,
  netbird_users TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS command_audit_logs (
  id ${uuidDefault},
  slack_user_id TEXT NOT NULL,
  slack_channel_id TEXT,
  command TEXT NOT NULL,
  command_args TEXT,
  status TEXT NOT NULL,
  netbird_object_type TEXT,
  netbird_object_id TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS access_requests (
  id ${uuidDefault},
  requester_slack_user_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  requested_duration_minutes INTEGER NOT NULL,
  status TEXT NOT NULL,
  approver_slack_user_id TEXT,
  profile_id TEXT,
  requested_peer_id TEXT,
  requested_peer_label TEXT,
  approval_message_channel TEXT,
  approval_message_ts TEXT,
  requested_at TEXT NOT NULL,
  approved_at TEXT,
  approved_via TEXT,
  denied_at TEXT
);
CREATE TABLE IF NOT EXISTS access_profiles (
  id ${uuidDefault},
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  target_kind TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_label TEXT,
  target_resource_type TEXT,
  policy_protocol TEXT NOT NULL,
  policy_ports TEXT,
  policy_bidirectional TEXT,
  posture_checks TEXT,
  ssh_local_users TEXT,
  max_duration_minutes INTEGER NOT NULL,
  auto_approve_users TEXT,
  auto_approve_daily_limit INTEGER,
  created_by_slack_user_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS access_grants (
  id ${uuidDefault},
  access_request_id TEXT,
  created_by_slack_user_id TEXT,
  reason TEXT,
  netbird_peer_id TEXT,
  netbird_peer_name TEXT,
  netbird_policy_id TEXT,
  target_kind TEXT,
  target_id TEXT,
  target_label TEXT,
  target_resource_type TEXT,
  policy_protocol TEXT,
  policy_ports TEXT,
  policy_bidirectional TEXT,
  posture_checks TEXT,
  ssh_local_users TEXT,
  status TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  revoke_error TEXT,
  reminder_sent_at TEXT
);
CREATE TABLE IF NOT EXISTS access_extensions (
  id ${uuidDefault},
  grant_id TEXT NOT NULL,
  requester_slack_user_id TEXT NOT NULL,
  approver_slack_user_id TEXT,
  extend_minutes INTEGER NOT NULL,
  reason TEXT,
  status TEXT NOT NULL,
  approval_message_channel TEXT,
  approval_message_ts TEXT,
  requested_at TEXT NOT NULL,
  decided_at TEXT,
  approved_via TEXT
);
CREATE INDEX IF NOT EXISTS idx_access_extensions_grant_status ON access_extensions(grant_id, status);
CREATE INDEX IF NOT EXISTS idx_access_extensions_approver_status ON access_extensions(approver_slack_user_id, status);
CREATE INDEX IF NOT EXISTS idx_access_requests_approver_status ON access_requests(approver_slack_user_id, status);
CREATE INDEX IF NOT EXISTS idx_access_requests_requester_status ON access_requests(requester_slack_user_id, status);
CREATE INDEX IF NOT EXISTS idx_access_grants_status_expires ON access_grants(status, expires_at);
`);
  logger.info({ component: "db", database: isPostgres ? "postgres" : "sqlite", sqliteFile: isPostgres ? undefined : sqliteFile }, "Database initialized");
}

function buildWhere(where?: Where): { sql: string; params: any[] } {
  if (!where || !Object.keys(where).length) return { sql: "", params: [] };
  const parts: string[] = [];
  const params: any[] = [];
  for (const [key, value] of Object.entries(where)) {
    if (key === "OR" && Array.isArray(value)) {
      const ors = value.map((item: any) => buildWhere(item)).filter((x: any) => x.sql);
      if (ors.length) {
        parts.push(`(${ors.map((x: any) => x.sql.replace(/^ WHERE /, "")).join(" OR ")})`);
        ors.forEach((x: any) => params.push(...x.params));
      }
    } else if (value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)) {
      if (Array.isArray(value.in)) { parts.push(`${snake(key)} IN (${value.in.map(() => "?").join(",")})`); params.push(...value.in); }
      else if (value.gt !== undefined) { parts.push(`${snake(key)} > ?`); params.push(value.gt); }
      else if (value.gte !== undefined) { parts.push(`${snake(key)} >= ?`); params.push(value.gte); }
      else if (value.lt !== undefined) { parts.push(`${snake(key)} < ?`); params.push(value.lt); }
      else if (value.lte !== undefined) { parts.push(`${snake(key)} <= ?`); params.push(value.lte); }
      else if (value.not !== undefined) { parts.push(`${snake(key)} <> ?`); params.push(value.not); }
    } else if (value === null) {
      parts.push(`${snake(key)} IS NULL`);
    } else {
      parts.push(`${snake(key)} = ?`); params.push(value);
    }
  }
  return { sql: parts.length ? ` WHERE ${parts.join(" AND ")}` : "", params };
}
function orderSql(orderBy: any): string {
  if (!orderBy) return "";
  const arr = Array.isArray(orderBy) ? orderBy : [orderBy];
  const parts = arr.flatMap((o: any) => Object.entries(o).map(([k, v]) => `${snake(k)} ${String(v).toUpperCase() === "DESC" ? "DESC" : "ASC"}`));
  return parts.length ? ` ORDER BY ${parts.join(", ")}` : "";
}
async function insert(table: string, data: Row): Promise<any> {
  const record: Row = { id: data.id ?? uuid(), ...data };
  const now = nowIso();
  if (["global_roles", "command_audit_logs", "access_profiles"].includes(table)) record.createdAt ??= now;
  if (["global_roles", "access_profiles"].includes(table)) record.updatedAt ??= now;
  if (table === "access_requests" || table === "access_extensions") record.requestedAt ??= now;
  if (table === "access_grants") record.grantedAt ??= now;
  const cols = Object.keys(record).map(snake);
  await engine.query(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`, Object.values(record));
  return findFirst(table, { id: record.id });
}
async function updateOne(table: string, where: Where, data: Row): Promise<any> {
  const w = buildWhere(where);
  const record = { ...data };
  if (["global_roles", "access_profiles"].includes(table)) record.updatedAt = nowIso();
  const entries = Object.entries(record).filter(([, v]) => v !== undefined);
  if (!entries.length) return findFirst(table, where);
  await engine.query(`UPDATE ${table} SET ${entries.map(([k]) => `${snake(k)} = ?`).join(", ")}${w.sql}`, [...entries.map(([, v]) => v), ...w.params]);
  return findFirst(table, where);
}
async function updateMany(table: string, where: Where, data: Row): Promise<number> {
  const w = buildWhere(where);
  const entries = Object.entries(data).filter(([, v]) => v !== undefined);
  if (!entries.length) return 0;
  return engine.run(`UPDATE ${table} SET ${entries.map(([k]) => `${snake(k)} = ?`).join(", ")}${w.sql}`, [...entries.map(([, v]) => v), ...w.params]);
}
async function findFirst(table: string, where?: Where): Promise<any> {
  const w = buildWhere(where);
  const rows = await engine.query(`SELECT * FROM ${table}${w.sql} LIMIT 1`, w.params);
  return fromDb(rows[0]);
}
async function findMany(table: string, args: any = {}): Promise<any[]> {
  const w = buildWhere(args.where);
  const limit = args.take ? ` LIMIT ${Number(args.take)}` : "";
  const rows = await engine.query(`SELECT * FROM ${table}${w.sql}${orderSql(args.orderBy)}${limit}`, w.params);
  return rows.map(fromDb);
}
async function count(table: string): Promise<number> {
  const rows = await engine.query<{ n: number | string }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return Number(rows[0]?.n ?? 0);
}
async function del(table: string, where?: Where): Promise<any> {
  const w = buildWhere(where);
  return engine.query(`DELETE FROM ${table}${w.sql}`, w.params);
}

export function withExclusiveLock(name: string, fn: () => Promise<void>): Promise<boolean> {
  return engine.withExclusiveLock(name, fn);
}

export const db = {
  globalRole: {
    findMany: (args: any = {}) => findMany("global_roles", args),
    delete: (args: any) => del("global_roles", args.where),
    findUnique: (args: any) => findFirst("global_roles", args.where),
    update: (args: any) => updateOne("global_roles", args.where, args.data),
    upsert: async (args: any) => (await findFirst("global_roles", args.where)) ? updateOne("global_roles", args.where, args.update) : insert("global_roles", args.create),
    count: () => count("global_roles"),
    transferOwnership: async (fromOwner: string, toAdmin: string): Promise<boolean> => {
      const changed = await engine.run(
        `UPDATE global_roles SET role = CASE WHEN slack_user_id = ? THEN 'owner' ELSE 'admin' END, updated_at = ?
         WHERE slack_user_id IN (?, ?)
           AND (SELECT COUNT(*) FROM global_roles WHERE (slack_user_id = ? AND role = 'owner') OR (slack_user_id = ? AND role = 'admin')) = 2`,
        [toAdmin, nowIso(), fromOwner, toAdmin, fromOwner, toAdmin]
      );
      return changed === 2;
    },
    demoteOtherOwners: (keep: string) => updateMany("global_roles", { role: "owner", slackUserId: { not: keep } }, { role: "admin", updatedAt: nowIso() })
  },
  commandAuditLog: { create: (args: any) => insert("command_audit_logs", args.data) },
  accessProfile: {
    create: (args: any) => insert("access_profiles", args.data),
    findUnique: (args: any) => findFirst("access_profiles", args.where),
    findMany: (args: any = {}) => findMany("access_profiles", args),
    update: (args: any) => updateOne("access_profiles", args.where, args.data),
    delete: (args: any) => del("access_profiles", args.where)
  },
  accessRequest: {
    create: (args: any) => insert("access_requests", args.data),
    findUnique: (args: any) => findFirst("access_requests", args.where),
    findMany: async (args: any = {}) => {
      const rows = await findMany("access_requests", args);
      if (args.include?.grants) for (const r of rows) r.grants = await findMany("access_grants", { where: { accessRequestId: r.id } });
      return rows;
    },
    update: (args: any) => updateOne("access_requests", args.where, args.data),
    updateMany: async (args: any) => ({ count: await updateMany("access_requests", args.where, args.data) }),
    count: () => count("access_requests")
  },
  accessGrant: {
    create: (args: any) => insert("access_grants", args.data),
    findUnique: async (args: any) => {
      const row = await findFirst("access_grants", args.where);
      if (row && args.include?.accessRequest) row.accessRequest = row.accessRequestId ? await findFirst("access_requests", { id: row.accessRequestId }) : null;
      return row;
    },
    findMany: async (args: any = {}) => {
      const rows = await findMany("access_grants", args);
      if (args.include?.accessRequest) for (const r of rows) r.accessRequest = r.accessRequestId ? await findFirst("access_requests", { id: r.accessRequestId }) : null;
      return rows;
    },
    update: (args: any) => updateOne("access_grants", args.where, args.data),
    updateMany: async (args: any) => ({ count: await updateMany("access_grants", args.where, args.data) }),
    count: () => count("access_grants")
  },
  accessExtension: {
    create: (args: any) => insert("access_extensions", args.data),
    findUnique: (args: any) => findFirst("access_extensions", args.where),
    findMany: (args: any = {}) => findMany("access_extensions", args),
    update: (args: any) => updateOne("access_extensions", args.where, args.data),
    updateMany: async (args: any) => ({ count: await updateMany("access_extensions", args.where, args.data) })
  }
};
