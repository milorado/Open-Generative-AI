#!/usr/bin/env bash
# Deploy TomaClip to the VPS. Run from the Mac, from anywhere in the repo:
#
#   deploy/deploy.sh --dry-run    print every step, touch nothing (local or remote)
#   deploy/deploy.sh              sync code, build the image on the VPS, restart
#   deploy/deploy.sh --local-build  build the image on this Mac (linux/amd64)
#                                 and ship it, so the VPS's RAM isn't used to build
#   deploy/deploy.sh --rollback   restart on the image from before the last deploy
#
# What a deploy does:
#   1. Checks on the VPS that /opt/fal-studio/.env exists and has non-empty
#      STUDIO_PASSWORD (12+ chars) and FAL_KEY; refuses otherwise. Values are
#      never printed.
#   2. rsyncs the repo to /opt/fal-studio, minus deploy/rsync-exclude.txt
#      (node_modules, .next, data/, every .env*, .git). --delete removes stale
#      code files, but never the excluded .env and data/ on the server.
#   3. Tags the running image fal-studio:previous, then on the VPS:
#      docker compose build && docker compose up -d
#      (--local-build: docker buildx build --platform linux/amd64 here, then
#      docker save | gzip | ssh docker load, and docker compose up -d --no-build)
#   4. Waits for http://127.0.0.1:3100/api/health on the VPS to answer.
#
# rsync uses -rlpt (not -a) so files land owned by root on the server instead
# of the Mac's uid 501.
#
# Overrides: DEPLOY_HOST (root@129.121.77.181), DEPLOY_SSH_KEY
# (~/.ssh/id_ed25519_vps), DEPLOY_DIR (/opt/fal-studio). With --local-build,
# NEXT_PUBLIC_STUDIO_NAME and NEXT_PUBLIC_BYTEPLUS_MODELS come from this shell
# (defaults "TomaClip" and off), since the server's .env is not read for the build.

set -euo pipefail

HOST="${DEPLOY_HOST:-root@129.121.77.181}"
SSH_KEY="${DEPLOY_SSH_KEY:-$HOME/.ssh/id_ed25519_vps}"
REMOTE_DIR="${DEPLOY_DIR:-/opt/fal-studio}"
HEALTH_URL="http://127.0.0.1:3100/api/health"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXCLUDES="$REPO_ROOT/deploy/rsync-exclude.txt"

DRY_RUN=0
MODE=deploy
LOCAL_BUILD=0
for arg in "$@"; do
    case "$arg" in
        --dry-run|-n) DRY_RUN=1 ;;
        --rollback) MODE=rollback ;;
        --local-build) LOCAL_BUILD=1 ;;
        -h|--help) sed -n '2,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "Unknown option: $arg (try --help)" >&2; exit 2 ;;
    esac
done

SSH_OPTS=(-i "$SSH_KEY" -o BatchMode=yes -o ConnectTimeout=15 -o ServerAliveInterval=30)

say() { printf '\n==> %s\n' "$*"; }
die() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

# Runs the bash script given on stdin on the VPS, or prints it under --dry-run.
# (Scripts come in as heredocs on stdin rather than "$(cat <<EOF)" arguments:
# macOS /bin/bash 3.2 mis-parses quotes inside heredocs in $(...).)
remote() {
    local title="$1" script
    script="$(cat)"
    say "$title"
    if [ "$DRY_RUN" = 1 ]; then
        printf '[dry-run] ssh %s bash -s <<EOF\n%s\nEOF\n' "$HOST" "$script"
        return 0
    fi
    ssh "${SSH_OPTS[@]}" "$HOST" "bash -s" <<<"$script"
}

# ---------------------------------------------------------------------------
# Local preflight
cd "$REPO_ROOT"
for f in Dockerfile docker-compose.yml package.json package-lock.json "$EXCLUDES"; do
    [ -f "$f" ] || die "missing $f (run from the fal-studio repo)"
done
[ -f "$SSH_KEY" ] || die "SSH key $SSH_KEY not found (set DEPLOY_SSH_KEY)"
command -v rsync >/dev/null || die "rsync not found"
if [ "$LOCAL_BUILD" = 1 ] && [ "$MODE" = deploy ]; then
    docker buildx version >/dev/null 2>&1 || die "--local-build needs Docker with buildx on this Mac (is Docker Desktop running?)"
fi

COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
if [ -n "$(git status --porcelain 2>/dev/null)" ]; then
    COMMIT="${COMMIT}-dirty"
    echo "Note: the working tree has uncommitted changes; they will be deployed (version ${COMMIT})."
