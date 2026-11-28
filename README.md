# NetBird JITA

Just-in-time access (JITA) for NetBird: a Slack bot for requesting, approving, and automatically expiring temporary NetBird access.

The bot runs in Slack Socket Mode, so it does not expose any public HTTP routes. Users request temporary access from Slack, admins approve or reject requests, and the bot creates temporary NetBird policies that expire automatically.

## Quick install

On a server with Docker:

```bash
curl -fsSL https://github.com/shaban00/netbird-jita/releases/latest/download/install-slack.sh | bash
```

The installer walks you through everything:
1. **The Slack app:** it prints the manifest to paste and the clicks to make, then checks your bot and app-level tokens with Slack.
2. **NetBird:** it checks your management URL (NetBird Cloud if you leave it empty) and API token.
3. **Options:** an audit channel, and the database: the built-in SQLite, or a Postgres container it adds to `docker-compose.yml`.
4. **The owner:** it looks up your Slack email and makes you the owner.

It then writes `docker-compose.yml` and a private `.env`, starts the bot, and waits until it's connected to Slack. For unattended installs, every answer can be given as an environment variable instead (see the top of `scripts/install-slack.sh`).

Images: `shaban00/netbird-jita-slack` on Docker Hub and `ghcr.io/shaban00/netbird-jita-slack`, for `linux/amd64` and `linux/arm64`.

## Features

- Slack slash command `/netbird`, Socket Mode only (no public endpoint)
- **Access profiles**: admins define reusable targets (destination, protocol, ports, direction, max duration); users pick one
- **Requester's own devices**: users choose from the NetBird peers registered to them (matched by email, or by a NetBird account an admin linked); approvals from any other device are refused
- **One-click approval from the approver's DM**, with Review & edit and Reject (with a reason) buttons; the DM is updated with the outcome
- **Auto-approval**: the owner can let chosen people get a profile's access (and extensions) without an approver, with limits
- Admin direct grants and revocation
- Automatic expiry with retry, plus crash recovery
- Admin user management in Slack (`/netbird users`)
- Audit log in the database, optionally mirrored to a Slack channel
- SQLite by default, Postgres optional
- Container CLI for bootstrap and recovery

## Roles

| Action | User | Admin | Owner |
| --- | :-: | :-: | :-: |
| Request access, manage own requests, request an extension | ✅ | ✅ | ✅ |
| Approve or reject requests and extensions (be picked as approver) | | ✅ | ✅ |
| Direct grant, revoke, extend other people's grants | | ✅ | ✅ |
| Create, edit, delete access profiles | | ✅ | ✅ |
| Add and remove users; link users' NetBird accounts | | ✅ | ✅ |
| Make someone an admin; demote or remove admins; link an admin's NetBird account | | | ✅ |
| Choose who is auto-approved for a profile | | | ✅ |
| Transfer ownership | | | ✅ |

