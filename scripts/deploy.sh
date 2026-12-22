#!/usr/bin/env bash
# Fanspot production deploy pipeline.
#
# Two entry points:
#   scripts/deploy.sh <owner/repo> <sha> <ref>   # GitHub push webhook (/api/deploy)
#   scripts/deploy.sh --poll                     # cron safety net (both repos)
#
# It fetches the prod branches (main/master) from both mirrors, checks out the
# pushed commit, builds beside the running build (.next-build), swaps the two
# and restarts the pm2 `fanspot` process. When anything fails, the previous
# commit, dependencies and build are put back, so the site keeps serving. The
# poll then leaves that commit alone for 6 hours; to retry sooner, redeliver
# the webhook or delete .deploy/failed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATE_DIR="$ROOT/.deploy"
LOG="$STATE_DIR/deploy.log"
LOCK="$STATE_DIR/deploy.lock"
PM2_HOME="${PM2_HOME:-/home/kc-llm/.pm2}"
NPM="${DEPLOY_NPM:-/usr/bin/npm}"
PM2="${DEPLOY_PM2:-/usr/bin/pm2}"

PERSONAL_REPO="rpr93-dev/Fanspot"
KHANNA_REPO="Khanna-Consulting/Fanspot"
PERSONAL_URL="git@github.com:rpr93-dev/Fanspot.git"
KHANNA_URL="git@github.com:Khanna-Consulting/Fanspot.git"
SSH_DIR="${HOME:-/home/kc-llm}/.ssh"
PERSONAL_KEY="$SSH_DIR/fanspot_deploy_personal"
KHANNA_KEY="$SSH_DIR/fanspot_deploy_khanna"

mkdir -p "$STATE_DIR"
exec 9>"$LOCK"
if ! flock -n 9; then
  printf '[%s] another deploy is already running; skipping\n' "$(date -u +%FT%TZ)" >>"$LOG"
  exit 0
fi

log() { printf '[%s] %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$LOG"; }

git_ssh() { # url key -- git args...
  local url="$1" key="$2"; shift 2
  GIT_SSH_COMMAND="ssh -i $key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o BatchMode=yes" \
    git -C "$ROOT" "$@"
}

fetch_repo() { # name url key
  local name="$1" url="$2" key="$3"
  log "fetch $name"
  git_ssh "$url" "$key" fetch --no-tags --prune "$url" \
    "+refs/heads/main:refs/remotes/deploy-$name/main" \
    "+refs/heads/master:refs/remotes/deploy-$name/master"
}

prod_refs() {
  local r
  for r in deploy-personal/main deploy-personal/master deploy-khanna/main deploy-khanna/master; do
    git -C "$ROOT" rev-parse --verify -q "refs/remotes/$r" || true
  done | sort -u
}

newest_ref() {
  local sha
  prod_refs | while read -r sha; do
    [ -n "$sha" ] || continue
    printf '%s %s\n' "$(git -C "$ROOT" show -s --format=%ct "$sha")" "$sha"
  done | sort -rn | head -1 | awk '{print $2}'
}

MODE="webhook"
if [ "${1:-}" = "--poll" ]; then MODE="poll"; shift; fi

TARGET=""
if [ "$MODE" = "poll" ]; then
  fetch_repo personal "$PERSONAL_URL" "$PERSONAL_KEY" || log "personal fetch failed"
  fetch_repo khanna "$KHANNA_URL" "$KHANNA_KEY" || log "khanna fetch failed"
  TARGET="$(newest_ref)"
else
  REPO="${1:-}"; SHA="${2:-}"; REF="${3:-}"
  case "$REPO" in
    "$PERSONAL_REPO") fetch_repo personal "$PERSONAL_URL" "$PERSONAL_KEY" ;;
    "$KHANNA_REPO")   fetch_repo khanna "$KHANNA_URL" "$KHANNA_KEY" ;;
    *) log "unknown repo: $REPO"; exit 1 ;;
  esac
  case "$REF" in
    refs/heads/main|refs/heads/master) ;;
    *) log "ignoring non-prod ref: $REF"; exit 0 ;;
  esac
  if [ -n "$SHA" ] && git -C "$ROOT" cat-file -e "${SHA}^{commit}" 2>/dev/null; then
    TARGET="$SHA"
  else
    log "pushed sha ${SHA:-<empty>} not found after fetch; using newest prod ref"
    TARGET="$(newest_ref)"
  fi
