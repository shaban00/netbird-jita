import { auditCount, fakeSlack, freshDatabase, netbird, rawQuery, selected, typed } from "./helpers/setup.js";
import { describe, it, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setGlobalRole, setOwner } from "../src/config/roles.js";
import { routeNetBirdCommand } from "../src/commands/router.js";
import { changeUserRole } from "../src/commands/roles.js";
import { db } from "../src/db/index.js";
import * as access from "../src/commands/access.js";
import { getProfile, saveProfile } from "../src/commands/profiles.js";
import { autoApproveUsersOf } from "../src/commands/auto-approval.js";
import { autoApprovalForRequest } from "../src/commands/auto-approval.js";
import * as h from "../src/workflows/modal-submissions.js";

const EMAILS = { UUSER1: "user1@example.com", UUSER2: "other@example.com", UADMIN1: "admin1@example.com", UADMIN2: "admin2@example.com" };
let slack = fakeSlack(EMAILS);
let profileId = "";

const body = (user: string, extra: Record<string, unknown> = {}) => ({ user: { id: user }, team: { id: "T1" }, trigger_id: "trigger", ...extra });
const submit = (view: any, values: Record<string, unknown>) => ({ ...view, state: { values } });
const ids = (view: any) => view.blocks.map((b: any) => b.block_id).filter(Boolean);
const PROFILE = { name: "ssh", targetKind: "group" as const, targetId: "g1", targetLabel: "databases", policyProtocol: "tcp", policyPorts: "22", bidirectional: false, maxDurationText: "120m" };

async function command(user: string, text: string) {
  const before = slack.count("open");
  await routeNetBirdCommand({
    command: { text, user_id: user, team_id: "T1", team_name: "acme", channel_id: "C1", trigger_id: "trigger" },
    client: slack.client,
    respond: async () => undefined
  } as any);
  return slack.count("open") > before ? slack.last("open")!.view : undefined;
}

async function requestForm(user: string) {
  const view = await command(user, "request");
  await h.handleRequestFormChangeAction({ client: slack.client, body: body(user, { view: { ...view, id: "V-req" }, actions: [{ action_id: "profile", selected_option: { value: profileId } }] }) });
  return slack.last("update")!.view;
}

const requestValues = (extra: Record<string, unknown> = {}) => ({
  profile: { profile: selected(profileId) },
  device: { netbird_my_peer_select: selected("peer:p1", "laptop-1") },
  reason: { reason: typed("deploy") },
  duration: { duration: selected("60") },
  ...extra
});

async function setAuto(users: string[], dailyLimit: number | null = null) {
  await saveProfile("UADMIN1", { ...PROFILE, id: profileId, autoApprove: { users, dailyLimit } });
}

async function endAllGrants() {
  for (const g of await db.accessGrant.findMany({ where: { status: "active" } })) await db.accessGrant.update({ where: { id: g.id }, data: { status: "revoked" } });
}

const ownDevice = (user: string) => (peerId: string) => h.requesterDeviceName(slack.client, user, peerId);

before(async () => {
  await freshDatabase();
  netbird.peers.push({ id: "p3", name: "laptop-2", user_id: "nbu-user1" });
  await setOwner("UADMIN1");
  await setGlobalRole("UADMIN2", "admin");
  await setGlobalRole("UUSER1", "user");
  await setGlobalRole("UUSER2", "user");
  await saveProfile("UADMIN1", PROFILE);
  profileId = (await db.accessProfile.findUnique({ where: { name: "ssh" } })).id;
});

beforeEach(async () => {
  slack = fakeSlack(EMAILS);
  netbird.policies.length = 0;
  netbird.failPosts = false;
  await endAllGrants();
  await db.accessRequest.updateMany({ where: { approvedVia: "auto" }, data: { approvedVia: "auto-old" } });
  await db.accessExtension.updateMany({ where: { approvedVia: "auto" }, data: { approvedVia: "auto-old" } });
  await setAuto([]);
});

