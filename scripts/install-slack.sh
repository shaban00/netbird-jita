#!/usr/bin/env bash
#
#
# Interactive (run it in an empty directory, which becomes the install directory):
#
#   curl -fsSL https://github.com/@@GITHUB_REPO@@/releases/latest/download/install-slack.sh | bash
#
# Non-interactive:
#
#   curl -fsSL https://github.com/@@GITHUB_REPO@@/releases/latest/download/install-slack.sh | \
#     SLACK_BOT_TOKEN=xoxb-... SLACK_APP_TOKEN=xapp-... \
#     NETBIRD_TOKEN=nbp_... \
#     NETBIRD_JITA_OWNER_EMAIL=you@example.com \
#     NETBIRD_JITA_NON_INTERACTIVE=true bash
#
# Optional: NETBIRD_URL (self-hosted NetBird; NetBird Cloud otherwise), SLACK_AUDIT_CHANNEL (a channel name),
# NETBIRD_JITA_DATABASE=postgres (runs Postgres alongside the bot; SQLite otherwise).

set -euo pipefail

IMAGE="${NETBIRD_JITA_IMAGE:-@@IMAGE@@}"
GITHUB_REPO="@@GITHUB_REPO@@"
CONTAINER="netbird-jita"
NETBIRD_CLOUD_URL="https://api.netbird.io:443"
POSTGRES_IMAGE="postgres:19-alpine"

log() {
  printf '\n%s\n' "$*"
}

die() {
  echo "ERROR: $*" >&2
  exit 1
}

check_dependencies() {
  [[ "$IMAGE" != *"@@"* ]] || die "Run the released installer (from the GitHub release), not the template in the repository."
  command -v docker >/dev/null 2>&1 || die "Docker is required: https://docs.docker.com/engine/install/"
  command -v curl >/dev/null 2>&1 || die "curl is required."
  if docker compose version >/dev/null 2>&1; then
    DOCKER_COMPOSE="docker compose"
  elif command -v docker-compose >/dev/null 2>&1; then
    DOCKER_COMPOSE="docker-compose"
  else
    die "Docker Compose is required: https://docs.docker.com/compose/install/"
  fi
}

check_existing() {
  local f found=()
  for f in docker-compose.yml docker-compose.yaml .env; do
    [[ -e "$f" ]] && found+=("$f")
  done
  if [[ ${#found[@]} -gt 0 ]]; then
    echo "NetBird JITA (or something else) is already set up in this directory:" >&2
    printf '  %s\n' "${found[@]}" >&2
    echo "" >&2
    echo "To upgrade an existing install, set the new version in its docker-compose.yml (image: ...:X.Y.Z)," >&2
    echo "then run: $DOCKER_COMPOSE pull && $DOCKER_COMPOSE up -d" >&2
    echo "For a new install, run this installer in an empty directory." >&2
    exit 1
  fi
}

tty_available() {
  [[ "${NETBIRD_JITA_NON_INTERACTIVE:-}" == "true" ]] && return 1
  { true </dev/tty; } 2>/dev/null
}

read_value() {
  local env_name="$1" prompt="$2" default="${3:-}" flags="${*:4}"
  local value="${!env_name:-}"
  if [[ -n "$value" ]]; then
    printf '%s' "$value"
    return
  fi
  if tty_available; then
    if [[ -n "$default" ]]; then printf '%s [%s]: ' "$prompt" "$default" >/dev/tty; else printf '%s: ' "$prompt" >/dev/tty; fi
    if [[ "$flags" == *secret* ]]; then
      value="$(read_secret)"
    else
      read -r value </dev/tty
    fi
    printf '%s' "${value:-$default}"
    return
  fi
  if [[ -n "$default" || "$flags" == *optional* ]]; then
    printf '%s' "$default"
    return
  fi
  die "$env_name is required in non-interactive mode."
}

# Reads a line from the terminal, showing * for each character (pasting works too).
read_secret() {
  local value="" char
  while IFS= read -rs -n1 char </dev/tty; do
    case "$char" in
      "") break ;; # Enter
      $'\x7f' | $'\b')
        if [[ -n "$value" ]]; then
          value="${value%?}"
          printf '\b \b' >/dev/tty
        fi
        ;;
      *)
        value+="$char"
        printf '*' >/dev/tty
        ;;
    esac
  done
  printf '\n' >/dev/tty
  printf '%s' "$value"
}

pause() {
  tty_available || return 0
  printf '%s' "${1:-Press Enter to continue...}" >/dev/tty
  read -r _ </dev/tty
}

slack_manifest() {
  cat <<'EOF'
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
EOF
}

slack_call() {
  local method="$1" token="$2"
  shift 2
  curl -fsS --max-time 15 -X POST "https://slack.com/api/$method" -H "Authorization: Bearer $token" "$@" 2>/dev/null || true
}

json_ok() { [[ "$1" == *'"ok":true'* ]]; }
json_error() { sed -n 's/.*"error":"\([^"]*\)".*/\1/p' <<<"$1"; }
json_field() { sed -n "s/.*\"$2\":\"\\([^\"]*\\)\".*/\\1/p" <<<"$1" | head -1; }

