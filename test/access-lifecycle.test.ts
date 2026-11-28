import { auditCount, freshDatabase, isPostgres, netbird, rawQuery } from "./helpers/setup.js";
import { auditDetailsLine } from "../src/workflows/audit.js";
import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { db, withExclusiveLock } from "../src/db/index.js";
import { getUserRole, loadRoleState, setGlobalRole } from "../src/config/roles.js";
import * as access from "../src/commands/access.js";
import { expireAccessGrantsOnce } from "../src/jobs/expire-access-grants.js";

const selection = (): access.AccessSelection => ({ peerId: "p1", peerLabel: "laptop-1", targetKind: "group", targetId: "g1", targetLabel: "databases", protocol: "tcp", ports: "5432" });

function newRequest(requester = "UUSER1", approver = "UADMIN1", duration = "1h") {
  return access.accessRequest({ requesterSlackUserId: requester, durationText: duration, reason: "testing", approverSlackUserId: approver, requestedPeerId: "p1", requestedPeerLabel: "laptop-1" });
}

before(async () => {
  await freshDatabase();
  await setGlobalRole("UADMIN1", "admin");
  await setGlobalRole("UADMIN2", "admin");
  await setGlobalRole("UUSER1", "user");
});

beforeEach(() => {
  netbird.policies.length = 0;
  netbird.calls.length = 0;
  netbird.failDeletes = false;
  netbird.slowPosts = false;
});

describe("requesting", () => {
  it("does not start the expiry clock until approval", async () => {
    const { requestId } = await newRequest();
    const row = await db.accessRequest.findUnique({ where: { id: requestId } });
    assert.equal(row.expiresAt ?? null, null);
    // Pretend the approver took three hours.
    await db.accessRequest.update({ where: { id: requestId }, data: { requestedAt: new Date(Date.now() - 3 * 3600_000) } });
    await access.approveAccess(requestId, "UADMIN1", selection());
    const [grant] = await db.accessGrant.findMany({ where: { accessRequestId: requestId } });
    const minutesLeft = (new Date(grant.expiresAt).getTime() - Date.now()) / 60_000;
    assert.ok(minutesLeft > 59 && minutesLeft <= 60, `expected ~60 minutes left, got ${minutesLeft}`);
  });

  it("refuses unregistered requesters and non-admin approvers", async () => {
    await assert.rejects(newRequest("UNOBODY"), /not registered/);
    await assert.rejects(newRequest("UUSER1", "UUSER1"), /own request/);
    await setGlobalRole("UUSER2", "user");
    await assert.rejects(newRequest("UUSER1", "UUSER2"), /must be an admin/);
  });
});

describe("self-approval", () => {
  it("cannot pick or reassign to yourself", async () => {
    await assert.rejects(newRequest("UADMIN1", "UADMIN1"), /own request/);
    const { requestId } = await newRequest("UADMIN1", "UADMIN2");
    await assert.rejects(access.changeAccessRequestApprover({ requesterSlackUserId: "UADMIN1", requestId, newApproverSlackUserId: "UADMIN1" }), /own request/);
  });

});