fi

if [ -z "$TARGET" ]; then log "no prod commit found"; exit 0; fi
if ! git -C "$ROOT" cat-file -e "${TARGET}^{commit}" 2>/dev/null; then log "target $TARGET not present"; exit 1; fi

CURRENT="$(git -C "$ROOT" rev-parse HEAD)"
DEPLOYED_FILE="$STATE_DIR/deployed"
DEPLOYED="$(cat "$DEPLOYED_FILE" 2>/dev/null || true)"
if [ "$TARGET" = "$CURRENT" ] && [ "$TARGET" = "$DEPLOYED" ]; then
  log "already deployed at $TARGET"
  exit 0
fi
if [ "$TARGET" = "$CURRENT" ]; then
  log "code already at $TARGET but the running build is ${DEPLOYED:-unknown}; rebuilding"
fi

FAILED_FILE="$STATE_DIR/failed"
if [ "$MODE" = "poll" ] && [ "$TARGET" = "$(cat "$FAILED_FILE" 2>/dev/null || true)" ] \
   && [ -n "$(find "$FAILED_FILE" -mmin -360)" ]; then
  log "skipping $TARGET: it failed less than 6 hours ago"
  exit 0
fi

# Every build rewrites this generated file; it must not count as a local edit.
reset_generated() { git -C "$ROOT" checkout -q -- next-env.d.ts 2>/dev/null || true; }
reset_generated
if [ -n "$(git -C "$ROOT" status --porcelain --untracked-files=no)" ]; then
  log "tracked working tree is dirty; refusing to deploy"
  git -C "$ROOT" status --porcelain --untracked-files=no >>"$LOG"
  exit 1
fi

PREV="$CURRENT"
MOVED_BRANCH=0
if git -C "$ROOT" merge-base --is-ancestor "$CURRENT" "$TARGET"; then
  if ! git -C "$ROOT" rev-parse --verify -q main >/dev/null || git -C "$ROOT" merge-base --is-ancestor main "$TARGET"; then
    git -C "$ROOT" checkout -q -B main "$TARGET"
    MOVED_BRANCH=1
  else
    git -C "$ROOT" checkout -q --detach "$TARGET"
  fi
else
  log "non-fast-forward: deploying $TARGET detached (local main untouched)"
  git -C "$ROOT" checkout -q --detach "$TARGET"
fi

build() { # dist-dir
  ( cd "$ROOT" && rm -rf "$1" && NEXT_DIST_DIR="$1" NEXT_TELEMETRY_DISABLED=1 "$NPM" run build )
}
restart() { PM2_HOME="$PM2_HOME" "$PM2" restart fanspot --update-env; }

MODULES_PREV="$STATE_DIR/node_modules.prev"
rm -rf "$ROOT/.next-prev"

roll_back() { # reason
  log "$1 for $TARGET; rolling back to $PREV"
  printf '%s\n' "$TARGET" >"$FAILED_FILE"
  reset_generated
  if [ "$MOVED_BRANCH" = 1 ]; then
    git -C "$ROOT" checkout -q -B main "$PREV"
  else
    git -C "$ROOT" checkout -q --detach "$PREV"
  fi
  if [ -d "$MODULES_PREV" ]; then
    rm -rf "$ROOT/node_modules"
    mv "$MODULES_PREV" "$ROOT/node_modules"
  fi
  if [ -d "$ROOT/.next-prev" ]; then
    rm -rf "$ROOT/.next"
    mv "$ROOT/.next-prev" "$ROOT/.next"
  fi
  rm -rf "$ROOT/.next-build"
  if [ -f "$ROOT/.next/BUILD_ID" ]; then
    restore_venv
    log "previous build kept"
  else
    # No earlier build to fall back on (a first deploy, or a commit too old to
    # know NEXT_DIST_DIR built over it).
    log "no previous build on disk; rebuilding $PREV"
    if build .next >>"$LOG" 2>&1; then
      log "rollback build ok"
      printf '%s\n' "$PREV" >"$DEPLOYED_FILE"
    else
      log "rollback build FAILED; site may be down"
    fi
    reset_generated
    restore_venv
  fi
  # The app loads some files on demand, so start it again on the restored ones.
  restart >>"$LOG" 2>&1 || log "pm2 restart failed during rollback"
  exit 1
}