There is exactly one **owner**. The owner transfers ownership from `/netbird users` (**Make owner** in an admin's dropdown) and becomes an admin. Nobody can demote or remove the owner from Slack. If the owner is unavailable, set a new one with the CLI (`netbird-jita owner set`).

Nobody approves their own access: you can't approve your own request, and admins extend their own grants with **Request extension**. Nobody changes their own role or links their own NetBird account from Slack.

Unregistered Slack users can only run `/netbird help`.

## Slack commands

`/netbird help` (or just `/netbird`) shows your role and the commands **you** can run.

| Command | Role | What it does |
| --- | --- | --- |
| `/netbird help` | anyone | Your role and available commands |
| `/netbird request` | user | Request access: pick a profile (or "something else"), your device, reason, duration, approver |
| `/netbird requests` | user | Your pending and active access; change approver or cancel pending requests; request an extension for active access |
| `/netbird approvals` | admin | Requests assigned to you: Approve, Review & edit, or Reject |
| `/netbird grant` | admin | Grant access directly to any peer, without a request |
| `/netbird grants` | admin | Live grants (including ones whose cleanup failed); extend (except your own) or revoke any of them |
| `/netbird profiles` | admin | Create, edit, and delete access profiles |
| `/netbird users` | admin | Everyone registered, with a dropdown (User / Admin / NetBird account / Remove access) and Add user. Only the owner manages admins and can transfer ownership |

## How a request works

1. The user runs `/netbird request` and picks an **access profile**, the **device** they will connect from, a reason, a duration (up to the profile's maximum), and an admin approver. If nothing fits, they choose **Something else** and the approver decides the access.
2. The approver gets a DM with the request and buttons:
   - **Approve** (profile requests only): grants exactly the profile from the requester's device, after a confirmation.
   - **Review & edit** / **Review**: opens a modal pre-filled with the profile and device, where the approver can change anything and shorten (never extend) the duration. The requester is told when the duration was shortened.
   - **Reject**: optional reason, shown to the requester.
3. The bot creates a temporary NetBird policy, DMs the requester, and replaces the approver's DM with the outcome.
4. The policy is removed when the grant expires. Failed removals are retried every minute and flagged in `/netbird grants`.

The same buttons appear in `/netbird approvals`. If the requester reassigns or cancels a pending request, the approver's DM is updated too.

### Extending access

Active access can be extended before it ends:

- **Requester:** **Request extension** on active access in `/netbird requests`, or in the reminder DM sent about 10 minutes before access ends. Pick how much longer (at most the profile's maximum per extension), a reason, and an approver (the original approver is pre-selected).
- **Approver:** gets an **Extension request** DM with **Approve** / **Reject** (also listed in `/netbird approvals`). Approving moves the expiry later; the NetBird policy stays, so the connection is not interrupted.
- **Admins:** **Extend** next to **Revoke** in `/netbird grants` adds time to any grant directly.

Only one extension can be pending per grant. If access ends or is revoked first, the pending extension is closed and both sides are told.

### Device ownership

A user's devices are the NetBird peers owned by the active NetBird user(s) whose email matches their Slack email (case-insensitive). Blocked, pending-approval, non-active, and service accounts are ignored; if one person has several active NetBird accounts with the same email, devices from all of them are listed. This needs the `users:read.email` Slack scope. Approving access from a device that is not the requester's own is refused, in both one-click approval and Review.

If someone's NetBird email is different from their Slack email, an admin links their NetBird account in `/netbird users` (**NetBird account** in the dropdown next to them, or the optional field in **Add user**). Their devices then come from the linked account(s) only, and email matching is no longer used for them. Admins link users' accounts; only the owner links an admin's. Nobody links their own account from Slack (use `netbird-jita user link`). A linked account that is later blocked or deleted shows no devices. Clearing the link goes back to email matching.

Set `ENFORCE_PEER_OWNERSHIP=false` only if you cannot match people at all. Approvers can then pick any peer in Review.

### Access profiles

Each profile has a name, an optional description shown to requesters, a destination (group, peer, network resource, or cloud role), protocol, ports, direction, and a maximum duration. Until you create a profile, the request modal has no profile field and approvers choose the access for every request.

### Auto-approval

The owner can list people on a profile (**Auto-approve for** in the profile editor) whose requests for it are approved by the bot, with no approver:

- When a listed person picks the profile, the request form drops the Approver field. On submit the access is granted at once, with the profile's own settings, device check, maximum duration and posture checks.
- Extensions of that access are auto-approved too (up to the profile's maximum each time).
- **Limit.** Optionally, **Auto-approvals per day** caps requests and extensions together per person and profile in any 24 hours. When it's reached, the Approver field comes back and the request goes to an approver as usual.
- Asking for a profile you already have live access to **on the same device** is refused for everyone ("You already have this access on this device. Use Request extension."). The same profile from another device is a new request.
- Only the owner sees and changes the list, and nobody can auto-approve themselves. Editing a profile's access keeps its list. Removing someone from the bot takes them off every list.
- "Something else" requests always need an approver.
- Auto-approvals are audited like any other: `access.approved` / `access.extended` by *NetBird JITA (automatic)*, **via: auto-approval**. Slack shows *Approved by: NetBird JITA (automatic)*, and admins can revoke from `/netbird grants` as usual.

### Users

`/netbird users` lists everyone registered. Change a role, link a NetBird account, or remove access from the dropdown next to a user, or use **Add user**. Linked users show "NetBird: <name>" under their name. Admins manage users; admins and the owner are read-only for them. The owner also manages admins, and can make an admin the owner (**Make owner**). Nobody can change their own role or link their own NetBird account from Slack; ask the owner or use the CLI.



## Protocol behavior

The bot supports the NetBird policy protocols:

- `all`
- `tcp`
- `udp`
- `icmp`
- `netbird-ssh`

### Ports

Ports are only shown and sent for `tcp` and `udp`.

Input examples:

```text
443
5432,9000-9999
80,443,7777-8888
```

## Security

- **Nobody approves their own access.** You can't approve your own request, be your own approver, auto-approve yourself, direct-grant or Extend access on your own device, or extend a direct grant you made. Admins on an auto-approve list can't widen the profile for themselves: if anyone but the owner changes what a profile grants, its auto-approve list is cleared. Approvers can't approve access for their own device either. When the bot can't tell which NetBird devices are someone's (no NetBird account matches their Slack email and none is linked), it refuses rather than assuming none: link their account, or mark them as having **no NetBird account** (`/netbird users` → NetBird account, or `netbird-jita user no-netbird`). A NetBird account can be linked to only one person, and nobody can link someone to their own account. Whoever becomes owner is taken off every auto-approve list.
- **Your own device only.** Every request, approval (one-click, Review, and auto-approval), and extension checks that the device belongs to the requester, and uses NetBird's name for it, not the form's.
- **Limits.** Any single duration is at most 7 days, and a grant can last at most 7 days in total however it's extended. Auto-approval limits and duplicate checks can't be beaten by submitting several forms at once.
- **Removing a user ends their access**: their requested grants and any direct grants on their devices are revoked, pending requests and extensions cancelled, and an approval that finishes after the removal is taken straight back.
- **No orphaned access.** Every few minutes, bot-created policies (`netbird-jita-*`) that no live grant tracks are removed (after being seen twice, so in-flight approvals are safe). NetBird calls time out after 15 seconds. If NetBird creates a policy but its reply is lost, the bot deletes that policy at once. Cleanup only touches policies with the bot's exact name pattern and description, never one an admin made by hand. With Postgres, at most a few locks hold database connections at once and connections time out instead of hanging.
- **Extending a grant** changes only its NetBird policy's expiry: a policy an admin switched off, or posture checks they changed in NetBird, are kept.
- **Dropdown lists** only return what the viewer's role may see (NetBird peers, users, and destinations are for admins), and search only matches the visible names.
- **Approvals stay with the approver**: a request moved to another approver can't be approved by the old one; one-click Approve refuses a request whose profile changed after it was made (use Review).

## Audit behavior

Audit-channel posting is optional.

If `SLACK_AUDIT_CHANNEL` is set, important state-changing events are posted to that Slack channel. Use the channel name (`netbird-audit` or `#netbird-audit`); a channel ID also works. Invite the bot to the channel (`/invite @<bot>`), which is required for private channels.

Audit messages include only:

- Actor
- Action
- Status
- Time

The following actions are audited:

- access requested
- access approved
- access rejected
- approver changed
- request cancelled
- direct grant created
- grant revoked
- grant expired
- extension requested / approved / rejected (and admin extensions)
- grant expiry cleanup failed
- access profile created / updated / deleted
- role set
- role removed

Commands that only open a modal or show information are not audited.

If `SLACK_AUDIT_CHANNEL` is not set, the bot still records audit events in the database, but does not post audit messages to Slack.

## Environment variables

Required:

```env
SLACK_BOT_TOKEN=xoxb-your-token
SLACK_APP_TOKEN=xapp-your-token
NETBIRD_URL=https://your-netbird-url
NETBIRD_TOKEN=your-netbird-api-token
```

Optional:

```env
DATABASE_URL=
# Channel name for audit posts, e.g. netbird-audit (a channel ID also works)
SLACK_AUDIT_CHANNEL=
# Set to false only if people cannot be matched by email or a linked NetBird account (approvers can then pick any device)
ENFORCE_PEER_OWNERSHIP=true
```

### Database behavior

If `DATABASE_URL` is not set, the app uses SQLite at:

```text
/data/netbird-jita.db
```

If `DATABASE_URL` is set to a Postgres URL, the app uses Postgres instead:

```env
DATABASE_URL=postgresql://user:password@postgres:5432/netbird_jita
```

## Slack app deployment

### 1. Create the Slack app

Go to Slack API → Your Apps → Create New App → Paste a manifest.

Use this manifest:

```yaml
display_information:
  name: NetBird JITA
  description: NetBird just-in-time access
  background_color: "#2B2928"
  long_description: "Request temporary NetBird access from Slack and get it approved in one click. Pick a profile and your own device, choose an approver, and the bot creates a NetBird policy that expires on its own. Admins approve, review, extend, or revoke access, and every action is posted to an audit channel. Type /netbird help to see what you can do."
features:
  bot_user:
    display_name: NetBird JITA
    always_online: true
  app_home:
    home_tab_enabled: false
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
  slash_commands:
    - command: /netbird
      description: Temporary NetBird access requests and approvals
      usage_hint: help | request | requests | approvals | grant | grants | profiles | users
      should_escape: false
oauth_config:
  scopes:
    bot:
      - commands
      - chat:write
      - users:read
      - users:read.email
      - im:write
settings:
  interactivity:
    is_enabled: true
  socket_mode_enabled: true
```

The manifest can't set the app icon: upload [`slack-app-icon.png`](slack-app-icon.png) (the NetBird logo, 1024×1024) under **Basic Information → Display Information → App icon**.

### 2. Create an app-level token

In the Slack app settings:

1. Go to **Basic Information**.
2. Scroll to **App-Level Tokens**.
3. Create a token with this scope:

```text
connections:write
```

Copy the generated token. It starts with `xapp-`.

Use it as:

```env
SLACK_APP_TOKEN=xapp-your-token
```

### 3. Install the app to your workspace

In the Slack app settings:

1. Go to **OAuth & Permissions**.
2. Click **Install to Workspace**.
3. Approve the requested scopes.
4. Copy the Bot User OAuth Token. It starts with `xoxb-`.

Use it as:

```env
SLACK_BOT_TOKEN=xoxb-your-token
```

### 4. Enable Socket Mode and Interactivity

Confirm these are enabled:

- Socket Mode
- Interactivity & Shortcuts
- Slash command `/netbird`

Because the app uses Socket Mode, you do not need a public request URL.

## Running with Docker Compose

Create `.env` beside `docker-compose.yml`:

```env
SLACK_BOT_TOKEN=xoxb-your-token
SLACK_APP_TOKEN=xapp-your-token
NETBIRD_URL=https://your-netbird-url
NETBIRD_TOKEN=your-netbird-token

# optional
SLACK_AUDIT_CHANNEL=netbird-audit
DATABASE_URL=
```

Start the app:

```bash
docker compose up -d --build
docker compose logs -f app
```

Expected logs:

```text
Database initialized
NetBird JITA connected to Slack in Socket Mode
```

## Bootstrap the owner

After the app is running, make yourself the owner with the container CLI:

```bash
docker compose exec app netbird-jita owner set --slack-user-email you@example.com
```

The same command replaces the owner later if needed (the previous owner becomes an admin).

Verify:

```bash
docker compose exec app netbird-jita user list
```

Then in Slack:

```text
/netbird help
```

You should see `You're the owner`. Add everyone else with `/netbird users`, and create your first access profiles with `/netbird profiles`.

## CLI commands

People are given by their **Slack email** (`--slack-user-email`); the CLI looks them up in Slack, which needs the `users:read.email` scope the app already has.

### Add or update a user

```bash
docker compose exec app netbird-jita user add \
  --slack-user-email jane@example.com \
  --role user
```

### Promote a user to admin (same command as add)

```bash
docker compose exec app netbird-jita user add \
  --slack-user-email jane@example.com \
  --role admin
```

### Demote an admin to user

```bash
docker compose exec app netbird-jita user add \
  --slack-user-email jane@example.com \
  --role user
```

### Set or replace the owner

```bash
# The previous owner (if any) becomes an admin. `user add` and `user remove` refuse the owner.
docker compose exec app netbird-jita owner set --slack-user-email jane@example.com
```

### List users

```bash
docker compose exec app netbird-jita user list
```

### Link a NetBird account (NetBird email differs from Slack email)

```bash
# Their NetBird email is different from their Slack email: use the devices of the NetBird user with this email
docker compose exec app netbird-jita user link --slack-user-email jane@example.com --netbird-user-email jane@company.com
# Back to matching by Slack email
docker compose exec app netbird-jita user unlink --slack-user-email jane@example.com
# Someone who doesn't use NetBird at all
docker compose exec app netbird-jita user no-netbird --slack-user-email jane@example.com
```

### Remove a user

```bash
docker compose exec app netbird-jita user remove \
  --slack-user-email jane@example.com
```

### Show database info

```bash
docker compose exec app netbird-jita db info
```