configure_slack() {
  if [[ -z "${SLACK_BOT_TOKEN:-}" || -z "${SLACK_APP_TOKEN:-}" ]] && tty_available; then
    cat >/dev/tty <<EOF

==========================================
Step 1 of 4: the Slack app
==========================================

1. Open https://api.slack.com/apps?new_app=1 and choose "Paste a manifest".
2. Pick your workspace, choose YAML, and paste everything between the lines:

------------------------------------------
EOF
    slack_manifest >/dev/tty
    cat >/dev/tty <<EOF
------------------------------------------

3. Click Create, then "Install to Workspace" and allow it.
4. Copy the Bot User OAuth Token (starts with xoxb-) from "OAuth & Permissions".
5. Under "Basic Information" -> "App-Level Tokens", create a token with the
   connections:write scope and copy it (starts with xapp-).
6. Optional: upload the icon, https://raw.githubusercontent.com/${GITHUB_REPO}/main/slack-app-icon.png,
   under "Basic Information" -> "Display Information".

EOF
    pause "Press Enter when you have both tokens..."
  fi

  SLACK_BOT_TOKEN="$(read_value SLACK_BOT_TOKEN "Bot token (xoxb-...)" "" secret)"
  [[ "$SLACK_BOT_TOKEN" == xoxb-* ]] || die "The bot token starts with xoxb-."
  local auth
  auth="$(slack_call auth.test "$SLACK_BOT_TOKEN")"
  json_ok "$auth" || die "Slack refused the bot token ($(json_error "$auth")). Copy it again from OAuth & Permissions."
  echo "Bot token OK: workspace $(json_field "$auth" team)."

  SLACK_APP_TOKEN="$(read_value SLACK_APP_TOKEN "App-level token (xapp-...)" "" secret)"
  [[ "$SLACK_APP_TOKEN" == xapp-* ]] || die "The app-level token starts with xapp-."
  local conn
  conn="$(slack_call apps.connections.open "$SLACK_APP_TOKEN")"
  json_ok "$conn" || die "Slack refused the app-level token ($(json_error "$conn")). It needs the connections:write scope, and Socket Mode must be on."
  echo "App-level token OK."
}

configure_netbird() {
  tty_available && [[ -z "${NETBIRD_TOKEN:-}" ]] && cat >/dev/tty <<EOF

==========================================
Step 2 of 4: NetBird
==========================================

The bot needs a NetBird API token with permission to manage policies (an admin
or owner's Personal Access Token, or a service user's). Create one in the
NetBird dashboard under Users -> Service Users -> Create Service User.
Press Enter at the URL prompt to use NetBird Cloud.

EOF
  NETBIRD_URL="$(read_value NETBIRD_URL "NetBird management URL" "$NETBIRD_CLOUD_URL")"
  NETBIRD_URL="${NETBIRD_URL%/}"
  [[ "$NETBIRD_URL" =~ ^https:// ]] || die "The NetBird URL must start with https://."
  NETBIRD_TOKEN="$(read_value NETBIRD_TOKEN "NetBird API token" "" secret)"
  local status
  status="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 -H "Authorization: Token $NETBIRD_TOKEN" "$NETBIRD_URL/api/users" || true)"
  case "$status" in
    200) echo "NetBird token OK." ;;
    401 | 403) die "NetBird refused the token (HTTP $status). Check it, and that its user may manage users and policies." ;;
    000) die "Could not reach $NETBIRD_URL. Check the URL and that this server can reach it." ;;
    *) die "NetBird answered HTTP $status at $NETBIRD_URL/api/users. Is this the management URL?" ;;
  esac
}

configure_options() {
  tty_available && cat >/dev/tty <<EOF

==========================================
Step 3 of 4: options
==========================================

EOF
  SLACK_AUDIT_CHANNEL="$(read_value SLACK_AUDIT_CHANNEL "Audit channel name (for example netbird-audit; leave empty for none)" "" optional)"
  SLACK_AUDIT_CHANNEL="${SLACK_AUDIT_CHANNEL#\#}"
  DATABASE="$(read_value NETBIRD_JITA_DATABASE "Database (sqlite or postgres)" "sqlite")"
  DATABASE="$(tr '[:upper:]' '[:lower:]' <<<"$DATABASE")"
  case "$DATABASE" in
    sqlite)
      DATABASE_URL=""
      ;;
    postgres | postgresql)
      DATABASE="postgres"
      POSTGRES_PASSWORD="$(od -An -tx1 -N24 /dev/urandom | tr -d ' \n')"
      DATABASE_URL="postgresql://netbird_jita:${POSTGRES_PASSWORD}@postgres:5432/netbird_jita"
      ;;
    *) die "The database must be sqlite or postgres." ;;
  esac
}