fi
[[ "$COMMIT" =~ ^[A-Za-z0-9._-]+$ ]] || COMMIT=unknown

echo "fal-studio ${MODE}: ${HOST}:${REMOTE_DIR} (version ${COMMIT})$([ "$DRY_RUN" = 1 ] && echo ' [DRY RUN: nothing will be changed]')"

# Shared remote snippet: wait for the health endpoint, show logs on failure.
read -r -d '' WAIT_HEALTH <<EOF || true
for i in \$(seq 1 60); do
    # Healthy, and (after a build) answering with the version just built.
    if curl -fsS --max-time 5 "${HEALTH_URL}" >/tmp/fal-studio-health.json 2>/dev/null \
        && { [ -z "\${EXPECT_VERSION:-}" ] || grep -q "+\${EXPECT_VERSION}\"" /tmp/fal-studio-health.json; }; then
        echo "healthy: \$(cat /tmp/fal-studio-health.json)"; rm -f /tmp/fal-studio-health.json
        docker compose ps
        exit 0
    fi
    sleep 3
done
echo "fal-studio did not become healthy within 3 minutes. Last log lines:" >&2
docker compose logs --tail 60 fal-studio >&2 || true
echo "Roll back with: deploy/deploy.sh --rollback" >&2
exit 1
EOF

# ---------------------------------------------------------------------------
if [ "$MODE" = rollback ]; then
    remote "Rolling back to fal-studio:previous" <<EOF
set -euo pipefail
cd "${REMOTE_DIR}"
docker image inspect fal-studio:previous >/dev/null 2>&1 || { echo "No fal-studio:previous image to roll back to." >&2; exit 1; }
docker image tag fal-studio:latest fal-studio:rolled-back 2>/dev/null || true
docker image tag fal-studio:previous fal-studio:latest
docker compose up -d --no-build
${WAIT_HEALTH}
EOF
    say "Rolled back. The code in ${REMOTE_DIR} is still the newer version; the next deploy rebuilds from it."
    exit 0
fi

# ---------------------------------------------------------------------------
# 1. Remote preflight: refuse to deploy without the secrets the app needs.
remote "Checking ${REMOTE_DIR}/.env on the VPS" <<EOF
set -euo pipefail
command -v docker >/dev/null || { echo "docker is not installed on the VPS" >&2; exit 1; }
docker compose version >/dev/null || { echo "docker compose plugin missing on the VPS" >&2; exit 1; }
ENV_FILE="${REMOTE_DIR}/.env"
if [ ! -f "\$ENV_FILE" ]; then
    echo "REFUSING: \$ENV_FILE does not exist. Create it first (DEPLOY.md step 3)." >&2
    exit 1
fi
# Value of KEY from the .env without sourcing it (last assignment wins,
# surrounding quotes stripped). Only lengths are ever printed.
envval() {
    sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}\$1[[:space:]]*=//p" "\$ENV_FILE" | tail -n 1 \\
        | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*\$//' -e 's/^"\(.*\)"\$/\1/' -e "s/^'\(.*\)'\$/\1/"
}
missing=""
for key in STUDIO_PASSWORD FAL_KEY; do
    [ -n "\$(envval "\$key")" ] || missing="\$missing \$key"
done
if [ -n "\$missing" ]; then
    echo "REFUSING: \$ENV_FILE has no value for:\$missing (DEPLOY.md step 3)." >&2
    exit 1
fi
pwlen=\$(envval STUDIO_PASSWORD | tr -d '\n' | wc -c | tr -d ' ')
if [ "\$pwlen" -lt 12 ]; then
    echo "REFUSING: STUDIO_PASSWORD is only \$pwlen characters (minimum 12; use 32 random characters, DEPLOY.md step 3)." >&2
    exit 1
fi
[ "\$pwlen" -ge 20 ] || echo "WARNING: STUDIO_PASSWORD is only \$pwlen characters; 32 random characters recommended (DEPLOY.md step 3)."
perms=\$(stat -c %a "\$ENV_FILE")
[ "\$perms" = 600 ] || [ "\$perms" = 400 ] || echo "WARNING: \$ENV_FILE is mode \$perms; run: chmod 600 \$ENV_FILE"
echo ".env OK (STUDIO_PASSWORD: \$pwlen chars, FAL_KEY: set)"
EOF

# 2. Sync the code.
say "Syncing code to ${HOST}:${REMOTE_DIR}"
RSYNC=(rsync -rlptz --delete --exclude-from="$EXCLUDES" -e "ssh ${SSH_OPTS[*]}" "$REPO_ROOT/" "$HOST:$REMOTE_DIR/")
if [ "$DRY_RUN" = 1 ]; then
    printf '[dry-run]'; printf ' %q' "${RSYNC[@]}"; printf '\n'