describe("approving is atomic", () => {
  it("two concurrent approvals create exactly one policy", async () => {
    const { requestId } = await newRequest();
    netbird.slowPosts = true;
    const results = await Promise.allSettled([access.approveAccess(requestId, "UADMIN1", selection()), access.approveAccess(requestId, "UADMIN1", selection())]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(netbird.policies.length, 1);
  });

  it("an approved request cannot then be rejected or cancelled", async () => {
    const { requestId } = await newRequest();
    await access.approveAccess(requestId, "UADMIN1", selection());
    await assert.rejects(access.rejectAccess(requestId, "UADMIN1"));
    await assert.rejects(access.cancelAccessRequest({ requesterSlackUserId: "UUSER1", requestId }));
  });

  it("if the grant row cannot be saved, the NetBird policy is deleted and the request goes back to pending", async () => {
    const { requestId } = await newRequest();
    const original = db.accessGrant.create;
    (db.accessGrant as any).create = async () => { throw new Error("disk full"); };
    try {
      await assert.rejects(access.approveAccess(requestId, "UADMIN1", selection()), /disk full/);
    } finally {
      (db.accessGrant as any).create = original;
    }
    assert.ok(netbird.calls.includes(`DELETE /api/policies/pol-${netbird.policies.length}`), "policy rolled back");
    assert.equal((await db.accessRequest.findUnique({ where: { id: requestId } })).status, "pending");
  });

  it("recovers requests left mid-approval by a crash", async () => {
    const orphan = await newRequest();
    await db.accessRequest.update({ where: { id: orphan.requestId }, data: { status: "approving" } });
    const granted = await newRequest();
    await access.approveAccess(granted.requestId, "UADMIN1", selection());
    await db.accessRequest.update({ where: { id: granted.requestId }, data: { status: "approving" } });

    await access.recoverInterruptedApprovals();
    assert.equal((await db.accessRequest.findUnique({ where: { id: orphan.requestId } })).status, "pending");
    assert.equal((await db.accessRequest.findUnique({ where: { id: granted.requestId } })).status, "approved");
  });
});

describe("expiry", () => {
  async function expiredGrant() {
    const { requestId } = await newRequest();
    await access.approveAccess(requestId, "UADMIN1", selection());
    const [grant] = await db.accessGrant.findMany({ where: { accessRequestId: requestId } });
    await db.accessGrant.update({ where: { id: grant.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    return { grantId: grant.id as string, requestId };
  }

  it("removes the policy and marks grant and request expired", async () => {
    const { grantId, requestId } = await expiredGrant();
    await expireAccessGrantsOnce();
    assert.equal((await db.accessGrant.findUnique({ where: { id: grantId } })).status, "expired");
    assert.equal((await db.accessRequest.findUnique({ where: { id: requestId } })).status, "expired");
    assert.ok(netbird.calls.some((c) => c.startsWith("DELETE /api/policies/")));

    const [record] = await rawQuery("select slack_user_id, command_args from command_audit_logs where command = 'access.expired' order by created_at desc limit 1");
    assert.equal(record.slack_user_id, "system");
    const details = typeof record.command_args === "string" ? JSON.parse(record.command_args) : record.command_args;
    assert.equal(auditDetailsLine(details), "requester: <@UUSER1> · access: TCP 5432 to databases · device: laptop-1");
  });

  it("retries failed removals every cycle, shows them to admins, and alerts once", async () => {
    const { grantId } = await expiredGrant();
    const alertsBefore = await auditCount("access.expiry_revoke_failed");
    netbird.failDeletes = true;
    await expireAccessGrantsOnce();
    await expireAccessGrantsOnce();
    await expireAccessGrantsOnce();
    assert.equal(await auditCount("access.expiry_revoke_failed") - alertsBefore, 1, "alerted once across three failed cycles");
    const grant = await db.accessGrant.findUnique({ where: { id: grantId } });
    assert.equal(grant.status, "revoke_failed");
    assert.match(grant.revokeError, /500/);
    assert.ok((await access.grantItems()).some((g) => g.id === grantId && g.status === "revoke_failed"), "visible in /netbird grants");

    netbird.failDeletes = false;
    await expireAccessGrantsOnce();
    assert.equal((await db.accessGrant.findUnique({ where: { id: grantId } })).status, "expired");
  });

  it("an admin can revoke a grant whose cleanup failed", async () => {
    const { grantId } = await expiredGrant();
    netbird.failDeletes = true;
    await expireAccessGrantsOnce();
    netbird.failDeletes = false;
    await access.revokeAccessGrant({ grantId, actorSlackUserId: "UADMIN1" });
    assert.equal((await db.accessGrant.findUnique({ where: { id: grantId } })).status, "revoked");
  });
});

describe("roles", () => {
  it("never reads as unregistered while reloading", async () => {
    let sawNone = false;
    const reloads = Array.from({ length: 20 }, () => loadRoleState());
    for (let i = 0; i < 200; i++) {
      if (getUserRole("UADMIN1") !== "admin") sawNone = true;
      await new Promise((resolve) => setImmediate(resolve));
    }
    await Promise.all(reloads);
    assert.equal(sawNone, false);
  });

  it("keeps the last known roles if the database is unavailable", async () => {
    const original = db.globalRole.findMany;
    (db.globalRole as any).findMany = async () => { throw new Error("db down"); };
    try {
      await loadRoleState();
    } finally {
      (db.globalRole as any).findMany = original;
    }
    assert.equal(getUserRole("UADMIN1"), "admin");
  });

  it("admins cannot change their own role from Slack", async () => {
    await assert.rejects(setGlobalRole("UADMIN1", "user", "UADMIN1"), /own role/);
  });
});

describe("expiry job lock", () => {
  it("is released after each run", async () => {
    assert.equal(await withExclusiveLock("test-lock", async () => {}), true);
    assert.equal(await withExclusiveLock("test-lock", async () => {}), true);
  });

  it("lets only one runner in at a time on Postgres", { skip: !isPostgres && "Postgres only (SQLite runs a single instance)" }, async () => {
    let inside = 0;
    let maxInside = 0;
    const job = () => withExclusiveLock("test-lock", async () => {
      inside++;
      maxInside = Math.max(maxInside, inside);
      await new Promise((resolve) => setTimeout(resolve, 100));
      inside--;
    });
    const ran = await Promise.all([job(), job(), job()]);
    assert.equal(ran.filter(Boolean).length, 1);
    assert.equal(maxInside, 1);
  });
});
