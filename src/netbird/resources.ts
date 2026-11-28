import { netbird, NetBirdApiError } from "./client.js";
import { unwrapList, type NetBirdObject } from "./types.js";
import { jsonList } from "../utils/json-list.js";

/** Longest list of local users an SSH grant can name. */
const MAX_LOCAL_USERS = 10;

export type TargetKind = "group" | "peer" | "resource" | "cloud";
type PolicyProtocol = "all" | "tcp" | "udp" | "icmp" | "netbird-ssh";

export async function listPeers(): Promise<NetBirdObject[]> {
  return unwrapList(await netbird.get<any>("/api/peers"));
}

export async function listUsers(): Promise<NetBirdObject[]> {
  return unwrapList(await netbird.get<any>("/api/users"));
}

export async function listGroups(): Promise<NetBirdObject[]> {
  return unwrapList(await netbird.get<any>("/api/groups"));
}

export async function listAllNetworkResources(): Promise<NetBirdObject[]> {
  const networks = unwrapList(await netbird.get<any>("/api/networks"));
  const out: NetBirdObject[] = [];
  for (const network of networks) {
    const networkId = String(network.id ?? "");
    if (!networkId) continue;
    const raw = await netbird.get<any>(`/api/networks/${encodeURIComponent(networkId)}/resources`).catch(() => undefined);
    if (!raw) continue;
    const networkName = network.name ?? networkId;
    for (const resource of unwrapList(raw)) {
      out.push({ ...resource, name: `${networkName}/${resource.name ?? resource.address ?? resource.id}` });
    }
  }
  return out;
}

/**
 * Connected cloud roles (spydasec/netbird "Cloud" destinations), named "<role> (<PROVIDER> <account>)".
 * Returns [] on NetBird servers without cloud access (the endpoint is missing there).
 */
export async function listCloudRoles(): Promise<NetBirdObject[]> {
  const [roles, accesses] = await Promise.all([
    netbird.get<any>("/api/cloud-roles").then(unwrapList).catch(() => []),
    netbird.get<any>("/api/cloud-access").then(unwrapList).catch(() => [])
  ]);
  const accessById = new Map(accesses.map((a) => [String(a.id), a]));
  return roles
    .filter((role) => String(role.status ?? "connected") === "connected")
    .map((role) => {
      const access = accessById.get(String(role.cloud_access_id));
      const where = access ? ` (${String(access.provider ?? "").toUpperCase()} ${access.provider_account_id ?? access.name ?? ""})`.replace(/\s+\)/, ")") : "";
      return { ...role, name: `${role.name ?? role.id}${where}` };
    });
}

type PortRange = { start: number; end: number };

function parsePolicyPortSpec(spec?: string | null): PortRange[] {
  const ranges = new Map<string, PortRange>();
  for (const part of (spec ?? "").split(",")) {
    const item = part.trim();
    if (!item) continue;
    const match = item.match(/^(\d{1,5})(?:\s*-\s*(\d{1,5}))?$/);
    if (!match) throw new Error(`Invalid port '${item}'. Use comma-separated ports and ranges, for example: 5432,443,8000-8100.`);
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (start < 1 || end > 65535 || start > end) throw new Error(`Invalid port or range '${item}'. Ports must be between 1 and 65535.`);
    ranges.set(`${start}-${end}`, { start, end });
  }
  return [...ranges.values()];
}

/** Canonical text form of a port spec ("5432,8000-8100"), or undefined when empty. Throws on invalid input. */
export function normalizePolicyPortSpec(spec?: string | null): string | undefined {
  const parts = parsePolicyPortSpec(spec).map((r) => (r.start === r.end ? String(r.start) : `${r.start}-${r.end}`));
  return parts.length ? parts.join(",") : undefined;
}

function cleanPolicyToken(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "access";
}

function normalizePolicyProtocol(protocol?: string): PolicyProtocol {
  const value = String(protocol ?? "all").trim().toLowerCase();
  if (["all", "tcp", "udp", "icmp", "netbird-ssh"].includes(value)) return value as PolicyProtocol;
  throw new Error("Invalid protocol. Use all, tcp, udp, icmp, or netbird-ssh.");
}

