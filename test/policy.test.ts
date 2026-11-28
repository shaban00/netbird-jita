import { netbird } from "./helpers/setup.js";
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTemporaryPeerPolicy, deletePolicyIfPresent, normalizePolicyPortSpec } from "../src/netbird/resources.js";
import { netbirdDestinationOptionGroups, parseDestinationOptionValue, parsePeerOptionValue } from "../src/netbird/options.js";
import { parseDurationToMinutes } from "../src/utils/duration.js";
import { slackDateWithRemaining } from "../src/utils/slack-format.js";
import { auditDetailsLine } from "../src/workflows/audit.js";
import { auditChannel } from "../src/config/env.js";
import { durationLabel } from "../src/utils/duration.js";
import { peersOwnedByEmail, resetOwnershipCache } from "../src/netbird/ownership.js";

describe("port specs", () => {
  it("normalizes, de-duplicates, and keeps ranges", () => {
    assert.equal(normalizePolicyPortSpec(" 5432, 5432,8000 - 8100 "), "5432,8000-8100");
  });
  it("treats empty input as no restriction", () => {
    assert.equal(normalizePolicyPortSpec(""), undefined);
    assert.equal(normalizePolicyPortSpec(undefined), undefined);
  });
  for (const bad of ["abc", "70000", "0", "100-10", "22;23"]) {
    it(`rejects '${bad}'`, () => assert.throws(() => normalizePolicyPortSpec(bad)));
  }
});

describe("durations", () => {
  it("parses minutes, hours, and days", () => {
    assert.equal(parseDurationToMinutes("90m"), 90);
    assert.equal(parseDurationToMinutes("90"), 90);
    assert.equal(parseDurationToMinutes("2h"), 120);
    assert.equal(parseDurationToMinutes("1d"), 1440);
  });
  it("rejects zero and junk", () => {
    assert.throws(() => parseDurationToMinutes("0h"));
    assert.throws(() => parseDurationToMinutes("2 weeks"));
  });
  it("shows 'expired' rather than a negative remaining time", () => {
    assert.match(slackDateWithRemaining(new Date(Date.now() - 1000)), /• expired$/);
    assert.match(slackDateWithRemaining(new Date(Date.now() + 90 * 60_000)), /• 1h 30m remaining$/);
  });
});

describe("dropdown option values", () => {
  it("parses peers", () => {
    assert.equal(parsePeerOptionValue("peer:abc"), "abc");
    assert.throws(() => parsePeerOptionValue("group:abc"));
  });
  it("parses destinations", () => {
    assert.deepEqual(parseDestinationOptionValue("group:g1"), { targetKind: "group", targetId: "g1" });
    assert.deepEqual(parseDestinationOptionValue("peer:p9"), { targetKind: "peer", targetId: "p9", targetResourceType: "peer" });
    assert.deepEqual(parseDestinationOptionValue("resource:r1:host"), { targetKind: "resource", targetId: "r1", targetResourceType: "host" });
    assert.throws(() => parseDestinationOptionValue("unavailable"));
  });
});

