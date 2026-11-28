import { listPeers, listUsers } from "./resources.js";
import type { NetBirdObject } from "./types.js";
import { jsonList } from "../utils/json-list.js";

const CACHE_MS = 60_000;

export type NetBirdAccount = { id: string; name: string };

export function parseNetBirdAccounts(value: unknown): NetBirdAccount[] {
  return jsonList(value)
    .filter((a: any) => a && typeof a.id === "string" && a.id)
    .map((a: any) => ({ id: a.id, name: typeof a.name === "string" && a.name ? a.name : a.id }));
}

export function netbirdUserName(user: NetBirdObject): string {
  return String(user.name || user.email || user.id);
}

export class NoNetBirdAccountError extends Error {
  constructor(message = "No NetBird account matches this person's Slack email.") {
    super(message);
    this.name = "NoNetBirdAccountError";
  }
}
let cache: { at: number; users: NetBirdObject[]; peers: NetBirdObject[] } | undefined;

async function snapshot() {
  if (!cache || Date.now() - cache.at > CACHE_MS) {
    const [users, peers] = await Promise.all([listUsers(), listPeers()]);
    cache = { at: Date.now(), users, peers };
  }
  return cache;
}

/** A NetBird user who can actually sign in: active, not blocked, not awaiting approval, and a person (not a service user). */
function isActiveUser(user: NetBirdObject): boolean {
  return String(user.status ?? "active") === "active" && user.is_blocked !== true && user.pending_approval !== true && user.is_service_user !== true;
}

/**
 * NetBird peers that belong to the NetBird user(s) with this email (case-insensitive).
 * One person can have several NetBird accounts with the same email (e.g. an SSO login and a local owner account),
 * so peers from all of them are included.
 */
export async function peersOwnedByEmail(email: string): Promise<NetBirdObject[]> {
  const ids = new Set(await netbirdUserIdsByEmail(email));
  if (!ids.size) throw new NoNetBirdAccountError();
  return (await snapshot()).peers.filter((peer) => ids.has(String(peer.user_id)));
}

export async function netbirdUserIdsByEmail(email: string): Promise<string[]> {
  const { users } = await snapshot();
  const wanted = email.trim().toLowerCase();
  return users.filter((u) => isActiveUser(u) && String(u.email ?? "").trim().toLowerCase() === wanted).map((u) => String(u.id));
}

/**
 * NetBird peers of the given NetBird user IDs (an admin linked them to a Slack user). Only active users count,
 * so a blocked or deleted account stops giving access to its devices.
 */
export async function peersOwnedByUserIds(userIds: string[]): Promise<NetBirdObject[]> {
  const { users, peers } = await snapshot();
  const wanted = new Set(userIds);
  const ids = new Set(users.filter((u) => isActiveUser(u) && wanted.has(String(u.id))).map((u) => u.id));
  if (!ids.size) throw new NoNetBirdAccountError("The NetBird account linked to this person isn't active.");
  return peers.filter((peer) => ids.has(peer.user_id));
}

export async function activeNetBirdUsers(): Promise<NetBirdObject[]> {
  return (await snapshot()).users.filter(isActiveUser);
}

export function resetOwnershipCache() {
  cache = undefined;
}

export async function allPeers(): Promise<NetBirdObject[]> {
  return (await snapshot()).peers;
}
