import { auditCount, button, buttons, fakeSlack, freshDatabase, netbird, picked, selected, typed } from "./helpers/setup.js";
import { parsePostureChecks } from "../src/netbird/posture.js";
import { db } from "../src/db/index.js";
import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { getUserRole, linkedNetBirdAccounts, ownerUserId, setGlobalRole, setNetBirdLink, setOwner, transferOwnership } from "../src/config/roles.js";
import { activeNetBirdUsers, resetOwnershipCache } from "../src/netbird/ownership.js";
import { netbirdUserOptions } from "../src/netbird/options.js";
import { routeNetBirdCommand } from "../src/commands/router.js";
import { changeUserRole, linkNetBirdAccounts } from "../src/commands/roles.js";
import * as h from "../src/workflows/modal-submissions.js";

const EMAILS = { UUSER1: "user1@example.com", UADMIN1: "admin1@example.com", UADMIN2: "admin2@example.com" };
let slack = fakeSlack(EMAILS);

/** Runs a slash command as `user`; returns the text replies, the error (if any), and the modal it opened. */
async function command(user: string, text: string) {
  const replies: string[] = [];
  let error = "";
  const opensBefore = slack.count("open");
  try {
    await routeNetBirdCommand({
      command: { text, user_id: user, team_id: "T1", team_name: "acme", channel_id: "C1", trigger_id: "trigger" },
      client: slack.client,
      respond: async (r: any) => { replies.push(r.text); }
    } as any);
  } catch (e) {
    error = (e as Error).message;
  }
  return { replies, error, view: slack.count("open") > opensBefore ? slack.last("open")!.view : undefined };
}

const body = (user: string, extra: Record<string, unknown> = {}) => ({ user: { id: user }, team: { id: "T1" }, trigger_id: "trigger", ...extra });
const submit = (view: any, values: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ ...view, ...extra, state: { values } });

before(async () => {
  await freshDatabase();
  await setOwner("UADMIN1");
  await setGlobalRole("UADMIN2", "admin");
  await setGlobalRole("UUSER1", "user");
});

beforeEach(() => {
  slack = fakeSlack(EMAILS);
  netbird.policies.length = 0;
});