describe("NetBird policy payloads", () => {
  beforeEach(() => { netbird.policies.length = 0; });
  const base = { peerId: "p1", targetLabel: "db servers", requestId: "req-1234-5678", expiresAt: new Date("2030-01-01T00:00:00Z") };
  const rule = () => netbird.policies[0].rules[0];

  it("peer → group over TCP with ports", async () => {
    const out = await createTemporaryPeerPolicy({ ...base, targetKind: "group", targetId: "g1", protocol: "tcp", portSpec: "5432,8000-8100", bidirectional: false });
    assert.deepEqual(rule().sourceResource, { id: "p1", type: "peer" });
    assert.deepEqual(rule().destinations, ["g1"]);
    assert.deepEqual(rule().port_ranges, [{ start: 5432, end: 5432 }, { start: 8000, end: 8100 }]);
    assert.equal(rule().bidirectional, false);
    assert.deepEqual(netbird.policies[0].source_posture_checks, []);
    assert.equal(out.ports, "5432,8000-8100");
    assert.match(netbird.policies[0].name, /^netbird-jita-db-servers-/);
    assert.equal(rule().name, netbird.policies[0].name);
    const expires = `${base.expiresAt.toISOString().slice(0, 16).replace("T", " ")} UTC`;
    assert.equal(netbird.policies[0].description, `Temporary access to db servers. Expires ${expires}.`);
    assert.equal(rule().description, netbird.policies[0].description);
    assert.doesNotMatch(JSON.stringify(netbird.policies[0]), /Request|req-1|for request/, "no request IDs in NetBird");
  });

  it("peer → peer is one-way unless two-way is asked for", async () => {
    const out = await createTemporaryPeerPolicy({ ...base, targetKind: "peer", targetId: "p9", protocol: "all" });
    assert.deepEqual(rule().destinationResource, { id: "p9", type: "peer" });
    assert.equal(rule().bidirectional, false);
    assert.equal(out.bidirectional, false);
    netbird.policies.length = 0;
    assert.equal((await createTemporaryPeerPolicy({ ...base, targetKind: "peer", targetId: "p9", protocol: "all", bidirectional: true })).bidirectional, true);
  });

  it("peer → resource is always one-way; 'host' maps to peer and the type defaults to subnet", async () => {
    await createTemporaryPeerPolicy({ ...base, targetKind: "resource", targetId: "r1", targetResourceType: "host", protocol: "tcp", bidirectional: true });
    assert.deepEqual(rule().destinationResource, { id: "r1", type: "peer" });
    assert.equal(rule().bidirectional, false);
    netbird.policies.length = 0;
    await createTemporaryPeerPolicy({ ...base, targetKind: "resource", targetId: "r2", protocol: "tcp" });
    assert.equal(rule().destinationResource.type, "subnet");
  });

  it("NetBird SSH is one-way on port 22, whatever was entered", async () => {
    const out = await createTemporaryPeerPolicy({ ...base, targetKind: "peer", targetId: "p9", protocol: "netbird-ssh", portSpec: "443", bidirectional: true });
    assert.deepEqual(rule().port_ranges, [{ start: 22, end: 22 }]);
    assert.equal(rule().bidirectional, false);
    assert.equal(out.ports, "22");
  });

  it("ICMP and All never send ports", async () => {
    for (const protocol of ["icmp", "all"]) {
      netbird.policies.length = 0;
      const out = await createTemporaryPeerPolicy({ ...base, targetKind: "group", targetId: "g1", protocol, portSpec: "443" });
      assert.equal(rule().port_ranges, undefined);
      assert.equal(out.ports, undefined);
    }
  });

  it("rejects unknown protocols before calling NetBird", async () => {
    await assert.rejects(createTemporaryPeerPolicy({ ...base, targetKind: "group", targetId: "g1", protocol: "sctp" }));
    assert.equal(netbird.policies.length, 0);
  });

  it("deleting a policy that is already gone is fine; other errors are not", async () => {
    await deletePolicyIfPresent(undefined);
    netbird.failDeletes = true;
    await assert.rejects(deletePolicyIfPresent("pol-x"));
    netbird.failDeletes = false;
  });
});

describe("audit details line", () => {
  it("mentions Slack users, counts arrays, skips objects and empties, truncates long text", () => {
    assert.equal(auditDetailsLine({ target: "U0C075L40JX", role: "admin" }), "user: <@U0C075L40JX> · role: admin");
    assert.equal(auditDetailsLine({ target: "U0C075L40JX", role: "remove" }), "user: <@U0C075L40JX>");
    assert.equal(auditDetailsLine({ items: ["a", "b"], selection: { x: 1 }, profileId: undefined, note: "" }), "items: 2");
    assert.equal(auditDetailsLine({ reason: "x".repeat(100) })!.length, "reason: ".length + 80);
    // Typed text can't ping the channel, add links or mentions, or add fake lines.
    assert.equal(auditDetailsLine({ reason: "<!channel> hi\nStatus: *succeeded* <https://evil|ok>" }), "reason: &lt;!channel&gt; hi Status: *succeeded* &lt;https://evil|ok&gt;");
    assert.equal(auditDetailsLine(undefined), undefined);
    assert.equal(auditDetailsLine({ selection: { a: 1 } }), undefined);
    assert.equal(auditDetailsLine({ profileId: "fa212dd4-feaa-4318-8075-a52ee9250d21", name: "test-tcp" }), "profile: test-tcp", "UUIDs stay out of Slack");
    // The request screenshot: plain names, fixed order, no NetBird IDs, duration in words, reason last.
    assert.equal(
      auditDetailsLine({ reason: "Testing nginx", duration: "60m", approverSlackUserId: "U0C075L40JX", profileId: "fa212dd4-feaa-4318-8075-a52ee9250d21", requestedPeerId: "d8vb9q46n00g008459i0", requestedPeerLabel: "shab", requestId: "a1dc4b4e-db74-4ca7-acad-25b56b76cffa", profile: "test-tcp" }),
      "approver: <@U0C075L40JX> · profile: test-tcp · device: shab · duration: 1 hour · reason: Testing nginx"
    );
  });

  it("lists an approval as requester → access → device → duration, without 'via' (kept in the database)", () => {
    assert.equal(
      auditDetailsLine({ requestId: "a1dc4b4e-db74-4ca7-acad-25b56b76cffa", via: "review", requesterSlackUserId: "UB8D19VED", access: "test-tcp — TCP 22 to staging-dgraph", device: "shab", duration: "30 minutes" }),
      "requester: <@UB8D19VED> · access: test-tcp — TCP 22 to staging-dgraph · device: shab · duration: 30 minutes"
    );
  });

  it("labels durations in words", () => {
    assert.deepEqual([5, 60, 90, 240, 300, 1440, 4320].map(durationLabel), ["5 minutes", "1 hour", "1 hour 30 minutes", "4 hours", "5 hours", "1 day", "3 days"]);
  });
});

