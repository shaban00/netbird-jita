import { fakeSlack, freshDatabase, netbird, selected, typed } from "./helpers/setup.js";
import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setGlobalRole } from "../src/config/roles.js";
import { routeNetBirdCommand } from "../src/commands/router.js";
import { db } from "../src/db/index.js";
import * as access from "../src/commands/access.js";
import { saveProfile } from "../src/commands/profiles.js";
import { requestExtension } from "../src/commands/extensions.js";
import { expireAccessGrantsOnce, remindExpiringGrantsOnce } from "../src/jobs/expire-access-grants.js";
import * as h from "../src/workflows/modal-submissions.js";

const EMAILS = { UUSER1: "user1@example.com", UADMIN1: "admin1@example.com", UADMIN2: "admin2@example.com" };
let slack = fakeSlack(EMAILS);
let profileId = "";

const body = (user: string, extra: Record<string, unknown> = {}) => ({ user: { id: user }, team: { id: "T1" }, trigger_id: "trigger", ...extra });
const submit = (view: any, values: Record<string, unknown>) => ({ ...view, state: { values } });

async function command(user: string, text: string) {
  const before = slack.count("open");
  await routeNetBirdCommand({
    command: { text, user_id: user, team_id: "T1", team_name: "acme", channel_id: "C1", trigger_id: "trigger" },
    client: slack.client,
    respond: async () => undefined
  } as any);
  return slack.count("open") > before ? slack.last("open")!.view : undefined;
}

/** An approved 1-hour grant for UUSER1 from the "ssh" profile (max 2 hours), approved by UADMIN1. */
async function liveGrant(requester = "UUSER1") {
  // One live grant per person, profile and device: end this person's earlier test grants first.
  for (const g of await db.accessGrant.findMany({ where: { status: "active" }, include: { accessRequest: true } })) {
    if (g.accessRequest?.requesterSlackUserId === requester) await db.accessGrant.update({ where: { id: g.id }, data: { status: "revoked" } });
  }
  const { requestId } = await access.accessRequest({ requesterSlackUserId: requester, durationText: "60m", reason: "deploy", approverSlackUserId: "UADMIN1", profileId, requestedPeerId: "p1", requestedPeerLabel: "laptop-1" });
  await access.approveAccess(requestId, "UADMIN1", access.profileSelection((await access.approvalItem(requestId, "UADMIN1"))!));
  const [grant] = await db.accessGrant.findMany({ where: { accessRequestId: requestId } });
  return grant;
}

const minutesLeft = async (grantId: string) => (new Date((await db.accessGrant.findUnique({ where: { id: grantId } })).expiresAt).getTime() - Date.now()) / 60_000;

/** Opens "Request extension" for a grant and submits it. Returns the approver's DM. */
async function askForExtension(grantId: string, minutes = "30", from = "D-UUSER1") {
  await h.handleExtensionRequestAction({ client: slack.client, body: body("UUSER1", { channel: { id: from }, actions: [{ value: grantId }] }) });
  const form = slack.last("open")!.view;
  const values = { duration: { duration: selected(minutes) }, reason: { reason: typed("need more time") }, approver: { netbird_admin_user_select: selected("UADMIN1") } };
  assert.deepEqual(await h.extensionRequestModalErrors(submit(form, values)), {});
  await h.handleExtensionRequestSubmission({ client: slack.client, body: body("UUSER1"), view: submit(form, values) });
  return { form, dm: slack.expectDm("UADMIN1", "Extension request") };
}

const extensionButton = (dm: any, action: string) => dm.blocks.flatMap((b: any) => b.elements ?? []).find((e: any) => e.action_id === action);

before(async () => {
  await freshDatabase();
  await setGlobalRole("UADMIN1", "admin");
  await setGlobalRole("UADMIN2", "admin");
  await setGlobalRole("UUSER1", "user");
  await saveProfile("UADMIN1", { name: "ssh", targetKind: "group", targetId: "g1", targetLabel: "databases", policyProtocol: "tcp", policyPorts: "22", bidirectional: false, maxDurationText: "120m" });
  profileId = (await db.accessProfile.findUnique({ where: { name: "ssh" } })).id;
});