type TemporaryPolicyInput = {
  peerId: string;
  targetKind: TargetKind;
  targetId: string;
  targetResourceType?: string;
  targetLabel: string;
  peerLabel?: string;
  requestId: string;
  expiresAt: Date;
  protocol?: string;
  portSpec?: string;
  bidirectional?: boolean;
  postureCheckIds?: string[];
  sshLocalUsers?: string[];
  allGroupId?: string;
};

export function parseLocalUsers(text: string | null | undefined): string[] {
  const users = [...new Set(String(text ?? "").split(/[\s,]+/).map((u) => u.trim()).filter(Boolean))];
  for (const user of users) {
    if (!/^[a-z_][a-z0-9_.-]{0,31}$/i.test(user)) throw new Error(`'${user}' isn't a valid local user name. Use names like deploy or ubuntu.`);
  }
  if (users.length > MAX_LOCAL_USERS) throw new Error(`List at most ${MAX_LOCAL_USERS} local users.`);
  return users;
}

export function storedLocalUsers(value: unknown): string[] {
  return jsonList(value).filter((u): u is string => typeof u === "string" && u.length > 0);
}

export function sameLocalUsers(a: unknown, b: unknown): boolean {
  return JSON.stringify(storedLocalUsers(a).sort()) === JSON.stringify(storedLocalUsers(b).sort());
}

let allGroupCache: string | undefined;

async function allGroupId(): Promise<string> {
  if (allGroupCache) return allGroupCache;
  const group = unwrapList(await netbird.get<any>("/api/groups")).find((g) => String(g.name) === "All");
  if (!group?.id) throw new Error("NetBird's \"All\" group wasn't found, so SSH access can't be limited to local users.");
  allGroupCache = String(group.id);
  return allGroupCache;
}