describe("device ownership", () => {
  it("includes devices from every NetBird account with the same email, whatever order NetBird lists them in", async () => {
    // A second, device-less account for the same person (e.g. a local owner account next to the SSO one), listed first.
    netbird.users.unshift({ id: "nbu-user1-local", email: "user1@example.com" });
    netbird.peers.push({ id: "p3", name: "local-box", user_id: "nbu-user1-local" });
    try {
      resetOwnershipCache();
      assert.deepEqual((await peersOwnedByEmail("USER1@example.com")).map((p) => p.id).sort(), ["p1", "p3"]);
      await assert.rejects(peersOwnedByEmail("nobody@example.com"), (e: Error) => e.name === "NoNetBirdAccountError" && !e.message.includes("@"));
    } finally {
      netbird.users.shift();
      netbird.peers.pop();
      resetOwnershipCache();
    }
  });

  it("ignores blocked, pending-approval, inactive, and service accounts", async () => {
    const extra = [
      { id: "nbu-blocked", email: "user1@example.com", status: "active", is_blocked: true },
      { id: "nbu-pending", email: "user1@example.com", status: "active", pending_approval: true },
      { id: "nbu-invited", email: "user1@example.com", status: "invited" },
      { id: "nbu-service", email: "user1@example.com", status: "active", is_service_user: true }
    ];
    const users = [...netbird.users];
    const peers = [...netbird.peers];
    netbird.users.push(...extra);
    netbird.peers.push(...extra.map((u) => ({ id: `peer-of-${u.id}`, name: u.id, user_id: u.id })));
    try {
      resetOwnershipCache();
      assert.deepEqual((await peersOwnedByEmail("user1@example.com")).map((p) => p.id), ["p1"]);
    } finally {
      netbird.users.splice(0, netbird.users.length, ...users);
      netbird.peers.splice(0, netbird.peers.length, ...peers);
      resetOwnershipCache();
    }
  });
});

describe("cloud roles (spydasec/netbird cloud access)", () => {
  const base = { peerId: "p1", targetLabel: "AWS Administrator", requestId: "req-1", expiresAt: new Date(Date.now() + 3_600_000) };
  const rule = () => netbird.policies[0].rules[0];
  beforeEach(() => { netbird.policies.length = 0; });

  it("lists connected cloud roles under 'Cloud', labelled with provider and account", async () => {
    const groups = await netbirdDestinationOptionGroups("");
    const cloud = groups.find((g) => g.label.text === "Cloud")!;
    assert.deepEqual(cloud.options.map((o) => [o.text.text, o.value]), [["AWS Administrator (AWS 123456789012)", "cloud:role-admin"]]);
    assert.deepEqual(parseDestinationOptionValue("cloud:role-admin"), { targetKind: "cloud", targetId: "role-admin", targetResourceType: "cloud_integration" });
  });

  it("targets the role as a cloud_integration resource: all traffic, one-way, no ports, whatever was picked", async () => {
    const out = await createTemporaryPeerPolicy({ ...base, targetKind: "cloud", targetId: "role-admin", protocol: "tcp", portSpec: "22", bidirectional: true });
    assert.deepEqual(rule().sourceResource, { id: "p1", type: "peer" });
    assert.deepEqual(rule().destinationResource, { id: "role-admin", type: "cloud_integration" });
    assert.equal(rule().destinations, undefined);
    assert.equal(rule().protocol, "all");
    assert.equal(rule().port_ranges, undefined);
    assert.equal(rule().bidirectional, false);
    assert.deepEqual([out.protocol, out.ports, out.bidirectional], ["all", undefined, false]);
    assert.match(netbird.policies[0].name, /^netbird-jita-aws-administrator-/, "policy names are lowercase");
  });

  it("is simply absent on NetBird servers without cloud access", async () => {
    const [roles, accesses] = [netbird.cloudRoles.splice(0), netbird.cloudAccess.splice(0)];
    try {
      // The fake answers 404 for unknown routes, like upstream NetBird; here the lists are just empty.
      const groups = await netbirdDestinationOptionGroups("");
      assert.equal(groups.find((g) => g.label.text === "Cloud"), undefined);
    } finally {
      netbird.cloudRoles.push(...roles);
      netbird.cloudAccess.push(...accesses);
    }
  });
});

describe("audit channel setting", () => {
  it("takes a channel name, with or without #, or a channel ID", () => {
    assert.equal(auditChannel("netbird-audit"), "#netbird-audit");
    assert.equal(auditChannel(" #NetBird-Audit "), "#netbird-audit");
    assert.equal(auditChannel("C0123ABCD45"), "C0123ABCD45");
    assert.equal(auditChannel(""), undefined);
    assert.equal(auditChannel(undefined), undefined);
  });
});