beforeEach(() => {
  slack = fakeSlack(EMAILS);
  netbird.policies.length = 0;
  netbird.puts.length = 0;
});

describe("requesting an extension", () => {
  it("is offered on active access, capped at the profile's maximum, and sent to the approver", async () => {
    const grant = await liveGrant();
    const requests = JSON.stringify(await command("UUSER1", "requests"));
    assert.match(requests, /"action_id":"netbird_extension_request"/);

    const { form, dm } = await askForExtension(grant.id);
    const options = form.blocks.find((b: any) => b.block_id === "duration").element.options.map((o: any) => o.value);
    assert.deepEqual(options, ["5", "10", "15", "30", "60", "120"], "no more than the profile's 2 hours");
    assert.equal(form.blocks.find((b: any) => b.block_id === "approver").element.initial_option.value, "UADMIN1", "the original approver is pre-selected");

    assert.match(JSON.stringify(dm.blocks), /\*Requester:\* <@UUSER1>\\n\*Access:\* ssh — TCP 22 to databases\\n\*Device:\* laptop-1\\n\*Expires:\* .*\\n\*Extend by:\* 30 minutes\\n\*Reason:\* need more time/);
    assert.match(slack.last("eph")!.text, /^✅ \*Extension requested\*\n\*Approver:\* <@UADMIN1>/);

    // While it is pending: shown to the requester, and a second request is refused.
    assert.match(JSON.stringify(await command("UUSER1", "requests")), /Extension requested, waiting for <@UADMIN1>/);
    await assert.rejects(requestExtension({ requesterSlackUserId: "UUSER1", grantId: grant.id, minutes: 15, reason: "x", approverSlackUserId: "UADMIN1" }), /already waiting/);
    assert.match(requests, /"text":"Request extension"\},"style":"primary"/, "the button is green");
    // In /netbird grants: the pending request is shown, and Extend is hidden until it is decided.
    const grantsView = await command("UADMIN1", "grants");
    assert.match(JSON.stringify(grantsView), /Extension of 30 minutes requested, waiting for <@UADMIN1>/);
    assert.ok(!grantsView.blocks.flatMap((b: any) => b.elements ?? []).some((e: any) => e.action_id === "netbird_grant_extend" && e.value === grant.id), "no Extend while a request is pending");
    // And it shows up in /netbird approvals.
    assert.match(JSON.stringify(await command("UADMIN1", "approvals")), /netbird_extension_approve/);
  });

  it("is refused above the profile's maximum and for someone else's access", async () => {
    const grant = await liveGrant();
    await h.handleExtensionRequestAction({ client: slack.client, body: body("UUSER1", { channel: { id: "D-UUSER1" }, actions: [{ value: grant.id }] }) });
    const form = slack.last("open")!.view;
    const errors = await h.extensionRequestModalErrors(submit(form, { duration: { duration: selected("480") }, reason: { reason: typed("x") }, approver: { netbird_admin_user_select: selected("UADMIN1") } }));
    assert.equal(errors.duration, "You can extend by at most 2 hours at a time.");
    await assert.rejects(requestExtension({ requesterSlackUserId: "UADMIN2", grantId: grant.id, minutes: 15, reason: "x", approverSlackUserId: "UADMIN1" }), /only extend your own access/);
    // Enforced on the server too, not just in the form.
    await assert.rejects(requestExtension({ requesterSlackUserId: "UUSER1", grantId: grant.id, minutes: 480, reason: "x", approverSlackUserId: "UADMIN1" }), /at most 2 hours/);
  });
});

