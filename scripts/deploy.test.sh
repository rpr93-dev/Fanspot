#!/usr/bin/env bash
# Runs scripts/deploy.sh in a throwaway repo with stubbed npm and pm2 and a local
# "GitHub". Touches nothing outside its temp directory: bash scripts/deploy.test.sh
set -euo pipefail
SCRIPT="$(cd "$(dirname "$0")" && pwd)/deploy.sh"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
export HOME="$T/home" GIT_CONFIG_NOSYSTEM=1 PM2_HOME="$T/pm2home" STUB="$T"
export DEPLOY_NPM="$T/npm" DEPLOY_PM2="$T/pm2"
mkdir -p "$HOME"
git config --global user.email t@example.com; git config --global user.name t
git config --global init.defaultBranch main; git config --global advice.detachedHead false
for r in rpr93-dev Khanna-Consulting; do
  git config --global --add "url.$T/origin.insteadOf" "git@github.com:$r/Fanspot.git"
done

cat >"$T/npm" <<'S'
#!/usr/bin/env bash
if [ "$1" = ci ]; then
  rm -rf node_modules; mkdir node_modules; cp package.json node_modules/installed
  ! grep -q bad-install package.json
else
  echo build >>"$STUB/calls"
  # The live build must survive for as long as the new one is being made.
  [ "$NEXT_DIST_DIR" = .next ] || cat .next/BUILD_ID >>"$STUB/live-during-build" 2>/dev/null
  mkdir -p "$NEXT_DIST_DIR/types"; echo generated >>next-env.d.ts
  grep -q bad-build app && exit 1
  cat app >"$NEXT_DIST_DIR/BUILD_ID"
fi
S
cat >"$T/pm2" <<'S'
#!/usr/bin/env bash
echo "restart $(cat .next/BUILD_ID 2>/dev/null || cat "$STUB/site/.next/BUILD_ID")" >>"$STUB/calls"
[ ! -e "$STUB/pm2-broken" ]
S
chmod +x "$T/npm" "$T/pm2"

git init -q "$T/origin"; cd "$T/origin"
mkdir scripts; cp "$SCRIPT" scripts/deploy.sh
echo v1 >app; echo '{"v":1}' >package.json; echo env >next-env.d.ts
printf '.next/\n.next-build/\n.next-prev/\n.deploy/\nnode_modules/\nprop-model/.venv\n' >.gitignore
git add -A; GIT_COMMITTER_DATE="2026-01-01T00:00:00Z" git commit -qm v1; git branch master
git clone -q "$T/origin" "$T/site"
cd "$T/site"; mkdir -p .next node_modules .deploy prop-model/.venv
echo v1 >.next/BUILD_ID; cp package.json node_modules/installed; git rev-parse HEAD >.deploy/deployed
V1="$(git rev-parse HEAD)"

commit() { ( cd "$T/origin"; echo "$1" >app; [ -z "${2:-}" ] || echo "$2" >package.json; git commit -qam "$1"; git rev-parse HEAD ); }
deploy() { : >"$T/calls"; : >"$T/live-during-build"; bash "$T/site/scripts/deploy.sh" "$@" >/dev/null 2>&1; }
check() { # what expected actual
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: expected [$2], got [$3]"; exit 1; fi
}
state() { echo "$(cat app)/$(cat .next/BUILD_ID)/$(cat node_modules/installed)/$(git status --porcelain -uno | wc -l)"; }
clean() { check "$1: nothing left over" "" "$(ls -d .next-build .next-prev .deploy/node_modules.prev 2>/dev/null || true)"
          check "$1: venv is back" yes "$([ -d prop-model/.venv ] && echo yes)"; }

BAD="$(commit bad-build)"
deploy --poll && rc=0 || rc=$?
check "bad build: exits 1" 1 "$rc"
check "bad build: old build served throughout" v1 "$(cat "$T/live-during-build")"
check "bad build: rolled back" 'v1/v1/{"v":1}/0' "$(state)"
check "bad build: built once, restarted on the old build" "build restart v1" "$(xargs <"$T/calls")"
check "bad build: deployed unchanged" "$V1" "$(cat .deploy/deployed)"
clean "bad build"
deploy --poll
check "poll: skips the known-bad commit" "" "$(cat "$T/calls")"
deploy rpr93-dev/Fanspot "$BAD" refs/heads/main || true
check "webhook: tries it again" "build restart v1" "$(xargs <"$T/calls")"
touch -d '7 hours ago' .deploy/failed; deploy --poll || true
check "poll: tries again after 6 hours" "build restart v1" "$(xargs <"$T/calls")"

V2="$(commit v2 '{"v":2}')"
deploy --poll
check "good commit after a bad one" 'v2/v2/{"v":2}/0' "$(state)"
check "good commit: restarted on the new build" "build restart v2" "$(xargs <"$T/calls")"
check "good commit: recorded" "$V2 main" "$(cat .deploy/deployed) $(git branch --show-current)"
check "good commit: failure forgotten" no "$([ -e .deploy/failed ] && echo yes || echo no)"
clean "good commit"
deploy --poll
check "poll: nothing to do" "" "$(cat "$T/calls")"

commit v3 '{"v":"bad-install"}' >/dev/null
deploy --poll || true
check "npm ci fails: code, build and dependencies restored" 'v2/v2/{"v":2}/0' "$(state)"
clean "npm ci fails"

commit bad-build '{"v":4}' >/dev/null
deploy --poll || true
check "build fails after npm ci: dependencies restored" 'v2/v2/{"v":2}/0' "$(state)"

commit v5 '{"v":5}' >/dev/null
touch "$T/pm2-broken"; deploy --poll || true; rm "$T/pm2-broken"
check "restart fails: old build restored" 'v2/v2/{"v":2}/0' "$(state)"
clean "restart fails"

commit bad-build >/dev/null; rm -rf .next
deploy --poll || true
check "no old build on disk: previous commit is rebuilt" 'v2/v2/{"v":2}/0' "$(state)"

# Power cut during npm ci: code already moved, dependencies half replaced.
git checkout -q -B main "$(commit v6 '{"v":6}' >/dev/null; git fetch -q origin; git rev-parse origin/main)"
cp -r node_modules .deploy/node_modules.prev; rm node_modules/installed
deploy --poll
check "interrupted npm ci: finished on the next poll" 'v6/v6/{"v":6}/0' "$(state)"
clean "interrupted npm ci"
echo "all passed"