else
    "${RSYNC[@]}"
fi

# 3 + 4 (--local-build). Build here, ship the image, restart, wait for health.
if [ "$LOCAL_BUILD" = 1 ]; then
    remote "Preparing ${REMOTE_DIR} on the VPS" <<EOF
set -euo pipefail
cd "${REMOTE_DIR}"
if [ ! -d data ]; then
    install -d -o 1000 -g 1000 -m 750 data
    echo "created ${REMOTE_DIR}/data (owner uid 1000 = the container's node user)"
fi
owner=\$(stat -c %u data)
[ "\$owner" = 1000 ] || echo "WARNING: ${REMOTE_DIR}/data is owned by uid \$owner; the app runs as uid 1000. Fix: chown -R 1000:1000 ${REMOTE_DIR}/data"
docker compose config --quiet
if docker image inspect fal-studio:latest >/dev/null 2>&1; then
    docker image tag fal-studio:latest fal-studio:previous
    echo "tagged the current image as fal-studio:previous (for --rollback)"
fi
EOF

    BUILD=(docker buildx build --platform linux/amd64 --pull --load -t fal-studio:latest
        --build-arg "APP_COMMIT=${COMMIT}" --build-arg "NEXT_PUBLIC_STUDIO_NAME=${NEXT_PUBLIC_STUDIO_NAME:-TomaClip}"
        --build-arg "NEXT_PUBLIC_BYTEPLUS_MODELS=${NEXT_PUBLIC_BYTEPLUS_MODELS:-}"
        --build-arg "NEXT_PUBLIC_HIGGSFIELD_MODELS=${NEXT_PUBLIC_HIGGSFIELD_MODELS:-}" .)
    say "Building the image on this Mac (linux/amd64)"
    if [ "$DRY_RUN" = 1 ]; then
        printf '[dry-run]'; printf ' %q' "${BUILD[@]}"; printf '\n'
    else
        "${BUILD[@]}"
    fi

    say "Shipping the image to the VPS (docker save | gzip | docker load)"
    if [ "$DRY_RUN" = 1 ]; then
        printf '[dry-run] docker save fal-studio:latest | gzip | ssh %s "gunzip | docker load"\n' "$HOST"
    else
        docker save fal-studio:latest | gzip -1 | ssh "${SSH_OPTS[@]}" "$HOST" "gunzip | docker load"
    fi

    remote "Starting fal-studio on the VPS" <<EOF
set -euo pipefail
cd "${REMOTE_DIR}"
docker compose up -d --no-build
docker image prune -f --filter "label=org.opencontainers.image.title=fal-studio" >/dev/null || true
EXPECT_VERSION="${COMMIT}"
${WAIT_HEALTH}
EOF
    if [ "$DRY_RUN" = 1 ]; then
        say "Dry run complete: nothing was changed."
    else
        say "Deployed ${COMMIT}. Check https://tomaclip.com/api/health"
    fi
    exit 0
fi

# 3 + 4. Build, restart, wait for health.
remote "Building and starting fal-studio on the VPS" <<EOF
set -euo pipefail
cd "${REMOTE_DIR}"
if [ ! -d data ]; then
    install -d -o 1000 -g 1000 -m 750 data
    echo "created ${REMOTE_DIR}/data (owner uid 1000 = the container's node user)"
fi
owner=\$(stat -c %u data)
[ "\$owner" = 1000 ] || echo "WARNING: ${REMOTE_DIR}/data is owned by uid \$owner; the app runs as uid 1000. Fix: chown -R 1000:1000 ${REMOTE_DIR}/data"
docker compose config --quiet
if docker image inspect fal-studio:latest >/dev/null 2>&1; then
    docker image tag fal-studio:latest fal-studio:previous
    echo "tagged the current image as fal-studio:previous (for --rollback)"
fi
APP_COMMIT="${COMMIT}" docker compose build --pull
docker compose up -d
# Remove only this app's dangling images left behind by the rebuild.
docker image prune -f --filter "label=org.opencontainers.image.title=fal-studio" >/dev/null || true
EXPECT_VERSION="${COMMIT}"
${WAIT_HEALTH}
EOF

if [ "$DRY_RUN" = 1 ]; then
    say "Dry run complete: nothing was changed."
else
    say "Deployed ${COMMIT}. Check https://tomaclip.com/api/health"
fi
