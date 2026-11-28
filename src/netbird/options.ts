import { listAllNetworkResources, listCloudRoles, listGroups, listPeers, type TargetKind } from "./resources.js";
import type { NetBirdObject } from "./types.js";

const MAX_OPTIONS = 100;

type SlackOption = { text: { type: "plain_text"; text: string }; value: string };
type SlackOptionGroup = { label: { type: "plain_text"; text: string }; options: SlackOption[] };

function plain(text: string) {
  return { type: "plain_text" as const, text: text.slice(0, 75) || "Unnamed" };
}

/** Search matches the name shown in the list only */
function matchesQuery(obj: NetBirdObject, query?: string): boolean {
  const q = String(query ?? "").trim().toLowerCase();
  return !q || optionText(obj).toLowerCase().includes(q);
}

function optionText(obj: NetBirdObject): string {
  return String(obj.name ?? obj.hostname ?? obj.dns_label ?? obj.address ?? obj.id ?? "Unnamed");
}

function option(value: string, obj: NetBirdObject): SlackOption {
  return { text: plain(optionText(obj)), value };
}

function toOptions(objects: NetBirdObject[], query: string | undefined, value: (obj: NetBirdObject) => string): SlackOption[] {
  return objects.filter((obj) => matchesQuery(obj, query)).slice(0, MAX_OPTIONS).map((obj) => option(value(obj), obj));
}

/** Dropdown options for a list of peers, filtered by the search text. */
export function peerOptions(peers: NetBirdObject[], query?: string): SlackOption[] {
  return toOptions(peers, query, (peer) => `peer:${peer.id}`);
}

/** Dropdown options for NetBird users: "Name (email)", so admins can tell accounts with the same name apart. */
export function netbirdUserOptions(users: NetBirdObject[], query?: string): SlackOption[] {
  const q = String(query ?? "").trim().toLowerCase();
  const label = (u: NetBirdObject) => {
    const name = String(u.name ?? "").trim();
    const email = String(u.email ?? "").trim();
    return name && email && name.toLowerCase() !== email.toLowerCase() ? `${name} (${email})` : name || email || String(u.id);
  };
  // Accounts that look the same (e.g. an SSO login and a local account with one email) are one person: one entry whose
  // value lists all their IDs, so picking it links all of them, like matching by email does.
  const groups = new Map<string, string[]>();
  for (const u of users) groups.set(label(u), [...(groups.get(label(u)) ?? []), String(u.id)]);
  return [...groups.entries()]
    .map(([text, ids]) => ({ text, value: netbirdAccountValue(ids) }))
    .filter((o) => !q || o.text.toLowerCase().includes(q))
    .sort((a, b) => a.text.localeCompare(b.text))
    .slice(0, MAX_OPTIONS)
    .map((o) => ({ text: plain(o.text), value: o.value }));
}

/** The dropdown value for one person's NetBird account(s): their IDs, sorted, comma-separated. */
function netbirdAccountValue(ids: string[]): string {
  return [...ids].sort().join(",");
}

/** Dropdown options for NetBird posture checks, filtered by the search text. */
export function postureCheckOptions(checks: NetBirdObject[], query?: string): SlackOption[] {
  return toOptions(checks, query, (c) => String(c.id));
}

export async function netbirdPeerOptions(query?: string): Promise<SlackOption[]> {
  return peerOptions(await listPeers(), query);
}

export async function netbirdDestinationOptionGroups(query?: string): Promise<SlackOptionGroup[]> {
  const [groups, peers, resources, cloudRoles] = await Promise.all([
    listGroups().catch(() => []),
    listPeers().catch(() => []),
    listAllNetworkResources().catch(() => []),
    listCloudRoles().catch(() => [])
  ]);
  const resourceValue = (r: NetBirdObject) => `resource:${r.id}:${String(r.type ?? "subnet").replace(/[^a-zA-Z0-9_-]/g, "_")}`;
  const sections: Array<[string, SlackOption[]]> = [
    ["Groups", toOptions(groups, query, (g) => `group:${g.id}`)],
    ["Peers", toOptions(peers, query, (p) => `peer:${p.id}`)],
    ["Network resources", toOptions(resources, query, resourceValue)],
    ["Cloud", toOptions(cloudRoles, query, (r) => `cloud:${r.id}`)]
  ];
  return sections.filter(([, options]) => options.length).map(([label, options]) => ({ label: plain(label), options }));
}

export function parsePeerOptionValue(value: string): string {
  const [kind, ...rest] = String(value).split(":");
  const peerId = rest.join(":");
  if (kind !== "peer" || !peerId) throw new Error("Select a requester peer/device from the dropdown.");
  return peerId;
}

export function parseDestinationOptionValue(value: string): { targetKind: TargetKind; targetId: string; targetResourceType?: string } {
  const [kind, ...rest] = String(value).split(":");
  if (kind === "group" && rest[0]) return { targetKind: "group", targetId: rest.join(":") };
  if (kind === "peer" && rest[0]) return { targetKind: "peer", targetId: rest.join(":"), targetResourceType: "peer" };
  if (kind === "resource" && rest[0]) return { targetKind: "resource", targetId: rest[0], targetResourceType: rest[1] || "subnet" };
  if (kind === "cloud" && rest[0]) return { targetKind: "cloud", targetId: rest.join(":"), targetResourceType: "cloud_integration" };
  throw new Error("Select a NetBird destination from the dropdown.");
}