# Turbopack chokes on prop-model/.venv, so it moves outside the tree for the build.
VENV="$ROOT/prop-model/.venv"
VENV_TMP="/tmp/fanspot-deploy-venv.$$"
VENV_MOVED=0
restore_venv() {
  if [ "$VENV_MOVED" = 1 ] && [ -d "$VENV_TMP" ]; then
    rm -rf "$VENV"
    mv "$VENV_TMP" "$VENV"
    VENV_MOVED=0
  fi
}
trap restore_venv EXIT

# A backup still on disk means a deploy was cut off halfway through this step.
if [ -d "$MODULES_PREV" ] || ! git -C "$ROOT" diff --quiet "$PREV" "$TARGET" -- package.json package-lock.json; then
  log "package files changed; npm ci"
  # Hard links: instant, and npm replaces files rather than writing into them.
  if [ -d "$ROOT/node_modules" ] && [ ! -d "$MODULES_PREV" ]; then cp -al "$ROOT/node_modules" "$MODULES_PREV"; fi
  ( cd "$ROOT" && "$NPM" ci --no-audit --no-fund ) >>"$LOG" 2>&1 || roll_back "npm ci FAILED"
fi

# V6 (the standard prop model) imports nflreadpy/polars/lightgbm, which only
# exist in prop-model/.venv when requirements.txt was installed there. Deploy
# used to skip that, so every V6 request died with ModuleNotFoundError.
# Install when requirements.txt changed *or* when a V6 dependency is missing:
# the rollout that introduced those deps shipped before this step existed, so a
# diff-only check would never repair the already-broken venv.
if [ -x "$ROOT/prop-model/.venv/bin/pip" ] && { \
     ! git -C "$ROOT" diff --quiet "$PREV" "$TARGET" -- prop-model/requirements.txt || \
     ! "$ROOT/prop-model/.venv/bin/python" -c "import nflreadpy, lightgbm, polars, pyarrow, sklearn" >/dev/null 2>&1; }; then
  log "prop-model .venv is missing V6 deps; installing requirements"
  ( cd "$ROOT/prop-model" && .venv/bin/pip install --disable-pip-version-check -q -r requirements.txt ) >>"$LOG" 2>&1 \
    || log "WARNING: prop-model pip install failed (V3 unaffected; V6 rows will refuse)"
fi

# Frozen V6 models are tracked in git (the rest of cache/ is ignored). Without
# them every V6 row refuses with NO_FROZEN_MODEL.
if ! ls "$ROOT"/prop-model/cache/v6/models/*.pkl >/dev/null 2>&1; then
  log "WARNING: no frozen V6 models under prop-model/cache/v6/models"
fi

if [ -d "$VENV" ]; then mv "$VENV" "$VENV_TMP"; VENV_MOVED=1; fi

# The old build's generated types name the old pages and would fail the type
# check when a page was removed; the running server never reads them.
rm -rf "$ROOT/.next/types"
build .next-build >>"$LOG" 2>&1 || roll_back "build FAILED"
restore_venv
# Missing only when the target is too old to know NEXT_DIST_DIR: it built in .next.
if [ -d "$ROOT/.next-build" ]; then
  if [ -d "$ROOT/.next" ]; then mv "$ROOT/.next" "$ROOT/.next-prev"; fi
  mv "$ROOT/.next-build" "$ROOT/.next"
fi

log "build ok; restarting pm2"
restart >>"$LOG" 2>&1 || roll_back "pm2 restart FAILED"
printf '%s\n' "$TARGET" >"$DEPLOYED_FILE"
rm -rf "$FAILED_FILE" "$MODULES_PREV" "$ROOT/.next-prev"
reset_generated
log "deployed $TARGET (prev $PREV)"

# The first V6 request would download ~100 MB of nflreadpy sources inside the
# route's 170 s timeout; warm them in the background instead of blocking deploy.
if [ -x "$ROOT/prop-model/.venv/bin/python" ]; then
  ( cd "$ROOT/prop-model" && nohup .venv/bin/python -m propmodel.cli --warm-v6-sources \
      --cache-dir "$ROOT/prop-model/cache" >>"$STATE_DIR/v6-warm.log" 2>&1 & ) \
    || log "WARNING: could not start the V6 source warm-up"
fi