describe("who can set auto-approval", () => {
  it("only the owner, never for themselves, and only for registered people", async () => {
    await assert.rejects(saveProfile("UADMIN2", { ...PROFILE, id: profileId, autoApprove: { users: ["UUSER1"] } }), /Only the owner can change who is auto-approved/);
    await assert.rejects(setAuto(["UADMIN1"]), /can't auto-approve yourself/);
    await assert.rejects(setAuto(["UNOBODY1"]), /isn't registered/);
    await setAuto(["UUSER1", "UADMIN2"], 3);
    const profile = (await getProfile(profileId))!;
    assert.deepEqual(autoApproveUsersOf(profile), ["UUSER1", "UADMIN2"]);
    assert.equal(profile.autoApproveDailyLimit, 3);

    // An admin renaming or describing the profile keeps the list.
    await saveProfile("UADMIN2", { ...PROFILE, id: profileId, description: "for deploys" });
    assert.deepEqual(autoApproveUsersOf((await getProfile(profileId))!), ["UUSER1", "UADMIN2"]);

    // But an admin changing what it grants turns auto-approval off, so nobody on the list can widen it for themselves.
    const text = await saveProfile("UADMIN2", { ...PROFILE, id: profileId, description: "for deploys", targetId: "g-prod", targetLabel: "production", policyProtocol: "all" });
    assert.match(text, /Auto-approval was turned off because the access changed/);
    assert.deepEqual(autoApproveUsersOf((await getProfile(profileId))!), []);
    assert.equal((await getProfile(profileId))!.autoApproveDailyLimit, null);

    // The owner can change the access and keep the list.
    await setAuto(["UUSER1", "UADMIN2"], 3);
    await saveProfile("UADMIN1", { ...PROFILE, id: profileId, policyPorts: "2222" });
    assert.deepEqual(autoApproveUsersOf((await getProfile(profileId))!), ["UUSER1", "UADMIN2"]);
    await saveProfile("UADMIN1", PROFILE.name ? { ...PROFILE, id: profileId } : PROFILE);
  });

  it("the owner's editor has the fields; an admin's doesn't show auto-approval", async () => {
    await setAuto(["UUSER1"], 2);
    const profiles = await command("UADMIN1", "profiles");
    assert.doesNotMatch(JSON.stringify(profiles.blocks), /Auto-approved/, "the list stays short; the editor shows it");

    await h.handleProfileEditAction({ client: slack.client, body: body("UADMIN1", { view: profiles, actions: [{ value: profileId }] }) });
    const owner = slack.last("push")!.view;
    assert.deepEqual(owner.blocks.find((b: any) => b.block_id === "auto_approve_users").element.initial_users, ["UUSER1"]);
    assert.equal(owner.blocks.find((b: any) => b.block_id === "auto_approve_limit").element.initial_option.value, "2");
    const values = (users: string[]) => ({ auto_approve_users: { auto_approve_users: { selected_users: users } }, auto_approve_limit: { auto_approve_limit: selected("2") } });
    assert.match((await h.profileEditModalErrors(submit(owner, values(["UADMIN1"])), body("UADMIN1"))).auto_approve_users, /yourself/);
    assert.match((await h.profileEditModalErrors(submit(owner, values(["UNOBODY1"])), body("UADMIN1"))).auto_approve_users, /isn't registered/);

    await h.handleProfileEditAction({ client: slack.client, body: body("UADMIN2", { view: profiles, actions: [{ value: profileId }] }) });
    const admin = slack.last("push")!.view;
    assert.ok(!ids(admin).includes("auto_approve_users"));
    assert.doesNotMatch(JSON.stringify(admin.blocks), /Auto-approve/, "admins don't see auto-approval at all");
  });

  it("when an admin's edit turns auto-approval off, the audit says so and the owner gets a DM", async () => {
    await setAuto(["UUSER1"], 2);
    const values = {
      name: { name: typed("ssh") },
      destination: { netbird_destination_select: selected("group:g-prod", "production") },
      protocol: { protocol: selected("tcp") }, ports: { ports: typed("22") }, duration: { duration: selected("120") }
    };
    await h.handleProfileSaveSubmission({ client: slack.client, body: body("UADMIN2"), view: submit({ private_metadata: JSON.stringify({ channelId: "C1", profileId }) }, values) });
    assert.match(slack.last("eph")!.text, /Auto-approval was turned off/);
    const dm = slack.expectDm("UADMIN1", "Auto-approval turned off for ssh");
    assert.equal(dm.text, "⚠️ *Auto-approval turned off for ssh*\n<@UADMIN2> changed what the profile grants, so <@UUSER1> is no longer auto-approved for it.\nTo turn it back on, open `/netbird profiles` → Edit.");
    const { auditDetailsLine } = await import("../src/workflows/audit.js");
    const [row] = await rawQuery("SELECT command_args FROM command_audit_logs WHERE command = 'profile.updated' ORDER BY created_at DESC LIMIT 1");
    const args = typeof row.command_args === "string" ? JSON.parse(row.command_args) : row.command_args;
    assert.match(auditDetailsLine(args)!, /auto-approval turned off for: <@UUSER1>/);
    await saveProfile("UADMIN1", { ...PROFILE, id: profileId });
  });

  it("removing someone from the bot takes them off every list", async () => {
    await setGlobalRole("UTEMP1", "user");
    await setAuto(["UUSER1", "UTEMP1"]);
    await changeUserRole("UADMIN1", "UTEMP1", "remove");
    assert.deepEqual(autoApproveUsersOf((await getProfile(profileId))!), ["UUSER1"]);
  });
});

describe("auto-approved requests", () => {
  it("the form drops the Approver for listed people only", async () => {
    await setAuto(["UUSER1"]);
    const listed = await requestForm("UUSER1");
    assert.ok(!ids(listed).includes("approver"));
    assert.doesNotMatch(JSON.stringify(listed.blocks), /Approved automatically/, "no note: the missing Approver says it");
    assert.ok(ids(await requestForm("UUSER2")).includes("approver"), "not listed: choose an approver as usual");
  });

  it("is granted at once by the bot, with no approver DM, and audited", async () => {
    await setAuto(["UUSER1"]);
    const form = await requestForm("UUSER1");
    assert.deepEqual(await h.accessRequestModalErrors(submit(form, requestValues()), body("UUSER1")), {});
    await h.handleAccessRequestModalSubmission({ client: slack.client, body: body("UUSER1"), view: submit(form, requestValues()) });

    const reply = slack.last("eph")!.text;
    assert.match(reply, /^✅ \*Access granted\*\n\*Approved by:\* NetBird JITA \(automatic\)\n\*Access:\* ssh — TCP 22 to databases\n\*Device:\* laptop-1\n\*Expires:\*/);
    assert.equal(netbird.policies.length, 1, "the NetBird policy was created");
    assert.equal(slack.dmTo("UADMIN1"), undefined, "nobody is asked to approve");
    const [req] = await db.accessRequest.findMany({ where: { requesterSlackUserId: "UUSER1", approvedVia: "auto" } });
    assert.equal(req.status, "approved");
    assert.equal(req.approverSlackUserId, "system");
    assert.ok(await auditCount("access.approved") >= 1);

    // The requester's and the admins' lists name the bot as approver.
    const mine = await command("UUSER1", "requests");
    assert.match(JSON.stringify(mine.blocks), /Approved by:\* NetBird JITA \(automatic\)/);
    const grants = await command("UADMIN2", "grants");
    assert.match(JSON.stringify(grants.blocks), /Approved by:\* NetBird JITA \(automatic\)/);
  });

  it("the same profile on the same device is refused for everyone (under Your device); another device is a new request", async () => {
    await setAuto(["UUSER1"]);
    await access.accessRequest({ requesterSlackUserId: "UUSER1", durationText: "60m", reason: "first", profileId, requestedPeerId: "p1", requestedPeerLabel: "laptop-1" , deviceName: ownDevice("UUSER1") });

    const again = await requestForm("UUSER1");
    assert.ok(!ids(again).includes("approver"), "still auto-approved: the device decides, not the profile");
    assert.doesNotMatch(JSON.stringify(again.blocks), /already have/, "no warning until a device is chosen");

    // Picking the device warns at once, in one line right under it.
    const pickDevice = async (form: any, value: string, label: string) => {
      await h.handleRequestFormChangeAction({ client: slack.client, body: body("UUSER1", { view: { ...form, id: "V-req", state: { values: { profile: { profile: selected(profileId) } } } }, actions: [{ action_id: "netbird_my_peer_select", selected_option: { value, text: { text: label } } }] }) });
      return slack.last("update")!.view;
    };
    const warned = await pickDevice(again, "peer:p1", "laptop-1");
    const at = ids(warned).indexOf("device");
    assert.equal(ids(warned)[at + 1], "device_warning");
    assert.equal(warned.blocks.find((b: any) => b.block_id === "device_warning").elements[0].text, "⚠️ You already have this access on this device. Use Request extension.");
    assert.equal(warned.blocks.find((b: any) => b.block_id === "device").element.initial_option.value, "peer:p1", "the picked device stays selected");
    assert.equal(warned.blocks.find((b: any) => b.block_id === "device").dispatch_action, true);
    assert.ok(!ids(await pickDevice(warned, "peer:p3", "laptop-2")).includes("device_warning"), "another device: no warning");
    assert.deepEqual(await h.accessRequestModalErrors(submit(again, requestValues({ device: { netbird_my_peer_select: selected("peer:p3", "laptop-2") } })), body("UUSER1")), {}, "another device submits normally");
    // Submitting anyway: a short red error that says what to do (the ⚠️ line already says why).
    assert.deepEqual(await h.accessRequestModalErrors(submit(again, requestValues()), body("UUSER1")), { device: "Pick another device." });
    await assert.rejects(access.accessRequest({ requesterSlackUserId: "UUSER1", durationText: "60m", reason: "again", profileId, requestedPeerId: "p1" , deviceName: ownDevice("UUSER1") }), /already have this access on this device/);
    // Approvers can't be asked for a duplicate either.
    await assert.rejects(access.accessRequest({ requesterSlackUserId: "UUSER1", durationText: "60m", reason: "again", profileId, requestedPeerId: "p1", approverSlackUserId: "UADMIN2" , deviceName: ownDevice("UUSER1") }), /already have this access/);

    const other = await access.accessRequest({ requesterSlackUserId: "UUSER1", durationText: "60m", reason: "second laptop", profileId, requestedPeerId: "p3", requestedPeerLabel: "laptop-2" , deviceName: ownDevice("UUSER1") });
    assert.ok(other.decision, "another device: auto-approved as a new request");
  });

  it("a form opened while auto-approved is refused cleanly if the daily limit was reached by submit time", async () => {
    await setAuto(["UUSER1"], 1);
    const form = await requestForm("UUSER1");
    assert.ok(!ids(form).includes("approver"));
    await access.accessRequest({ requesterSlackUserId: "UUSER1", durationText: "60m", reason: "meanwhile", profileId, requestedPeerId: "p3" , deviceName: ownDevice("UUSER1") });
    const errors = await h.accessRequestModalErrors(submit(form, requestValues()), body("UUSER1"));
    assert.equal(errors.profile, "You've used today's 1 auto-approval for ssh. Pick the profile again to choose an approver.");
    const redrawn = await requestForm("UUSER1");
    assert.ok(ids(redrawn).includes("approver"));
    assert.doesNotMatch(JSON.stringify(redrawn.blocks), /auto-approval/, "no note: the Approver field coming back is enough");
  });

  it("a forged device (someone else's) is refused, and the label comes from NetBird, not the form", async () => {
    await setAuto(["UUSER1"]);
    const form = await requestForm("UUSER1");
    const forged = requestValues({ device: { netbird_my_peer_select: selected("peer:p2", "my-laptop") } });
    await h.handleAccessRequestModalSubmission({ client: slack.client, body: body("UUSER1"), view: submit(form, forged) });
    assert.match(slack.last("eph")!.text, /not registered to <@UUSER1>/);
    assert.equal(netbird.policies.length, 0, "no policy for someone else's device");
    await assert.rejects(access.accessRequest({ requesterSlackUserId: "UUSER1", durationText: "60m", reason: "x", profileId, requestedPeerId: "p1" }), /could not be checked/, "auto-approval without a device check fails closed");

    const spoofed = requestValues({ device: { netbird_my_peer_select: selected("peer:p1", "<!channel> totally-legit") } });
    await h.handleAccessRequestModalSubmission({ client: slack.client, body: body("UUSER1"), view: submit(form, spoofed) });
    assert.match(slack.last("eph")!.text, /\*Device:\* laptop-1\n/);
    assert.equal(netbird.policies[0].description.includes("laptop-1"), true);
  });

  it("'Something else' and profiles you're not listed on always need an approver", async () => {
    await setAuto(["UUSER1"]);
    assert.deepEqual(await autoApprovalForRequest(null, "UUSER1"), { auto: false });
    await assert.rejects(access.accessRequest({ requesterSlackUserId: "UUSER2", durationText: "60m", reason: "x", profileId, requestedPeerId: "p2" , deviceName: ownDevice("UUSER2") }), /Select an approver/);
  });

  it("if NetBird fails, the request doesn't sit pending with nobody to approve it", async () => {
    await setAuto(["UUSER1"]);
    netbird.failPosts = true;
    await assert.rejects(access.accessRequest({ requesterSlackUserId: "UUSER1", durationText: "60m", reason: "boom", profileId, requestedPeerId: "p1" , deviceName: ownDevice("UUSER1") }));
    const [req] = await db.accessRequest.findMany({ where: { reason: "boom" } });
    assert.equal(req.status, "failed");
  });
});

describe("auto-approved extensions and the daily limit", () => {
  it("extensions are auto-approved too, and count toward the daily limit with requests", async () => {
    await setAuto(["UUSER1"], 2);
    const { requestId } = await access.accessRequest({ requesterSlackUserId: "UUSER1", durationText: "60m", reason: "work", profileId, requestedPeerId: "p1", requestedPeerLabel: "laptop-1" , deviceName: ownDevice("UUSER1") });
    const [grant] = await db.accessGrant.findMany({ where: { accessRequestId: requestId } });

    await h.handleExtensionRequestAction({ client: slack.client, body: body("UUSER1", { channel: { id: "D-UUSER1" }, actions: [{ value: grant.id }] }) });
    const form = slack.last("open")!.view;
    assert.ok(!ids(form).includes("approver"));
    assert.equal(form.submit.text, "Extend");
    const values = { duration: { duration: selected("30") }, reason: { reason: typed("more") } };
    assert.deepEqual(await h.extensionRequestModalErrors(submit(form, values), body("UUSER1")), {});
    const before = new Date(grant.expiresAt).getTime();
    await h.handleExtensionRequestSubmission({ client: slack.client, body: body("UUSER1"), view: submit(form, values) });
    const after = new Date((await db.accessGrant.findUnique({ where: { id: grant.id } })).expiresAt).getTime();
    assert.equal(after - before, 30 * 60_000);
    assert.match(slack.last("eph")?.text ?? slack.dmTo("UUSER1")!.text, /^✅ \*Access extended\*\n\*Approved by:\* NetBird JITA \(automatic\)/);
    assert.equal(slack.dmTo("UADMIN1"), undefined);

    await h.handleExtensionRequestAction({ client: slack.client, body: body("UUSER1", { channel: { id: "D-UUSER1" }, actions: [{ value: grant.id }] }) });
    const limited = slack.last("open")!.view;
    assert.ok(ids(limited).includes("approver"));
    assert.doesNotMatch(JSON.stringify(limited.blocks), /auto-approval/);

    await endAllGrants();
    const next = await autoApprovalForRequest((await getProfile(profileId))!, "UUSER1");
    assert.equal(next.auto, false);
  });
});