configure_owner() {
  tty_available && cat >/dev/tty <<EOF

==========================================
Step 4 of 4: the owner
==========================================

The owner manages admins and decides who is auto-approved. Everyone else is
added from Slack with /netbird users afterwards.

EOF
  OWNER_EMAIL="$(read_value NETBIRD_JITA_OWNER_EMAIL "Your Slack email")"
  local found
  found="$(slack_call users.lookupByEmail "$SLACK_BOT_TOKEN" --data-urlencode "email=$OWNER_EMAIL")"
  json_ok "$found" || die "No Slack user has the email $OWNER_EMAIL ($(json_error "$found"))."
  echo "Owner: $OWNER_EMAIL."
}

postgres_depends_on() {
  [[ "$DATABASE" == postgres ]] || return 0
  cat <<EOF
    depends_on:
      postgres:
        condition: service_healthy
EOF
}

postgres_service() {
  [[ "$DATABASE" == postgres ]] || return 0
  cat <<EOF

  postgres:
    image: ${POSTGRES_IMAGE}
    container_name: netbird-jita-postgres
    environment:
      POSTGRES_USER: netbird_jita
      POSTGRES_DB: netbird_jita
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}
    volumes:
      - netbird_jita_postgres:/var/lib/postgresql
    restart: unless-stopped
    security_opt:
      - no-new-privileges:true
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U netbird_jita -d netbird_jita"]
      interval: 5s
      timeout: 5s
      retries: 10
    logging:
      driver: json-file
      options:
        max-size: "50m"
        max-file: "5"
EOF
}

render_files() {
  log "Writing docker-compose.yml and .env..."
  {
    cat <<EOF
# NetBird JITA for Slack (generated by install-slack.sh)
services:
  app:
    image: ${IMAGE}
    container_name: ${CONTAINER}
    env_file: .env
    volumes:
      - netbird_jita_data:/data
    restart: unless-stopped
EOF
    postgres_depends_on
    cat <<EOF
    user: "1000:1000"
    read_only: true
    tmpfs:
      - /tmp
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    logging:
      driver: json-file
      options:
        max-size: "50m"
        max-file: "5"
EOF
    postgres_service
    echo ""
    echo "volumes:"
    echo "  netbird_jita_data:"
    if [[ "$DATABASE" == postgres ]]; then echo "  netbird_jita_postgres:"; fi
  } >docker-compose.yml
  (
    umask 077
    cat >.env <<EOF
# NetBird JITA for Slack (generated by install-slack.sh)
SLACK_BOT_TOKEN=${SLACK_BOT_TOKEN}
SLACK_APP_TOKEN=${SLACK_APP_TOKEN}
NETBIRD_URL=${NETBIRD_URL}
NETBIRD_TOKEN=${NETBIRD_TOKEN}
SLACK_AUDIT_CHANNEL=${SLACK_AUDIT_CHANNEL}
DATABASE_URL=${DATABASE_URL}
LOG_LEVEL=info
EOF
    if [[ "$DATABASE" == postgres ]]; then
      echo "POSTGRES_PASSWORD=${POSTGRES_PASSWORD}" >>.env
    fi
  )
}

start_bot() {
  log "Starting NetBird JITA..."
  $DOCKER_COMPOSE pull --quiet --ignore-pull-failures
  $DOCKER_COMPOSE up -d
  local retries=0
  until docker logs "$CONTAINER" 2>&1 | grep -q "connected to Slack"; do
    retries=$((retries + 1))
    if [[ "$retries" -ge 30 ]]; then
      echo "" >&2
      echo "NetBird JITA didn't connect to Slack. Recent logs:" >&2
      docker logs --tail=40 "$CONTAINER" 2>&1 || true
      die "Startup failed."
    fi
    sleep 2
  done
  echo "Connected to Slack."
  $DOCKER_COMPOSE exec -T app netbird-jita owner set --slack-user-email "$OWNER_EMAIL" >/dev/null || die "Could not set the owner."
}

show_results() {
  cat <<EOF

==========================================
NetBird JITA installation complete
==========================================

Installed in:  $(pwd)
Owner:         ${OWNER_EMAIL}
Database:      ${DATABASE}

Next steps in Slack:
  1. Run /netbird help. It should say you're the owner.
EOF
  if [[ -n "$SLACK_AUDIT_CHANNEL" ]]; then
    echo "  2. Invite the bot to #${SLACK_AUDIT_CHANNEL}: /invite @NetBird JITA"
  else
    echo "  2. (Optional) For an audit log, set SLACK_AUDIT_CHANNEL in .env and invite the bot to that channel."
  fi
  cat <<EOF
  3. Create access profiles with /netbird profiles, and add people with /netbird users.

Useful commands (in this directory):
  Logs:     docker logs -f ${CONTAINER}
  Upgrade:  set the new version in docker-compose.yml (image: ...:X.Y.Z), then
            ${DOCKER_COMPOSE} pull && ${DOCKER_COMPOSE} up -d --force-recreate
  CLI:      ${DOCKER_COMPOSE} exec app netbird-jita help

==========================================
EOF
}

main() {
  check_dependencies
  check_existing
  configure_slack
  configure_netbird
  configure_options
  configure_owner
  render_files
  start_bot
  show_results
}

main "$@"