describe("help and routing", () => {
  it("shows each role only its own commands", async () => {
    const user = (await command("UUSER1", "help")).replies[0];
    assert.match(user, /netbird request`/);
    assert.doesNotMatch(user, /netbird grants|\/netbird users/);
    const admin = (await command("UADMIN2", "")).replies[0];
    assert.match(admin, /netbird profiles/);
    assert.match(admin, /\/netbird users/);
    assert.match(user, /^You're a \*user\*\./);
    assert.match(admin, /^You're an \*admin\*\./);
    assert.doesNotMatch(admin, /Slack user:/);
    assert.match((await command("UADMIN1", "help")).replies[0], /^You're the \*owner\*\.\n[\s\S]*\/netbird users/);
    const nobody = (await command("UNOBODY", "help")).replies[0];
    assert.equal(nobody, "You're not registered yet. Ask an admin to add you.", "just one line: no command list, no user ID");
    assert.match((await command("UADMIN1", "whoami")).error, /isn't a command/, "whoami was removed");
    assert.doesNotMatch(admin, /whoami/);
  });

  it("enforces roles", async () => {
    assert.equal((await command("UUSER1", "grants")).error, "Only admins can do that. You're a user.");
    assert.match((await command("UNOBODY", "request")).error, /not registered/);
    assert.equal((await command("UUSER1", "bogus thing")).error, "`/netbird bogus thing` isn't a command. Run `/netbird help` to see the ones you can use.");
  });

  it("uses one-word commands; the old 'access ...' form is gone", async () => {
    assert.equal((await command("UADMIN1", "profiles")).view.title.text, "Access profiles");
    assert.match((await command("UADMIN1", "access profiles")).error, /isn't a command/);
  });
});

describe("/netbird users", () => {
  const rowFor = (view: any, user: string) => view.blocks.find((b: any) => b.text?.text?.includes(`<@${user}>`));

  it("lists users with their current role; your own row is read-only", async () => {
    const { view } = await command("UADMIN1", "users");
    assert.equal(rowFor(view, "UUSER1").accessory.initial_option.value, "UUSER1:user");
    assert.equal(rowFor(view, "UUSER1").accessory.confirm, undefined, "confirmation is a small form instead, so it can close everything");
    assert.equal(rowFor(view, "UADMIN1").accessory, undefined);
    assert.match(rowFor(view, "UADMIN1").text.text, /\*owner\* \(you\)/);
    assert.deepEqual(rowFor(view, "UADMIN2").accessory.options.map((o: any) => o.value), ["UADMIN2:user", "UADMIN2:admin", "UADMIN2:owner", "UADMIN2:netbird", "UADMIN2:remove"], "the owner manages admins and can make one the owner");
    assert.ok(!rowFor(view, "UUSER1").accessory.options.some((o: any) => o.value === "UUSER1:owner"), "only admins can become the owner");
    const rows = view.blocks.filter((b: any) => /<@U/.test(b.text?.text ?? "")).map((b: any) => b.text.text.match(/<@(U\w+)>/)[1]);
    assert.equal(rows[0], "UADMIN1", "the owner is listed first");
  });

  describe("owner and admins", () => {
    it("an admin sees admins and the owner read-only, and can't make anyone an admin", async () => {
      const { view } = await command("UADMIN2", "users");
      assert.equal(rowFor(view, "UADMIN1").accessory, undefined);
      assert.match(rowFor(view, "UADMIN1").text.text, /\*owner\*/);
      const userOptions = rowFor(view, "UUSER1").accessory.options.map((o: any) => o.value);
      assert.deepEqual(userOptions, ["UUSER1:user", "UUSER1:netbird", "UUSER1:remove"]);
      await h.handleUserAddAction({ client: slack.client, body: body("UADMIN2", { view, actions: [{ value: "add" }] }) });
      const roleField = slack.last("push")!.view.blocks.find((b: any) => b.block_id === "role");
      assert.deepEqual(roleField.element.options.map((o: any) => o.value), ["user"]);

      await assert.rejects(changeUserRole("UADMIN2", "UUSER1", "admin"), /Only the owner can add, change, or remove admins/);
      await assert.rejects(changeUserRole("UADMIN2", "UNEWADMIN", "admin"), /Only the owner/);
      await setGlobalRole("UADMIN3", "admin");
      await assert.rejects(changeUserRole("UADMIN2", "UADMIN3", "user"), /Only the owner/);
      await assert.rejects(changeUserRole("UADMIN2", "UADMIN3", "remove"), /Only the owner/);
      await assert.rejects(linkNetBirdAccounts("UADMIN2", "UADMIN3", ["nbu-other"]), /Only the owner can link an admin/);
      await assert.rejects(changeUserRole("UADMIN2", "UADMIN1", "user"), /That's the owner/);
      await assert.rejects(changeUserRole("UADMIN2", "UADMIN1", "remove"), /That's the owner/);
      // Admins still manage users.
      assert.match(await changeUserRole("UADMIN2", "UNEWUSER", "user"), /is now \*user\*/);
      assert.match(await changeUserRole("UADMIN2", "UNEWUSER", "remove"), /Removed/);
      await changeUserRole("UADMIN1", "UADMIN3", "remove");
    });

    it("nobody can be given the owner role; the owner can't change their own role", async () => {
      await assert.rejects(changeUserRole("UADMIN1", "UUSER1", "owner"), /only one owner/);
      await assert.rejects(changeUserRole("UADMIN1", "UADMIN1", "admin"), /own role/);
      await assert.rejects(setGlobalRole("UADMIN1", "user"), /owner set/, "the CLI can't leave the bot without an owner either");
    });

    it("the owner transfers ownership to an admin and becomes an admin; both are told", async () => {
      const { view } = await command("UADMIN1", "users");
      const pick = async (value: string) => {
        await h.handleUserRoleChangeAction({ client: slack.client, body: body("UADMIN1", { view: { ...view, id: "V-users" }, actions: [{ selected_option: { value } }] }) });
        return slack.last("push")!.view;
      };
      const form = await pick("UADMIN2:owner");
      assert.equal(form.title.text, "Transfer ownership");
      assert.equal(form.submit.text, "Transfer");
      assert.equal(form.blocks[0].text.text, "Make <@UADMIN2> the *owner*? You'll become an admin.");
      assert.equal(form.notify_on_close, true, "Cancel resets the dropdown");

      // A crafted pick for a user is refused: only admins can become the owner.
      await h.handleUserRoleSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(await pick("UUSER1:owner"), {}) });
      assert.equal(ownerUserId(), "UADMIN1");
      assert.match(slack.last("eph")!.text, /must be an admin first/);

      await h.handleUserRoleSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(form, {}) });
      assert.equal(getUserRole("UADMIN2"), "owner");
      assert.equal(getUserRole("UADMIN1"), "admin");
      assert.match(slack.last("eph")!.text, /<@UADMIN2> is now the \*owner\*\. You're an \*admin\*\./);
      slack.expectDm("UADMIN2", "You're now the owner");
      assert.equal(await auditCount("owner.transferred"), 2, "the refused try is logged too, as failed");

      // The old owner is now an ordinary admin.
      await assert.rejects(transferOwnership("UADMIN1", "UADMIN2"), /Only the owner can do that\. You're an admin\./);
      await transferOwnership("UADMIN2", "UADMIN1");
      assert.equal(ownerUserId(), "UADMIN1");
    });
  });

  it("a dropdown change asks in a small form naming the new role; Change applies it, Cancel resets the list", async () => {
    const { view } = await command("UADMIN1", "users");
    const pick = async (value: string) => {
      await h.handleUserRoleChangeAction({ client: slack.client, body: body("UADMIN1", { view: { ...view, id: "V-users" }, actions: [{ selected_option: { value } }] }) });
      return slack.last("push")!.view;
    };
    const confirm = await pick("UUSER1:admin");
    assert.equal(confirm.blocks[0].text.text, "Make <@UUSER1> an *admin*?");
    assert.equal(confirm.notify_on_close, true);
    assert.equal(getUserRole("UUSER1"), "user", "nothing changes until Change is clicked");

    await h.handleUserRoleModalClosed({ client: slack.client, body: body("UADMIN1", { view: { ...confirm, previous_view_id: "V-users" } }) });
    assert.equal(slack.last("update")!.view_id, "V-users", "Cancel redraws the list so the dropdown shows the real role");

    await h.handleUserRoleSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(confirm, {}) });
    assert.equal(getUserRole("UUSER1"), "admin", String(slack.last("eph")?.text));
    assert.match(slack.last("eph")!.text, /is now \*?admin/);
    await h.handleUserRoleSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(await pick("UUSER1:user"), {}) });
    assert.equal(getUserRole("UUSER1"), "user");
    assert.ok(await auditCount("role.set") >= 2);
    assert.match((await pick("UUSER1:remove")).blocks[0].text.text, /Remove <@UUSER1>'s access/);
  });

  it("adds users from a pushed modal", async () => {
    const { view } = await command("UADMIN1", "users");
    await h.handleUserAddAction({ client: slack.client, body: body("UADMIN1", { view, actions: [{ value: "add" }] }) });
    const addView = slack.last("push")!.view;
    const values = { target: { target: { selected_user: "UNEW1" } }, role: { role: selected("user") } };
    assert.deepEqual(await h.addUserModalErrors({ state: { values } }), {});
    await h.handleUserAddSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(addView, values, { previous_view_id: "V-users" }) });
    assert.equal(getUserRole("UNEW1"), "user");
    await h.handleUserRoleChangeAction({ client: slack.client, body: body("UADMIN1", { view: { ...view, id: "V-users" }, actions: [{ selected_option: { value: "UNEW1:remove" } }] }) });
    await h.handleUserRoleSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(slack.last("push")!.view, {}) });
    assert.equal(getUserRole("UNEW1"), "none");
  });

  it("making someone an admin asks for their NetBird account when no NetBird user has their Slack email", async () => {
    slack = fakeSlack({ ...EMAILS, UNEW3: "no-netbird-user@example.com", UNEW4: "no-netbird-user2@example.com" });
    const { view } = await command("UADMIN1", "users");
    const account = (value: string) => ({ netbird_users: { netbird_user_account_select: { selected_option: { value, text: { type: "plain_text", text: value } } } } });

    // Add user: an admin without a NetBird match needs an answer; a user doesn't.
    const add = (role: string, extra = {}) => ({ state: { values: { target: { target: { selected_user: "UNEW3" } }, role: { role: selected(role) }, ...extra } } });
    assert.deepEqual(await h.addUserModalErrors(add("user"), {}, slack.client), {});
    assert.match((await h.addUserModalErrors(add("admin"), {}, slack.client)).netbird_users, /No NetBird user has this person's Slack email/);
    assert.deepEqual(await h.addUserModalErrors(add("admin", account("match:none")), {}, slack.client), {});
    assert.deepEqual(await h.addUserModalErrors({ state: { values: { target: { target: { selected_user: "UADMIN2" } }, role: { role: selected("admin") } } } }, {}, slack.client), {}, "an email match needs nothing");

    // Change role: the form asks right there, and won't take "Match by Slack email".
    await setGlobalRole("UNEW4", "user");
    try {
      await h.handleUserRoleChangeAction({ client: slack.client, body: body("UADMIN1", { view: { ...view, id: "V-users" }, actions: [{ selected_option: { value: "UNEW4:admin" } }] }) });
      const form = slack.last("push")!.view;
      assert.equal(form.blocks[1].text.text, "No NetBird user has their Slack email. Which NetBird account do they use?");
      assert.equal(form.blocks[2].block_id, "netbird_users");
      assert.equal(form.blocks[2].element.initial_option, undefined, "nothing is preselected");
      assert.ok(h.userRoleModalErrors(submit(form, account("match:email"))).netbird_users);
      assert.deepEqual(h.userRoleModalErrors(submit(form, account("match:none"))), {});
      await h.handleUserRoleSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(form, account("match:none")) });
      assert.equal(getUserRole("UNEW4"), "admin", String(slack.last("eph")?.text));
      assert.match(slack.last("eph")!.text, /is now \*admin\*/);

      await h.handleUserRoleChangeAction({ client: slack.client, body: body("UADMIN1", { view: { ...view, id: "V-users" }, actions: [{ selected_option: { value: "UUSER1:admin" } }] }) });
      assert.equal(slack.last("push")!.view.blocks.length, 1);
    } finally {
      await changeUserRole("UADMIN1", "UNEW4", "remove");
    }
  });

  it("refuses changing your own role", async () => {
    await assert.rejects(changeUserRole("UADMIN1", "UADMIN1", "user"), /own role/);
  });

  describe("NetBird account link (NetBird email differs from Slack email)", () => {
    const work = { id: "nbu-work", name: "Jane Work", email: "jane@corp.example" };
    // One dropdown: "Match by Slack email", "No NetBird account", or a NetBird user.
    const picks = (...ids: string[]) => (ids.length ? { netbird_users: { netbird_user_account_select: { selected_option: { value: ids[0], text: { type: "plain_text", text: ids[0] } } } } } : {});
    before(() => {
      netbird.users.push(work, { id: "nbu-gone", name: "Old Account", email: "old@corp.example", status: "blocked" });
      netbird.peers.push({ id: "p9", name: "work-laptop", user_id: "nbu-work" });
      resetOwnershipCache();
    });
    after(async () => {
      netbird.users = netbird.users.filter((u) => !["nbu-work", "nbu-gone"].includes(String(u.id)));
      netbird.peers = netbird.peers.filter((p) => p.id !== "p9");
      resetOwnershipCache();
      await setNetBirdLink("UUSER1", []);
    });

    it("without a link, devices come from the Slack email; with one, from the linked account only", async () => {
      assert.deepEqual((await h.slackUserPeers(slack.client, "UUSER1")).map((p) => p.id), ["p1"]);
      const { view } = await command("UADMIN1", "users");
      await h.handleUserRoleChangeAction({ client: slack.client, body: body("UADMIN1", { view: { ...view, id: "V-users" }, actions: [{ selected_option: { value: "UUSER1:netbird" } }] }) });
      const form = slack.last("push")!.view;
      assert.equal(form.notify_on_close, true, "Cancel resets the list's dropdown");
      const field = form.blocks.find((b: any) => b.block_id === "netbird_users");
      assert.equal(field.element.type, "static_select", "one dropdown, built in, so it shows without a 'No results' wait");
      assert.deepEqual(field.element.options.slice(0, 2).map((o: any) => o.text.text), ["Match by Slack email", "No NetBird account"]);
      assert.equal(field.element.initial_option.value, "match:email", "the current setting is shown");
      assert.ok(field.element.options.some((o: any) => o.value === "nbu-work" && o.text.text === "Jane Work (jane@corp.example)"));
      assert.ok(!form.blocks.some((b: any) => b.block_id === "no_netbird_account"), "no separate checkbox");

      await h.handleUserNetBirdSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(form, picks("nbu-work")) });
      assert.match(slack.last("eph")!.text, /NetBird account \*Jane Work\*/);
      assert.deepEqual(linkedNetBirdAccounts("UUSER1"), [{ id: "nbu-work", name: "Jane Work" }], "the name comes from NetBird, not the option text");
      assert.deepEqual((await h.slackUserPeers(slack.client, "UUSER1")).map((p) => p.id), ["p9"]);
      assert.doesNotMatch(rowFor((await command("UADMIN1", "users")).view, "UUSER1").text.text, /NetBird/, "the list stays short; the form shows it");
      assert.equal(await auditCount("user.netbird_linked"), 1);

      // Clearing it goes back to the Slack email.
      await h.handleUserRoleChangeAction({ client: slack.client, body: body("UADMIN1", { view: { ...view, id: "V-users" }, actions: [{ selected_option: { value: "UUSER1:netbird" } }] }) });
      const again = slack.last("push")!.view;
      const current = again.blocks.find((b: any) => b.block_id === "netbird_users").element;
      assert.equal(current.initial_option, current.options.find((o: any) => o.value === "nbu-work"), "the form shows the current link, as the exact same option");
      await h.handleUserNetBirdSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(again, picks("match:email")) });
      assert.match(slack.last("eph")!.text, /matched by their Slack email/);
      assert.deepEqual((await h.slackUserPeers(slack.client, "UUSER1")).map((p) => p.id), ["p1"]);
    });

    it("a linked account that is no longer active shows no devices, and can't be linked again", async () => {
      await setNetBirdLink("UUSER1", [{ id: "nbu-gone", name: "Old Account" }]);
      await assert.rejects(h.slackUserPeers(slack.client, "UUSER1"), /isn't active/);
      await assert.rejects(linkNetBirdAccounts("UADMIN1", "UUSER1", ["nbu-gone"]), /isn't active/);
      await assert.rejects(linkNetBirdAccounts("UADMIN1", "UUSER1", ["nbu-missing"]), /no longer exists/);
      await setNetBirdLink("UUSER1", []);
    });

    it("only admins link accounts, never their own, and only for registered users", async () => {
      await assert.rejects(linkNetBirdAccounts("UUSER1", "UADMIN1", ["nbu-work"]), /Only admins/);
      await assert.rejects(linkNetBirdAccounts("UADMIN1", "UADMIN1", ["nbu-work"]), /your own NetBird account/);
      await assert.rejects(linkNetBirdAccounts("UADMIN1", "UNOBODY1", ["nbu-work"]), /isn't registered/);
    });

    it("Add user can link the account at the same time; a bad pick adds nobody", async () => {
      const { view } = await command("UADMIN1", "users");
      await h.handleUserAddAction({ client: slack.client, body: body("UADMIN1", { view, actions: [{ value: "add" }] }) });
      const addView = slack.last("push")!.view;
      assert.equal(addView.blocks.find((b: any) => b.block_id === "netbird_users").element.initial_option.value, "match:email", "defaults to matching by email");
      const values = (ids: string[]) => ({ target: { target: { selected_user: "UNEW2" } }, role: { role: selected("user") }, ...picks(...ids) });
      await h.handleUserAddSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(addView, values(["nbu-missing"])) });
      assert.equal(getUserRole("UNEW2"), "none");
      await h.handleUserAddSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(addView, values(["nbu-work"])) });
      assert.equal(getUserRole("UNEW2"), "user");
      assert.deepEqual(linkedNetBirdAccounts("UNEW2").map((a) => a.id), ["nbu-work"]);
      assert.match(slack.last("eph")!.text, /is now \*user\*\.\n.*Jane Work/);
      await changeUserRole("UADMIN1", "UNEW2", "remove");
    });

    it("two NetBird accounts that look the same are one entry, and picking it links both", async () => {
      const same = [
        { id: "aaa111", name: "Sam", email: "sam@x.example", role: "owner" },
        { id: "bbb222", name: "Sam", email: "sam@x.example", role: "admin" },
        { id: "ddd444", name: "Ann", email: "ann@x.example", role: "user" }
      ];
      assert.deepEqual(netbirdUserOptions(same).map((o) => [o.text.text, o.value]), [
        ["Ann (ann@x.example)", "ddd444"],
        ["Sam (sam@x.example)", "aaa111,bbb222"]
      ]);
    });

    it("the NetBird account dropdown lists active people as \"Name (email)\"", async () => {
      const options = netbirdUserOptions(await activeNetBirdUsers(), "jane");
      assert.deepEqual(options.map((o) => [o.text.text, o.value]), [["Jane Work (jane@corp.example)", "nbu-work"]]);
      assert.deepEqual(netbirdUserOptions(await activeNetBirdUsers(), "old"), [], "blocked accounts are not offered");
    });
  });
});

// Shared across the profile and request tests below.
let profileId = "";
let profilesView: any;

describe("/netbird profiles", () => {
  const profileValues = (name: string, ports = "5432", minutes = "240") => ({
    name: { name: typed(name) },
    description: { description: typed("Production Postgres") },
    protocol: { protocol: selected("tcp") },
    ports: { ports: typed(ports) },
    bidirectional: { bidirectional: { selected_options: [] } },
    destination: { netbird_destination_select: selected("group:g1", "databases") },
    duration: { duration: selected(minutes) }
  });

  it("creates a profile and refreshes the list", async () => {
    const { view } = await command("UADMIN1", "profiles");
    await h.handleProfileNewAction({ client: slack.client, body: body("UADMIN1", { view, actions: [{ value: "new" }] }) });
    const editor = slack.last("push")!.view;
    assert.equal(editor.title.text, "New profile");
    assert.ok(editor.blocks.some((b: any) => b.block_id === "ports"), "defaults to TCP, so ports are shown");

    await h.handleProfileSaveSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(editor, profileValues("prod-db"), { previous_view_id: "V-profiles" }) });
    profilesView = slack.last("update")!.view;
    assert.equal(slack.last("update")!.view_id, "V-profiles");
    assert.match(JSON.stringify(profilesView), /prod-db/);
    profileId = button(profilesView.blocks, "netbird_profile_edit").value;
    assert.equal(await auditCount("profile.created"), 1);
  });

  it("validates names, ports, and durations inline", async () => {
    assert.ok((await h.profileEditModalErrors({ state: { values: profileValues("") } })).name);
    assert.ok((await h.profileEditModalErrors({ state: { values: profileValues("x", "abc") } })).ports);
    assert.ok((await h.profileEditModalErrors({ state: { values: profileValues("x", "5432", "") } })).duration);
  });

  it("flags a duplicate name (any case) while the form is still open, but not when editing the same profile", async () => {
    const newForm = (name: string, meta: object = { channelId: "C1" }) => ({ private_metadata: JSON.stringify(meta), state: { values: profileValues(name) } });
    assert.match((await h.profileEditModalErrors(newForm(" PROD-DB "))).name, /already exists/);
    assert.equal((await h.profileEditModalErrors(newForm("prod-db", { channelId: "C1", profileId }))).name, undefined);
    assert.equal((await h.profileEditModalErrors(newForm("other"))).name, undefined);
  });

  it("errors other than permissions don't repeat the help text", async () => {
    await h.handleProfileSaveSubmission({ client: slack.client, body: body("UADMIN1"), view: submit({ private_metadata: JSON.stringify({ channelId: "C1" }) }, profileValues("Prod-DB")) });
    assert.doesNotMatch(slack.last("eph")!.text, /Commands you can run/);
  });

  it("rejects duplicate names", async () => {
    await h.handleProfileSaveSubmission({ client: slack.client, body: body("UADMIN1"), view: submit({ private_metadata: JSON.stringify({ channelId: "C1" }) }, profileValues("prod-db")) });
    assert.match(slack.last("eph")!.text, /already exists/);
  });

  it("orders the form who → where → how, with one-way traffic and a one-row duration by default", async () => {
    await h.handleProfileNewAction({ client: slack.client, body: body("UADMIN1", { view: profilesView, actions: [{ value: "new" }] }) });
    const editor = slack.last("push")!.view;
    assert.deepEqual(editor.blocks.map((b: any) => b.block_id), ["name", "description", "destination", "protocol", "ports", "bidirectional", "posture_checks", "duration", "auto_approve_users", "auto_approve_limit"], "the owner also sees who is auto-approved");
    assert.equal(editor.blocks.find((b: any) => b.block_id === "bidirectional").element.initial_options, undefined, "two-way is off by default");
    assert.equal(editor.blocks.find((b: any) => b.block_id === "duration").element.initial_option.text.text, "4 hours");
    assert.equal(editor.blocks.find((b: any) => b.block_id === "ports").hint.text, "Leave empty to allow all ports.");
    const posture = editor.blocks.find((b: any) => b.block_id === "posture_checks");
    assert.equal(posture.optional, true, "posture checks are optional");
    assert.equal(posture.element.initial_options, undefined, "and empty by default");
  });

  it("pre-fills the editor, and SSH hides ports and direction", async () => {
    await h.handleProfileEditAction({ client: slack.client, body: body("UADMIN1", { view: profilesView, actions: [{ value: profileId }] }) });
    const editor = slack.last("push")!.view;
    assert.equal(editor.blocks.find((b: any) => b.block_id === "name").element.initial_value, "prod-db");
    assert.equal(editor.blocks.find((b: any) => b.block_id === "destination").element.initial_option.value, "group:g1");
    await h.handleSelectionChangeAction({ client: slack.client, body: body("UADMIN1", { view: { ...editor, id: "V-edit" }, actions: [{ action_id: "protocol", selected_option: { value: "netbird-ssh" } }] }) });
    const updated = slack.last("update")!.view;
    assert.ok(!updated.blocks.some((b: any) => b.block_id === "ports" || b.block_id === "bidirectional"));
    assert.equal(updated.blocks.find((b: any) => b.block_id === "destination").element.initial_option.value, "group:g1", "the destination is kept");
  });

  it("a cloud role destination hides protocol, ports, and direction (grant and profile forms; review uses the same fields)", async () => {
    const pickCloud = (view: any) => h.handleSelectionChangeAction({ client: slack.client, body: body("UADMIN1", { view: { ...view, id: "V-x" }, actions: [{ action_id: "netbird_destination_select", selected_option: { value: "cloud:role-admin", text: { text: "AWS Administrator (AWS 123456789012)" } } }] }) });
    const ids = (view: any) => view.blocks.map((b: any) => b.block_id);

    const { view: grant } = await command("UADMIN1", "grant");
    assert.equal(grant.blocks.find((b: any) => b.block_id === "destination").dispatch_action, true);
    await pickCloud(grant);
    const redrawn = slack.last("update")!.view;
    assert.deepEqual(ids(redrawn), ["peer", "destination", "posture_checks", "duration", "reason"]);
    assert.equal(redrawn.blocks.find((b: any) => b.block_id === "destination").element.initial_option.value, "cloud:role-admin");

    // Picking a protocol later keeps the cloud destination, so the fields stay hidden.
    await h.handleSelectionChangeAction({ client: slack.client, body: body("UADMIN1", { view: { ...redrawn, id: "V-x", state: { values: { destination: { netbird_destination_select: { selected_option: { value: "cloud:role-admin", text: { text: "AWS Administrator" } } } } } } }, actions: [{ action_id: "protocol", selected_option: { value: "udp" } }] }) });
    assert.deepEqual(ids(slack.last("update")!.view), ["peer", "destination", "posture_checks", "duration", "reason"]);

    await h.handleProfileNewAction({ client: slack.client, body: body("UADMIN1", { view: profilesView, actions: [{ value: "new" }] }) });
    await pickCloud(slack.last("push")!.view);
    assert.deepEqual(ids(slack.last("update")!.view), ["name", "description", "destination", "posture_checks", "duration", "auto_approve_users", "auto_approve_limit"]);

    // No protocol field, so no protocol error; a cloud profile saves as all traffic, one-way, no ports.
    const values = { name: { name: typed("aws-admin") }, destination: { netbird_destination_select: selected("cloud:role-admin", "AWS Administrator (AWS 123456789012)") }, duration: { duration: selected("60") } };
    assert.deepEqual(await h.profileEditModalErrors({ state: { values } }), {});
    assert.deepEqual(h.accessGrantModalErrors({ state: { values: { ...values, peer: { netbird_source_peer_select: selected("peer:p1", "laptop-1") }, reason: { reason: typed("x") } } } }), {});
  });

  it("audits an edit as profile.updated, not a second create", async () => {
    const created = await auditCount("profile.created");
    await h.handleProfileSaveSubmission({ client: slack.client, body: body("UADMIN1"), view: submit({ private_metadata: JSON.stringify({ channelId: "C1", profileId }) }, profileValues("prod-db")) });
    assert.equal(await auditCount("profile.updated"), 1);
    assert.equal(await auditCount("profile.created"), created);
  });
});

describe("requesting and approving", () => {
  const requestValues = (extra: Record<string, unknown> = {}) => ({
    reason: { reason: typed("migration") },
    duration: { duration: selected("120") },
    approver: { netbird_admin_user_select: selected("UADMIN1") },
    ...extra
  });
  const withProfile = () => requestValues({ profile: { profile: selected(profileId) }, device: { netbird_my_peer_select: selected("peer:p1", "laptop-1") } });

  async function requestAs(values: Record<string, unknown>) {
    // The tests ask for the same profile from the same device, which is refused while that access is live.
    for (const g of await db.accessGrant.findMany({ where: { status: "active" } })) await db.accessGrant.update({ where: { id: g.id }, data: { status: "revoked" } });
    const { view } = await command("UUSER1", "request");
    await h.handleAccessRequestModalSubmission({ client: slack.client, body: body("UUSER1"), view: submit(view, values) });
    const dm = slack.expectDm("UADMIN1");
    return { dm, requestId: buttons(dm.blocks).find((b: any) => b.action_id === "netbird_access_review").value as string };
  }

  it("offers profiles plus 'something else', and lists only the requester's own devices", async () => {
    const { view } = await command("UUSER1", "request");
    assert.equal(view.blocks[0].block_id, "profile");
    assert.match(JSON.stringify(view.blocks[0]), /Something else/);
    assert.equal(view.blocks[0].element.placeholder.text, "Choose a profile");
    const approver = view.blocks.find((b: any) => b.block_id === "approver").element;
    assert.equal(approver.type, "static_select", "admins are built into the form, so the list shows at once");
    assert.deepEqual(approver.options.map((o: any) => o.value), ["UADMIN1", "UADMIN2"], "everyone who can approve, but not you");
    const device = view.blocks.find((b: any) => b.block_id === "device").element;
    assert.equal(device.type, "static_select");
    assert.deepEqual(device.options.map((o: any) => o.value), ["peer:p1"], "only your own devices");
    assert.equal(view.blocks.find((b: any) => b.block_id === "device").optional, false);
    assert.ok(!view.blocks.some((b: any) => b.block_id === "profile_about"), "no details until a profile is chosen");
    assert.equal(view.blocks[0].dispatch_action, true);

    await h.handleRequestFormChangeAction({ client: slack.client, body: body("UUSER1", { view: { ...view, id: "V-req" }, actions: [{ action_id: "profile", selected_option: { value: profileId } }] }) });
    const redrawn = slack.last("update")!;
    assert.equal(redrawn.view_id, "V-req");
    assert.equal(redrawn.view.blocks[0].element.initial_option.value, profileId);
    assert.equal(redrawn.view.blocks.find((b: any) => b.block_id === "profile_about").elements[0].text, "Production Postgres _(TCP 5432 to databases, max 4 hours)_");

    await h.handleRequestFormChangeAction({ client: slack.client, body: body("UUSER1", { view: { ...view, id: "V-req" }, actions: [{ action_id: "profile", selected_option: { value: "custom" } }] }) });
    assert.ok(!slack.last("update")!.view.blocks.some((b: any) => b.block_id === "profile_about"), "'Something else' needs no note");
    const devices = await h.slackUserPeers(slack.client, "UUSER1");
    assert.deepEqual(devices.map((p) => p.id), ["p1"], "matched by email, case-insensitively");
    await assert.rejects(h.slackUserPeers(slack.client, "UNOEMAIL"), /users:read.email/);
  });

  it("validates profile requests inline", async () => {
    assert.ok((await h.accessRequestModalErrors({ state: { values: requestValues({ profile: { profile: selected(profileId) } }) } })).device);
    const tooLong = { ...withProfile(), duration: { duration: selected("480") } };
    assert.equal((await h.accessRequestModalErrors({ state: { values: tooLong } })).duration, "prod-db allows at most 4 hours.");
    assert.deepEqual(await h.accessRequestModalErrors({ state: { values: withProfile() } }), {});
    const custom = requestValues({ profile: { profile: selected("custom") } });
    assert.ok((await h.accessRequestModalErrors({ state: { values: custom } })).device, "a device is required for 'something else' too");
  });

  it("an admin whose NetBird account is unknown can't approve; the owner is told once what to set", async () => {
    await setGlobalRole("UADMIN3", "admin");
    slack = fakeSlack({ ...EMAILS, UADMIN3: "no-netbird-user@example.com" });
    try {
      for (const g of await db.accessGrant.findMany({ where: { status: "active" } })) await db.accessGrant.update({ where: { id: g.id }, data: { status: "revoked" } });
      const { view } = await command("UUSER1", "request");
      await h.handleAccessRequestModalSubmission({ client: slack.client, body: body("UUSER1"), view: submit(view, { ...withProfile(), approver: { netbird_admin_user_select: selected("UADMIN3") } }) });
      const requestId = button(slack.expectDm("UADMIN3").blocks, "netbird_access_approve").value;
      const approve = () => h.handleAccessApproveAction({ client: slack.client, body: body("UADMIN3", { channel: { id: "D-UADMIN3" }, actions: [{ value: requestId }] }) });

      await approve();
      assert.equal(netbird.policies.length, 0);
      assert.match(slack.last("eph")!.text, /You can't approve yet: the owner needs to set your NetBird account in \/netbird users\./);
      assert.match(slack.expectDm("UADMIN1", "can't approve yet").text, /<@UADMIN3> can't approve yet\*\nThe bot can't find their NetBird account\. Set it in \/netbird users: their dropdown → \*NetBird account\*\./);
      const dms = slack.log.filter((c) => c.t === "dm" && c.channel === "D-UADMIN1").length;
      await approve();
      assert.equal(slack.log.filter((c) => c.t === "dm" && c.channel === "D-UADMIN1").length, dms, "the owner is told only once");

      // Once the owner says they have no NetBird account, the approval goes through.
      await setNetBirdLink("UADMIN3", "none");
      await approve();
      assert.equal(netbird.policies.length, 1, String(slack.last("eph")?.text));
    } finally {
      await changeUserRole("UADMIN1", "UADMIN3", "remove");
    }
  });

  it("one-click Approve from the DM grants exactly the profile from the requester's device", async () => {
    const { dm, requestId } = await requestAs(withProfile());
    const approve = button(dm.blocks, "netbird_access_approve");
    assert.match(JSON.stringify(dm.blocks), /\*Access:\* prod-db — TCP 5432 to databases\\n/);
    assert.doesNotMatch(JSON.stringify(dm.blocks), /Request ID|max 4/);
    assert.ok(approve?.confirm, "Approve asks for confirmation");

    await h.handleAccessApproveAction({ client: slack.client, body: body("UADMIN1", { channel: { id: "D-UADMIN1" }, actions: [{ value: requestId }] }) });
    assert.equal(netbird.policies.length, 1);
    const rule = netbird.policies[0].rules[0];
    assert.equal(rule.sourceResource.id, "p1");
    assert.deepEqual(rule.destinations, ["g1"]);
    assert.equal(rule.protocol, "tcp");
    assert.deepEqual(rule.port_ranges, [{ start: 5432, end: 5432 }]);
    assert.equal(rule.bidirectional, false);
    assert.match(netbird.policies[0].description, /^Temporary access from laptop-1 to databases\. Expires \d{4}-\d\d-\d\d \d\d:\d\d UTC\.$/);
    const replaced = slack.log.find((c) => c.t === "upd" && c.ts === dm.ts)!;
    assert.match(replaced.text, /^✅ \*Approved\*\n\*Requester:\* <@UUSER1>\n\*Access:\* prod-db — TCP 5432 to databases\n\*Device:\* laptop-1\n\*Expires:\* .*remaining$/);
    assert.ok(!slack.log.some((c) => c.t === "eph" && c.channel === "D-UADMIN1"), "no duplicate 'only visible to you' copy in the DM that was just updated");
    const toRequester = slack.dmTo("UUSER1", "was approved")!;
    assert.match(toRequester.text, /^✅ \*Your access request was approved\*\n\*Approved by:\* <@UADMIN1>\n\*Access:\* prod-db — TCP 5432 to databases\n\*Device:\* laptop-1\n\*Expires:\*/);
    assert.doesNotMatch(replaced.text + toRequester.text, /Grant ID|[0-9a-f]{8}-[0-9a-f]{4}-/);
    assert.equal(slack.count("open"), 1, "only the request modal was opened");

    await h.handleAccessApproveAction({ client: slack.client, body: body("UADMIN1", { channel: { id: "D-UADMIN1" }, actions: [{ value: requestId }] }) });
    assert.equal(netbird.policies.length, 1, "a second click grants nothing");
    assert.match(slack.last("eph")!.text, /Approval failed/);
  });

  it("the requester sees active access with the device and destination", async () => {
    const view = JSON.stringify((await command("UUSER1", "requests")).view);
    assert.match(view, /TCP 5432 to databases/);
    assert.match(view, /laptop-1/);
    assert.match(view, /remaining/);
    assert.match(view, /\*Approved by:\* <@UADMIN1>\\n\*Access:\* prod-db — TCP 5432 to databases\\n\*Device:\* laptop-1\\n\*Expires:\*/, "requester view: Approver first, then Access, Device, Expires");
  });

  it("both sides list a request in the same order: requester view starts with Approver, approver view with Requester", async () => {
    const { dm } = await requestAs(withProfile());
    assert.match(JSON.stringify(dm.blocks), /\*Requester:\* <@UUSER1>\\n\*Access:\* prod-db — TCP 5432 to databases\\n\*Device:\* laptop-1\\n\*Duration:\* 2 hours\\n\*Reason:\* migration/);
    const mine = JSON.stringify((await command("UUSER1", "requests")).view);
    assert.match(mine, /\*Approver:\* <@UADMIN1>\\n\*Access:\* prod-db — TCP 5432 to databases\\n\*Device:\* laptop-1\\n\*Duration:\* 2 hours\\n\*Reason:\* migration/);
  });

  it("'something else' requests have no one-click Approve; Review from the DM refuses someone else's device", async () => {
    const { dm, requestId } = await requestAs(requestValues({ profile: { profile: selected("custom") }, device: { netbird_my_peer_select: selected("peer:p1", "laptop-1") } }));
    assert.equal(button(dm.blocks, "netbird_access_approve"), undefined);

    await h.handleAccessReviewAction({ client: slack.client, body: body("UADMIN1", { channel: { id: "D-UADMIN1" }, actions: [{ value: requestId }] }) });
    const review = slack.last("open")!.view;
    assert.equal(review.callback_id, "netbird_access_review_modal", "opened as a new modal from a DM");
    assert.equal(review.blocks.find((b: any) => b.block_id === "peer").element.initial_option.value, "peer:p1");

    const values = (peer: string) => ({
      protocol: { protocol: selected("tcp") },
      ports: { ports: typed("22") },
      bidirectional: { bidirectional: { selected_options: [] } },
      peer: { netbird_requester_peer_select: selected(peer) },
      destination: { netbird_destination_select: selected("peer:p9", "bastion") }
    });
    await h.handleAccessReviewModalSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(review, values("peer:p2")) });
    assert.equal(netbird.policies.length, 0);
    assert.match(slack.last("eph")!.text, /not registered to/);
    await h.handleAccessReviewModalSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(review, values("peer:p1")) });
    assert.equal(netbird.policies.length, 1);
  });

  it("revoking a requested grant: profile name kept, requester shown to the admin and told by DM", async () => {
    const { requestId } = await requestAs(withProfile());
    await h.handleAccessApproveAction({ client: slack.client, body: body("UADMIN1", { channel: { id: "D-UADMIN1" }, actions: [{ value: requestId }] }) });
    const grants = (await command("UADMIN1", "grants")).view;
    const row = grants.blocks.find((b: any) => b.text?.text?.includes("prod-db — TCP 5432 to databases"));
    assert.ok(row, "the grants list names the profile");
    const revokeButton = grants.blocks[grants.blocks.indexOf(row) + 1].elements[0];
    await h.handleAccessRevokeGrantAction({ client: slack.client, body: body("UADMIN1", { view: grants, actions: [{ value: revokeButton.value }] }) });
    await h.handleAccessRevokeGrantModalSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(slack.last("push")!.view, {}) });
    assert.equal(slack.last("eph")!.text, "✅ *Access revoked*\n*Requester:* <@UUSER1>\n*Access:* prod-db — TCP 5432 to databases\n*Device:* laptop-1");
    assert.equal(slack.dmTo("UUSER1", "was revoked")!.text, "⛔ *Your access was revoked*\n*Revoked by:* <@UADMIN1>\n*Access:* prod-db — TCP 5432 to databases\n*Device:* laptop-1");
  });

  it("Review can shorten the duration, never extend it, and the requester is told", async () => {
    const { requestId } = await requestAs(withProfile()); // 2 hours requested
    await h.handleAccessReviewAction({ client: slack.client, body: body("UADMIN1", { channel: { id: "D-UADMIN1" }, actions: [{ value: requestId }] }) });
    const review = slack.last("open")!.view;
    const durationBlock = review.blocks.find((b: any) => b.block_id === "duration");
    assert.equal(durationBlock.element.initial_option.value, "120", "starts at what was requested");
    assert.deepEqual(durationBlock.element.options.map((o: any) => o.value), ["5", "10", "15", "30", "60", "120"], "only the requested duration or shorter");

    const values = (minutes: string) => ({
      protocol: { protocol: selected("tcp") },
      ports: { ports: typed("5432") },
      bidirectional: { bidirectional: { selected_options: [] } },
      peer: { netbird_requester_peer_select: selected("peer:p1", "laptop-1") },
      destination: { netbird_destination_select: selected("group:g1", "databases") },
      duration: { duration: selected(minutes) }
    });
    // A tampered submission asking for longer than requested is refused, and nothing is created.
    await h.handleAccessReviewModalSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(review, values("480")) });
    assert.equal(netbird.policies.length, 0);
    assert.match(slack.last("eph")!.text, /shorten the duration, not extend it/);

    const before = Date.now();
    await h.handleAccessReviewModalSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(review, values("30")) });
    assert.equal(netbird.policies.length, 1);
    const [grant] = await (await import("../src/db/index.js")).db.accessGrant.findMany({ where: { accessRequestId: requestId } });
    const minutes = (new Date(grant.expiresAt).getTime() - before) / 60_000;
    assert.ok(minutes > 29 && minutes <= 30.1, `expires in ~30 minutes, got ${minutes}`);
    assert.match(slack.dmTo("UUSER1", "was approved")!.text, /\*Duration:\* 30 minutes \(shortened from 2 hours\)\n\*Expires:\*/);
  });

  it("rejecting sends the reason to the requester and closes the DM", async () => {
    const { dm, requestId } = await requestAs(withProfile());
    await h.handleAccessRejectAction({ client: slack.client, body: body("UADMIN1", { channel: { id: "D-UADMIN1" }, actions: [{ value: requestId }] }) });
    const rejectView = slack.last("open")!.view;
    await h.handleAccessRejectModalSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(rejectView, { reject_reason: { reject_reason: typed("use the read replica") } }) });
    assert.ok(slack.dmTo("UUSER1", "*Rejection reason:* use the read replica"));
    assert.ok(slack.log.some((c) => c.t === "upd" && c.ts === dm.ts && c.text.startsWith("❌")));
  });

  it("reassigning and cancelling keep the approvers' DMs up to date", async () => {
    const { dm, requestId } = await requestAs(withProfile());
    const { view: mine } = await command("UUSER1", "requests");
    assert.doesNotMatch(JSON.stringify(mine), /bulk_cancel/);

    await h.handleAccessChangeApproverAction({ client: slack.client, body: body("UUSER1", { view: mine, actions: [{ value: requestId }] }) });
    await h.handleAccessChangeApproverModalSubmission({ client: slack.client, body: body("UUSER1"), view: submit(slack.last("push")!.view, { approver: { netbird_admin_user_select: selected("UADMIN2") } }) });
    assert.ok(slack.log.some((c) => c.t === "upd" && c.ts === dm.ts && c.text.startsWith("↪️")), "old approver's DM updated");
    const newDm = slack.expectDm("UADMIN2", "reassigned to you");
    assert.ok(button(newDm.blocks, "netbird_access_approve"), "new approver gets buttons");

    await h.handleAccessCancelRequestAction({ client: slack.client, body: body("UUSER1", { view: mine, actions: [{ value: requestId }] }) });
    await h.handleAccessCancelRequestModalSubmission({ client: slack.client, body: body("UUSER1"), view: submit(slack.last("push")!.view, {}) });
    const cancelled = slack.log.find((c) => c.t === "upd" && c.ts === newDm.ts)!;
    assert.match(cancelled.text, /^🚫 \*Cancelled by the requester\*\n\*Requester:\* <@UUSER1>\n\*Access:\* prod-db — TCP 5432 to databases\n\*Device:\* laptop-1\n\*Duration:\* 2 hours\n\*Reason:\* migration$/);
    const moved = slack.log.find((c) => c.t === "upd" && c.ts === dm.ts)!;
    assert.match(moved.text, /^↪️ \*Moved to <@UADMIN2> by the requester\*\n\*Requester:\* <@UUSER1>\n/);
    assert.doesNotMatch(cancelled.text + moved.text, /[0-9a-f]{8}-[0-9a-f]{4}-/, "no request IDs");
  });

  it("requests whose profile was deleted fall back to a manual review", async () => {
    const { requestId } = await requestAs(withProfile());
    await h.handleProfileDeleteAction({ client: slack.client, body: body("UADMIN1", { view: { ...profilesView, id: "V-profiles" }, actions: [{ value: profileId }] }) });
    assert.doesNotMatch(JSON.stringify(slack.last("update")!.view), /prod-db/);

    await h.handleAccessApproveAction({ client: slack.client, body: body("UADMIN1", { channel: { id: "D-UADMIN1" }, actions: [{ value: requestId }] }) });
    assert.match(slack.last("eph")!.text, /Use Review/);
    const approvals = (await command("UADMIN1", "approvals")).view;
    assert.equal(button(approvals.blocks, "netbird_access_approve"), undefined);
    assert.match(JSON.stringify(approvals), /Something else — choose it in Review/);
  });
});

describe("posture checks (optional)", () => {
  const values = (extra: Record<string, unknown> = {}) => ({
    name: { name: typed("secure-db") },
    protocol: { protocol: selected("tcp") },
    ports: { ports: typed("5432") },
    bidirectional: { bidirectional: { selected_options: [] } },
    destination: { netbird_destination_select: selected("group:g1", "databases") },
    duration: { duration: selected("60") },
    ...extra
  });
  const request = async (profileId: string) => {
    const { view } = await command("UUSER1", "request");
    await h.handleAccessRequestModalSubmission({ client: slack.client, body: body("UUSER1"), view: submit(view, {
      profile: { profile: selected(profileId) }, device: { netbird_my_peer_select: selected("peer:p1", "laptop-1") },
      reason: { reason: typed("x") }, duration: { duration: selected("60") }, approver: { netbird_admin_user_select: selected("UADMIN1") }
    }) });
    return { confirmation: slack.last("eph")!.text, dm: slack.expectDm("UADMIN1", "New NetBird access request"), requestId: String(slack.last("dm")!.blocks.flatMap((b: any) => b.elements ?? []).find((e: any) => e.action_id === "netbird_access_reject").value) };
  };

  it("a profile's checks are saved, shown to approvers and in the confirmation, and sent to NetBird", async () => {
    await command("UADMIN1", "profiles");
    await h.handleProfileSaveSubmission({ client: slack.client, body: body("UADMIN1"), view: submit({ private_metadata: JSON.stringify({ channelId: "C1" }) }, values({ posture_checks: picked(["pc-os", "Up-to-date OS"], ["pc-disk", "Disk encryption"]) }), { previous_view_id: "V-p" }) });
    const list = JSON.stringify(slack.last("update")!.view);
    assert.doesNotMatch(list, /Requires:/, "the profiles list stays short; the editor shows the checks");
    const profile = (await (await import("../src/commands/profiles.js")).listProfiles()).find((p) => p.name === "secure-db")!;
    assert.deepEqual(parsePostureChecks(profile.postureChecks).map((c) => c.name), ["Up-to-date OS", "Disk encryption"]);

    // The request form shows the requirement once the profile is picked.
    await h.handleRequestFormChangeAction({ client: slack.client, body: body("UUSER1", { view: { ...(await command("UUSER1", "request")).view, id: "V-r" }, actions: [{ action_id: "profile", selected_option: { value: profile.id } }] }) });
    assert.doesNotMatch(slack.last("update")!.view.blocks.find((b: any) => b.block_id === "profile_about").elements[0].text, /Requires/, "the form stays short; the confirmation shows it");

    const { confirmation, dm, requestId } = await request(profile.id);
    assert.match(confirmation, /\*Requires:\* Up-to-date OS, Disk encryption/);
    assert.match(JSON.stringify(dm.blocks), /\*Requires:\* Up-to-date OS, Disk encryption/);

    // Review is pre-filled with the profile's checks.
    await h.handleAccessReviewAction({ client: slack.client, body: body("UADMIN1", { channel: { id: "D-UADMIN1" }, actions: [{ value: requestId }] }) });
    const review = slack.last("open")!.view;
    assert.deepEqual(review.blocks.find((b: any) => b.block_id === "posture_checks").element.initial_options.map((o: any) => o.value), ["pc-os", "pc-disk"]);

    // One-click approval sends exactly the profile's checks.
    await h.handleAccessApproveAction({ client: slack.client, body: body("UADMIN1", { channel: { id: "D-UADMIN1" }, actions: [{ value: requestId }] }) });
    assert.deepEqual(netbird.policies[0].source_posture_checks, ["pc-os", "pc-disk"]);
    assert.match(slack.dmTo("UUSER1", "was approved")!.text, /\*Requires:\* Up-to-date OS, Disk encryption\n/);
    assert.doesNotMatch(JSON.stringify((await command("UADMIN1", "grants")).view), /Requires:/, "the grants list stays short");
  });

  it("direct grants can add checks; without any, nothing changes", async () => {
    const grant = (extra: Record<string, unknown>) => submit({ private_metadata: JSON.stringify({ channelId: "C1" }), callback_id: "netbird_access_grant_modal" }, {
      ...values(extra), peer: { netbird_source_peer_select: selected("peer:p1", "laptop-1") }, reason: { reason: typed("x") }
    });
    await h.handleAccessGrantModalSubmission({ client: slack.client, body: body("UADMIN1"), view: grant({ posture_checks: picked(["pc-os", "Up-to-date OS"]) }) });
    assert.deepEqual(netbird.policies[0].source_posture_checks, ["pc-os"]);
    assert.match(slack.last("eph")!.text, /\*Requires:\* Up-to-date OS\n/);

    await h.handleAccessGrantModalSubmission({ client: slack.client, body: body("UADMIN1"), view: grant({}) });
    assert.deepEqual(netbird.policies[1].source_posture_checks, []);
    assert.doesNotMatch(slack.last("eph")!.text, /Requires/);
  });

  it("starting up twice is harmless", async () => {
    await (await import("../src/db/index.js")).initDatabase();
    await h.handleAccessGrantModalSubmission({ client: slack.client, body: body("UADMIN1"), view: submit({ private_metadata: JSON.stringify({ channelId: "C1" }) }, {
      ...values({ posture_checks: picked(["pc-disk", "Disk encryption"]) }), peer: { netbird_source_peer_select: selected("peer:p1", "laptop-1") }, reason: { reason: typed("x") }
    }) });
    assert.match(slack.last("eph")!.text, /^✅ \*Access granted\*/);
  });
});

describe("direct grants and revocation", () => {
  const grantValues = (extra: Record<string, unknown> = {}) => ({
    protocol: { protocol: selected("tcp") },
    ports: { ports: typed("5432, 5432,8000-8100") },
    bidirectional: { bidirectional: { selected_options: [] } },
    peer: { netbird_source_peer_select: selected("peer:p2", "someone-elses-laptop") },
    destination: { netbird_destination_select: selected("group:g1", "databases") },
    duration: { duration: selected("30") },
    reason: { reason: typed("on-call") },
    ...extra
  });

  it("validates ports inline instead of failing after the modal closes", () => {
    assert.ok(h.accessGrantModalErrors({ state: { values: grantValues({ ports: { ports: typed("abc") } }) } }).ports);
    assert.ok(h.accessReviewModalErrors({ state: { values: grantValues({ protocol: { protocol: selected("udp") }, ports: { ports: typed("70000") } }) } }).ports);
    assert.deepEqual(h.accessGrantModalErrors({ state: { values: grantValues() } }), {});
  });

  it("admins can grant to any peer, then revoke from /netbird grants", async () => {
    const { view } = await command("UADMIN1", "grant");
    await h.handleAccessGrantModalSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(view, grantValues()) });
    assert.match(slack.last("eph")!.text, /^✅ \*Access granted\*\n\*Access:\* TCP 5432,8000-8100 to databases\n\*Device:\* someone-elses-laptop\n\*Expires:\*/);
    assert.doesNotMatch(slack.last("eph")!.text, /Grant ID|[0-9a-f]{8}-[0-9a-f]{4}-/);

    // A second direct grant to the same place gets its own policy name.
    await h.handleAccessGrantModalSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(view, grantValues()) });
    const names = netbird.policies.map((p: any) => p.name);
    assert.equal(names.length, 2);
    assert.notEqual(names[0], names[1], "direct grants must not share a policy name");
    assert.ok(names.every((n: string) => /^netbird-jita-databases-[0-9a-f]{12}$/.test(n)), names.join(", "));

    const grants = (await command("UADMIN1", "grants")).view;
    const row = grants.blocks.find((b: any) => b.text?.text?.includes("someone-elses-laptop")).text.text;
    assert.ok(row.split("\n").every((line: string) => line.startsWith("• ")), "every line in a grant is a bullet");
    assert.match(row, /^• \*Granted by:\* <@UADMIN1>\n• \*Access:\* TCP 5432,8000-8100 to databases\n• \*Device:\* someone-elses-laptop\n• \*Expires:\* .*\n• \*Reason:\* on-call$/);
    assert.doesNotMatch(row, /Grant ID/);
    assert.deepEqual(grants.blocks.filter((b: any) => b.type === "actions").flatMap((b: any) => b.elements.map((e: any) => e.action_id)).filter((id: string) => id !== "netbird_access_revoke_grant" && id !== "netbird_grant_extend"), [], "only per-grant Extend and Revoke buttons");
    const revoke = button(grants.blocks, "netbird_access_revoke_grant");
    await h.handleAccessRevokeGrantAction({ client: slack.client, body: body("UADMIN1", { view: grants, actions: [{ value: revoke.value }] }) });
    netbird.calls.length = 0;
    await h.handleAccessRevokeGrantModalSubmission({ client: slack.client, body: body("UADMIN1"), view: submit(slack.last("push")!.view, {}) });
    assert.ok(netbird.calls.some((c) => c.startsWith("DELETE /api/policies/")));
  });
});

describe("replies reach the user", () => {
  it("falls back to a DM when the bot cannot post in the channel", async () => {
    slack = fakeSlack(EMAILS, { ephemeralFails: true });
    const { view } = await command("UUSER1", "request");
    await h.handleAccessRequestModalSubmission({ client: slack.client, body: body("UUSER1"), view: submit(view, {
      reason: { reason: typed("x") }, duration: { duration: selected("60") },
      approver: { netbird_admin_user_select: selected("UUSER1") }, device: { netbird_my_peer_select: selected("peer:p1", "laptop-1") }
    }) });
    assert.ok(slack.dmTo("UUSER1", "Access request failed"), "the error reached the requester by DM");
  });

  it("uses an ephemeral message when it can", async () => {
    const { view } = await command("UUSER1", "request");
    await h.handleAccessRequestModalSubmission({ client: slack.client, body: body("UUSER1"), view: submit(view, {
      reason: { reason: typed("x") }, duration: { duration: selected("60") },
      approver: { netbird_admin_user_select: selected("UADMIN1") }, device: { netbird_my_peer_select: selected("peer:p1", "laptop-1") }
    }) });
    assert.equal(slack.last("eph")!.channel, "C1");
    assert.equal(slack.last("eph")!.text, "✅ *Request sent*\n*Approver:* <@UADMIN1>\n*Access:* Something else (the approver chooses)\n*Device:* laptop-1\n*Duration:* 1 hour\n*Reason:* x");
    assert.equal(slack.dmTo("UUSER1"), undefined);
  });
});

describe("dropdown lists built into forms", () => {
  it("keeps a list loading on click when it's too long, empty, or its selection isn't in it", async () => {
    const { inlineChoices } = await import("../src/slack/choices.js");
    const form = (element: any) => ({ private_metadata: "{}", blocks: [{ type: "input", block_id: "x", element }] });

    const many = form({ type: "external_select", action_id: "netbird_source_peer_select", min_query_length: 0 });
    const saved = [...netbird.peers];
    netbird.peers.push(...Array.from({ length: 120 }, (_, i) => ({ id: `bulk${i}`, name: `bulk-${i}`, user_id: "nbu-other" })));
    resetOwnershipCache();
    await inlineChoices(many, { userId: "UADMIN1", client: slack.client });
    assert.equal(many.blocks[0].element.type, "external_select", "over 100 peers: search on click instead");
    netbird.peers.length = 0;
    netbird.peers.push(...saved);
    resetOwnershipCache();

    const stale = form({ type: "external_select", action_id: "netbird_source_peer_select", initial_option: { text: { type: "plain_text", text: "gone" }, value: "peer:gone" } });
    await inlineChoices(stale, { userId: "UADMIN1", client: slack.client });
    assert.equal(stale.blocks[0].element.type, "external_select", "a selection that's no longer in the list stays as it was");

    const selected = form({ type: "external_select", action_id: "netbird_source_peer_select", initial_option: { text: { type: "plain_text", text: "old name" }, value: "peer:p1" } });
    await inlineChoices(selected, { userId: "UADMIN1", client: slack.client });
    const el = selected.blocks[0].element;
    assert.equal(el.type, "static_select");
    assert.equal(el.min_query_length, undefined);
    assert.equal(el.initial_option, el.options.find((o: any) => o.value === "peer:p1"), "the selection is the list's own option");
  });

  it("groups stay grouped (destinations)", async () => {
    const { inlineChoices } = await import("../src/slack/choices.js");
    const view = { private_metadata: "{}", blocks: [{ type: "input", block_id: "destination", element: { type: "external_select", action_id: "netbird_destination_select", min_query_length: 0 } }] };
    await inlineChoices(view, { userId: "UADMIN1", client: slack.client });
    const el: any = view.blocks[0].element;
    assert.equal(el.type, "static_select");
    assert.ok(el.option_groups.length > 0 && !el.options);
  });
});