describe("deciding an extension", () => {
  it("approving moves the expiry later, keeps the same NetBird policy, and tells the requester", async () => {
    const grant = await liveGrant();
    const { dm } = await askForExtension(grant.id, "30");
    const before = await minutesLeft(grant.id);
    await db.accessGrant.update({ where: { id: grant.id }, data: { reminderSentAt: new Date() } });

    await h.handleExtensionApproveAction({ client: slack.client, body: body("UADMIN1", { channel: { id: "D-UADMIN1" }, actions: [{ value: extensionButton(dm, "netbird_extension_approve").value }] }) });
    assert.ok(Math.abs((await minutesLeft(grant.id)) - before - 30) < 0.5, "30 minutes added to the existing expiry");
    assert.equal(netbird.policies.length, 1, "no new policy");
    assert.equal(netbird.puts.length, 1, "the policy description is updated");
    assert.match(netbird.puts[0].body.description, /^Temporary access from laptop-1 to databases\. Expires /);
    assert.equal((await db.accessGrant.findUnique({ where: { id: grant.id } })).reminderSentAt, null, "a new expiry gets a new reminder");

    const toRequester = slack.dmTo("UUSER1", "extension was approved")!;
    assert.match(toRequester.text, /^✅ \*Your extension was approved\*\n\*Approved by:\* <@UADMIN1>\n\*Access:\* ssh — TCP 22 to databases\n\*Device:\* laptop-1\n\*Added:\* 30 minutes\n\*Expires:\*/);
    assert.match(slack.log.find((c) => c.t === "upd" && c.ts === dm.ts)!.text, /^✅ \*Extension approved\*/);

    // A second click does nothing.
    await h.handleExtensionApproveAction({ client: slack.client, body: body("UADMIN1", { channel: { id: "D-UADMIN1" }, actions: [{ value: extensionButton(dm, "netbird_extension_approve").value }] }) });
    assert.match(slack.last("eph")!.text, /already handled/);
  });

  it("rejecting leaves the expiry unchanged", async () => {
    const grant = await liveGrant();
    const { dm } = await askForExtension(grant.id);
    const before = await minutesLeft(grant.id);
    await h.handleExtensionRejectAction({ client: slack.client, body: body("UADMIN1", { channel: { id: "D-UADMIN1" }, actions: [{ value: extensionButton(dm, "netbird_extension_reject").value }] }) });
    assert.ok(Math.abs((await minutesLeft(grant.id)) - before) < 0.1);
    assert.match(slack.dmTo("UUSER1", "rejected")!.text, /^❌ \*Your extension was rejected\*\n\*Rejected by:\* <@UADMIN1>/);
  });

  it("only the chosen approver can decide", async () => {
    const grant = await liveGrant();
    const { dm } = await askForExtension(grant.id);
    await h.handleExtensionApproveAction({ client: slack.client, body: body("UADMIN2", { channel: { id: "D-UADMIN2" }, actions: [{ value: extensionButton(dm, "netbird_extension_approve").value }] }) });
    assert.match(slack.last("eph")!.text, /not the approver/);
  });
});

describe("admins extending directly", () => {
  it("adds time from /netbird grants and tells the requester", async () => {
    const grant = await liveGrant();
    const before = await minutesLeft(grant.id);
    const grants = await command("UADMIN1", "grants");
    const extend = grants.blocks.flatMap((b: any) => b.elements ?? []).find((e: any) => e.action_id === "netbird_grant_extend" && e.value === grant.id);
    await h.handleGrantExtendAction({ client: slack.client, body: body("UADMIN1", { view: grants, actions: [{ value: extend.value }] }) });
    await h.handleGrantExtendSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(slack.last("push")!.view, { duration: { duration: selected("120") } }) });

    assert.ok(Math.abs((await minutesLeft(grant.id)) - before - 120) < 0.5);
    assert.match(slack.dmTo("UUSER1", "was extended")!.text, /^⏩ \*Your access was extended\*\n\*Extended by:\* <@UADMIN1>\n\*Access:\* ssh — TCP 22 to databases\n\*Device:\* laptop-1\n\*Added:\* 2 hours\n\*Expires:\*/);
  });

  it("an admin can't extend their own access: no Extend button, and the form and submit refuse", async () => {
    const own = await liveGrant("UADMIN2");
    const others = await liveGrant();
    const grants = await command("UADMIN2", "grants");
    const extendFor = (id: string) => grants.blocks.flatMap((b: any) => b.elements ?? []).find((e: any) => e.action_id === "netbird_grant_extend" && e.value === id);
    assert.equal(extendFor(own.id), undefined, "no Extend on your own grant");
    assert.ok(extendFor(others.id), "Extend still shows on other people's grants");

    await h.handleGrantExtendAction({ client: slack.client, body: body("UADMIN2", { view: grants, actions: [{ value: own.id }] }) });
    assert.match(slack.last("push")!.view.blocks[0].text.text, /can't extend your own access directly\. Use Request extension/, "shown in a dialog on top of the grants list");
    const before = await minutesLeft(own.id);
    await h.handleGrantExtendSubmission({ client: slack.client, body: body("UADMIN2"), view: submit({ private_metadata: JSON.stringify({ channelId: "C1", grantId: own.id }) }, { duration: { duration: selected("60") } }) });
    assert.ok(Math.abs((await minutesLeft(own.id)) - before) < 0.5, "nothing was added");
  });

  it("an Extend from a stale list still closes a pending request cleanly", async () => {
    const grant = await liveGrant();
    const { dm } = await askForExtension(grant.id);
    await h.handleGrantExtendSubmission({ client: slack.client, body: body("UADMIN1"), view: submit({ private_metadata: JSON.stringify({ channelId: "C1", grantId: grant.id }) }, { duration: { duration: selected("60") } }) });
    assert.equal((await db.accessExtension.findMany({ where: { grantId: grant.id } }))[0].status, "cancelled");
    assert.match(slack.log.find((c) => c.t === "upd" && c.ts === dm.ts)!.text, /^↪️ \*Extension no longer needed\*/);
  });
});