/** The policy body for a temporary grant, plus the effective settings it applies. Shared by create and update. */
function temporaryPolicyBody(input: TemporaryPolicyInput, name?: string) {
  // Cloud roles are not network traffic: the role is granted as a whole, one-way, with no ports.
  const cloud = input.targetKind === "cloud";
  const protocol = cloud ? "all" : normalizePolicyProtocol(input.protocol);
  const portRanges = protocol === "netbird-ssh" ? [{ start: 22, end: 22 }] : protocol === "tcp" || protocol === "udp" ? parsePolicyPortSpec(input.portSpec) : [];
  const bidirectional = protocol === "netbird-ssh" || input.targetKind === "resource" || cloud ? false : input.bidirectional === true;
  const shortId = cleanPolicyToken(input.requestId.replace(/-/g, "").slice(0, 12));
  const safeName = cleanPolicyToken(input.targetLabel).toLowerCase();
  const policyName = name ?? `netbird-jita-${safeName}-${shortId}`;

  const expires = `${input.expiresAt.toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const description = `Temporary access${input.peerLabel ? ` from ${input.peerLabel}` : ""} to ${input.targetLabel}. Expires ${expires}.`;
  const rule: Record<string, unknown> = {
    name: policyName,
    description,
    enabled: true,
    action: "accept",
    bidirectional,
    protocol,
    sourceResource: { id: input.peerId, type: "peer" }
  };
  if (input.targetKind === "group") rule.destinations = [input.targetId];
  else if (input.targetKind === "peer") rule.destinationResource = { id: input.targetId, type: "peer" };
  else if (cloud) rule.destinationResource = { id: input.targetId, type: "cloud_integration" };
  else rule.destinationResource = { id: input.targetId, type: input.targetResourceType === "host" ? "peer" : input.targetResourceType || "subnet" };
  if (portRanges.length) rule.port_ranges = portRanges;
  const sshLocalUsers = protocol === "netbird-ssh" ? input.sshLocalUsers ?? [] : [];
  if (sshLocalUsers.length) {
    if (!input.allGroupId) throw new Error("NetBird's \"All\" group is needed to limit SSH access.");
    rule.authorized_groups = { [input.allGroupId]: sshLocalUsers };
  }

  const body = { name: policyName, description, enabled: true, source_posture_checks: input.postureCheckIds ?? [], rules: [rule] };
  const ports = portRanges.map((r) => (r.start === r.end ? String(r.start) : `${r.start}-${r.end}`)).join(",") || undefined;
  return { body, protocol, ports, bidirectional };
}

/**
 * Creates a one-rule NetBird policy from a single peer to a group, peer, network resource, or cloud role.
 * Applies the access rules: ports only for TCP/UDP, NetBird SSH is port 22, and SSH, resource, or cloud access is always one-way.
 * Returns the policy and the effective settings that were applied.
 */
export async function createTemporaryPeerPolicy(input: TemporaryPolicyInput): Promise<{ policy: NetBirdObject; protocol: PolicyProtocol; ports?: string; bidirectional: boolean }> {
  const { body, protocol, ports, bidirectional } = temporaryPolicyBody(await withAllGroup(input));
  let policy: NetBirdObject;
  try {
    policy = await netbird.post<NetBirdObject>("/api/policies", body);
  } catch (error) {
    await deletePoliciesNamed(body.name).catch(() => undefined);
    throw error;
  }
  return { policy, protocol, ports, bidirectional };
}

export async function updateTemporaryPolicyExpiry(policyId: string, input: TemporaryPolicyInput): Promise<void> {
  const current = await netbird.get<NetBirdObject>(`/api/policies/${encodeURIComponent(policyId)}`);
  if (current?.enabled === false) return;
  const { body } = temporaryPolicyBody(await withAllGroup(input), current?.name ? String(current.name) : undefined);
  
  if (ruleChanged(current?.rules?.[0], body.rules[0])) return;
  if (Array.isArray(current?.source_posture_checks)) {
    body.source_posture_checks = current.source_posture_checks.map((c: any) => (typeof c === "string" ? c : c?.id)).filter((id: unknown): id is string => typeof id === "string" && id.length > 0);
  }
  await netbird.put(`/api/policies/${encodeURIComponent(policyId)}`, body);
}

function ruleChanged(current: any, ours: any): boolean {
  if (!current) return false;
  const ports = (r: any) => JSON.stringify((r?.port_ranges ?? []).map((p: any) => [Number(p.start), Number(p.end)]).sort());
  return current.enabled === false
    || String(current.protocol ?? "") !== String(ours.protocol)
    || Boolean(current.bidirectional) !== Boolean(ours.bidirectional)
    || ports(current) !== ports(ours)
    || sshUsers(current) !== sshUsers(ours);
}

function sshUsers(rule: any): string {
  const groups = rule?.authorized_groups ?? {};
  return JSON.stringify(Object.keys(groups).sort().map((g) => [g, [...(groups[g] ?? [])].sort()]));
}

async function withAllGroup(input: TemporaryPolicyInput): Promise<TemporaryPolicyInput> {
  return input.sshLocalUsers?.length && !input.allGroupId ? { ...input, allGroupId: await allGroupId() } : input;
}

async function deletePoliciesNamed(name: string): Promise<void> {
  for (const policy of unwrapList(await netbird.get<any>("/api/policies"))) {
    if (String(policy.name) === name && policy.id) await deletePolicyIfPresent(String(policy.id));
  }
}

export async function listBotPolicies(): Promise<NetBirdObject[]> {
  const policies = unwrapList(await netbird.get<any>("/api/policies"));
  return policies.filter(isBotPolicy);
}

function isBotPolicy(p: NetBirdObject): boolean {
  const name = String(p.name ?? "");
  return /^netbird-jita-[a-z0-9_-]+-[a-z0-9_-]{1,12}$/.test(name) && String(p.description ?? "").startsWith("Temporary access");
}

export async function deletePolicyIfPresent(policyId?: string | null): Promise<void> {
  if (!policyId) return;
  try {
    await netbird.delete(`/api/policies/${encodeURIComponent(policyId)}`);
  } catch (error) {
    if (error instanceof NetBirdApiError && error.status === 404) return;
    throw error;
  }
}