describe("when access ends", () => {
  it("a pending extension lapses when the grant expires, and both sides are told", async () => {
    const grant = await liveGrant();
    const { dm } = await askForExtension(grant.id);
    await db.accessGrant.update({ where: { id: grant.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expireAccessGrantsOnce(slack.client);
    assert.equal((await db.accessExtension.findMany({ where: { grantId: grant.id } }))[0].status, "expired");
    assert.match(slack.log.find((c) => c.t === "upd" && c.ts === dm.ts)!.text, /^⌛/);
    assert.ok(slack.dmTo("UUSER1", "ended before your extension"));
  });

  it("revoking closes a pending extension", async () => {
    const grant = await liveGrant();
    const { dm } = await askForExtension(grant.id);
    await h.handleAccessRevokeGrantModalSubmission({ client: slack.client, body: body("UADMIN1"), view: submit({ private_metadata: JSON.stringify({ channelId: "C1", grantId: grant.id }) }, {}) });
    assert.equal((await db.accessExtension.findMany({ where: { grantId: grant.id } }))[0].status, "cancelled");
    assert.match(slack.log.find((c) => c.t === "upd" && c.ts === dm.ts)!.text, /revoked/);
  });
});

describe("expiry reminders", () => {
  it("DMs the requester once, shortly before expiry, with a Request extension button", async () => {
    const grant = await liveGrant();
    await remindExpiringGrantsOnce(slack.client);
    assert.equal(slack.dmTo("UUSER1", "expires soon"), undefined, "an hour away: no reminder yet");

    await db.accessGrant.update({ where: { id: grant.id }, data: { expiresAt: new Date(Date.now() + 5 * 60_000) } });
    await remindExpiringGrantsOnce(slack.client);
    const reminder = slack.expectDm("UUSER1", "expires soon");
    assert.equal(reminder.blocks[1].elements[0].action_id, "netbird_extension_request");
    assert.equal(reminder.blocks[1].elements[0].value, grant.id);

    const count = slack.count("dm");
    await remindExpiringGrantsOnce(slack.client);
    assert.equal(slack.count("dm"), count, "only once");

    // The reminder's button opens the extension form straight from the DM.
    await askForExtension(grant.id, "15");
  });

  it("direct grants (no requester) get no reminder", async () => {
    const before = slack.count("dm");
    await access.directGrantAccess({ actorSlackUserId: "UADMIN1", durationText: "5m", reason: "x", peerId: "p2", targetKind: "group", targetId: "g1", targetLabel: "databases", protocol: "tcp", ports: "22" });
    await remindExpiringGrantsOnce(slack.client);
    assert.equal(slack.count("dm"), before);
  });
});
