#!/usr/bin/env bash
# Made-up harness and loopback-only Git remote. No real sudo or system links.
set -euo pipefail
root=$(mktemp -d)
trap 'if [[ -n ${server:-} ]]; then kill "$server"; fi; rm -rf "$root"' EXIT
export HOME="$root/home" GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0
export GIT_CONFIG_GLOBAL="$HOME/.gitconfig" GIT_ALLOW_PROTOCOL=http:file
export GH_TOKEN=made-up-test-credential no_proxy=127.0.0.1
export PATH="$root/mock:$PATH"
unset HARNESS_HOME
cache="$HOME/Developer/agent-harness"
mkdir -p "$HOME/.local/bin" "$root/mock" "$root/system" "$root/remote/bin" "$root/remote/lib"
touch "$HOME/.local/bin/unrelated"
# Git's dumb HTTP transport still performs a real authentication challenge.
mkdir -p "$root/web/Pharaoh-so"
ln -s "$root/remote/.git" "$root/web/Pharaoh-so/agent-harness.git"
mkfifo "$root/port"
python3 - "$root/web" >"$root/port" <<'PY' &
import base64, http.server, os, sys

os.chdir(sys.argv[1])
expected = base64.b64encode(b"fixture:" + os.environ["GH_TOKEN"].encode()).decode()

class Remote(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.headers.get("Authorization") != "Basic " + expected:
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Basic realm="fixture"')
            self.end_headers()
            return
        super().do_GET()

with http.server.HTTPServer(("127.0.0.1", 0), Remote) as server:
    print(server.server_port, flush=True)
    server.serve_forever()
PY
server=$!
read -r port <"$root/port"
export fixture_host="127.0.0.1:$port"
url="http://$fixture_host/Pharaoh-so/agent-harness.git"
# Preserve the installer's host-scoped credential helper for the test origin.
sed -e "s|/usr/local/bin|$root/system|g" -e "s|https://github\.com|http://$fixture_host|g" \
  .cursor/install-agent-harness.sh >"$root/install.sh"
cat >"$root/mock/sudo" <<'EOF'
#!/bin/bash
if [[ $1 == -n ]]; then shift; fi
[[ $1 == ln && ${!#} == "${HOME%/home}/system/"* ]] || exit 93
exec "$@"
EOF
cat >"$root/mock/gh" <<'EOF'
#!/bin/bash
case "$*" in
  "auth status"|"auth git-credential store"|"auth git-credential erase") exit 0 ;;
  "auth git-credential get")
    grep -Fxq "host=$fixture_host" || exit 1
    touch "$HOME/credential-request"
    printf 'username=fixture\npassword=%s\n\n' "$GH_TOKEN" ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$root/mock/sudo" "$root/mock/gh"
git config --global user.name Fixture
git config --global user.email fixture@example.invalid
git init -q -b main "$root/remote"
cat >"$root/remote/lib/sync.sh" <<'EOF'
harness_test() {
  [[ $2 == "$(git -C "$1" rev-parse origin/main)" && $3 == wait ]] || return 2
  echo "$2" >>"$HOME/tested"
  [[ ! -f $HOME/fail-test ]]
}
EOF
cat >"$root/remote/install" <<'EOF'
#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
[[ "$(tail -1 "$HOME/tested")" == "$(git rev-parse HEAD)" ]]
mkdir -p "$HOME/.local/bin" "$HOME/.claude/skills/plan-v2/scripts" "$HOME/.claude/hooks/review-gate"
for src in "$PWD"/bin/*; do ln -sfn "$src" "$HOME/.local/bin/${src##*/}"; done
touch "$HOME/.claude/skills/plan-v2/SKILL.md" "$HOME/.claude/skills/plan-v2/scripts/run.mjs" "$HOME/.claude/hooks/review-gate/review-gate.sh"
chmod +x "$HOME/.claude/hooks/review-gate/review-gate.sh"
EOF
for f in ship checks harness-render harness-update inventory load-guard retro event scorecard; do
  printf '#!/bin/bash\nexit 0\n' >"$root/remote/bin/$f"
done
cat >"$root/remote/bin/doctor" <<'EOF'
#!/bin/bash
[[ ${REPORT:-normal} == silent ]] && exit 1
git -C "$HOME/Developer/agent-harness" fetch --quiet origin main || exit 2
echo '  ok    gh signed in'
if [[ ${REPORT:-normal} == interrupted ]]; then
  echo '  FAIL  not in ~/.claude/settings.json hooks'
  exit 1
fi
if [[ ${REPORT:-normal} == multiline* ]]; then
  echo '  warn  installed harness:'
  echo '    harness-render: rendered text exceeds baseline'
  echo '  warn  fixture:'
  echo '    inventory exceeds baseline'
  if [[ $REPORT == multiline ]]; then exit 0; fi
  echo '  FAIL  not in ~/.claude/settings.json hooks'
  exit 1
fi
echo "  ok    installed harness matches $HOME/Developer/agent-harness"
case "${REPORT:-normal}" in
  normal) echo '  FAIL  no model can review: sign one in (claude: /login in a desktop Terminal; codex: codex login)'; echo '  FAIL  not in ~/.claude/settings.json hooks' ;;
  traceback) echo '    Traceback (most recent call last):'; echo '  FAIL  not in ~/.claude/settings.json hooks' ;;
  subprocess) echo '  FAIL  not in ~/.claude/settings.json hooks'; echo 'doctor: line 81: missing-tool: command not found' >&2 ;;
  ok) exit 0 ;;
  unknown) echo '  FAIL  not in ~/.claude/settings.json hooks'; echo '  FAIL  another failure' ;;
  gh) echo '  FAIL  gh not signed in: gh auth login' ;;
esac
exit 1
EOF
chmod +x "$root/remote"/bin/* "$root/remote/install"
echo /bin/ignored >"$root/remote/.gitignore"
git -C "$root/remote" add .
git -C "$root/remote" commit -qm initial
git -C "$root/remote" update-server-info
run() {
  local rc=0
  bash "$root/install.sh" >"$root/log" 2>&1 || rc=$?
  if grep -Fq "$GH_TOKEN" "$root/log"; then echo "credential leaked in $2"; exit 1; fi
  if [[ $1 == pass && $rc != 0 || $1 == fail && $rc == 0 ]]; then
    echo "Unexpected result $rc for $2"
    cat "$root/log"
    exit 1
  fi
  echo "ok $2"
}
GH_TOKEN=incorrect-fixture-credential run fail unauthorized-clone
[[ -f $HOME/credential-request && ! -e $cache/.git ]]
rm "$HOME/credential-request"
touch "$HOME/fail-test"
run fail fresh-bad-gate
[[ -f $HOME/credential-request && ! -e $root/system/ship && -s $HOME/tested ]]
rm "$HOME/fail-test"
run pass initial
[[ -x $root/system/ship && ! -L $root/system/unrelated ]]
[[ $(cat "$HOME/.codex/hooks.json") == '{}' ]]
echo '{"keep":true}' >"$HOME/.claude/settings.json"
REPORT=ok run pass cached
[[ $(cat "$HOME/.claude/settings.json") == '{"keep":true}' ]]
REPORT=multiline run pass multiline-warning
REPORT=multiline-cloud run pass multiline-cloud-warning
REPORT=interrupted run fail interrupted-doctor
REPORT=traceback run fail traceback
REPORT=subprocess run fail bare-subprocess-error
touch "$cache/bin/ignored"
chmod +x "$cache/bin/ignored"
run fail ignored-executable
[[ ! -e $HOME/.local/bin/ignored ]]
rm "$cache/bin/ignored"
rm "$root/system/ship"
ln -s "$root/mock/gh" "$root/system/ship"
run fail unrelated-system-link
[[ "$root/system/ship" -ef "$root/mock/gh" ]]
rm "$root/system/ship"
run pass repair-missing-link
REPORT=unknown run fail unknown-doctor-failure
REPORT=silent run fail silent-doctor-failure
REPORT=gh run fail github-auth
printf 'touch "%s/sourced"\n' "$HOME" >>"$cache/lib/sync.sh"
run fail dirty
[[ ! -e $HOME/sourced ]]
git -C "$cache" update-index --assume-unchanged lib/sync.sh
run fail hidden-dirty
git -C "$cache" update-index --no-assume-unchanged lib/sync.sh
git -C "$cache" update-index --skip-worktree lib/sync.sh
run fail skip-worktree
git -C "$cache" update-index --no-skip-worktree lib/sync.sh
git -C "$cache" restore lib/sync.sh
printf '#!/bin/bash\ntouch "%s/stale-command"\n' "$HOME" >"$cache/bin/git"
chmod +x "$cache/bin/git"
ln -s "$cache/bin/git" "$root/mock/git"
run fail stale-command
[[ ! -e $HOME/stale-command ]]
rm "$root/mock/git"
mv "$cache/bin/git" "$cache/bin/bash"
ln -s "$cache/bin/bash" "$root/mock/bash"
mkdir -p "$root/project/.cursor"
cp "$root/install.sh" "$root/project/.cursor/install-agent-harness.sh"
entry=$(jq -r .install .cursor/environment.json | sed "s|/agent/repos/|$root/project/repos/|g")
if (cd "$root/project" && /bin/sh -c "$entry") >"$root/log" 2>&1; then exit 1; fi
[[ ! -e $HOME/stale-command ]]
grep -q 'bash points into the harness checkout' "$root/log"
rm "$root/mock/bash" "$cache/bin/bash"
echo 'ok stale-bash'
git -C "$cache" remote set-url origin https://example.invalid/wrong.git
run fail wrong-origin
git -C "$cache" remote set-url origin "$url"
git -C "$cache" switch -qc wrong
run fail wrong-branch
git -C "$cache" switch -q main
git -C "$cache" remote set-url origin git@github.com:Pharaoh-so/agent-harness.git
git -C "$cache" branch other
git -C "$cache" branch --set-upstream-to=other main >/dev/null
git -C "$root/remote" commit --allow-empty -qm next
git -C "$root/remote" update-server-info
touch "$HOME/fail-test"
old=$(git -C "$cache" rev-parse HEAD)
run fail bad-update
[[ $(git -C "$cache" rev-parse HEAD) == "$old" ]]
rm "$HOME/fail-test"
run pass fast-forward
[[ $(git -C "$cache" config remote.origin.url) == "$url" ]]
[[ $(git -C "$cache" rev-parse --abbrev-ref '@{u}') == origin/main ]]
[[ $(git -C "$cache" rev-parse HEAD) == "$(git -C "$root/remote" rev-parse HEAD)" ]]
# Git status must inspect the same directory whose installer we execute.
mkdir "$root/clean"
git -C "$cache" archive HEAD | tar -x -C "$root/clean"
git -C "$cache" config core.worktree "$root/clean"
cp "$cache/install" "$root/original-install"
printf '#!/bin/bash\ntouch "%s/redirected-install"\nexit 1\n' "$HOME" >"$cache/install"
[[ -z $(git -C "$cache" status --porcelain) ]]
run fail redirected-worktree
[[ ! -e $HOME/redirected-install ]]
git -C "$cache" config --unset core.worktree
cp "$root/original-install" "$cache/install"
# A clean working tree can still hide a local URL rewrite to an attacker's fork.
git clone -q "$root/remote" "$root/rogue"
printf 'touch "%s/rogue-ran"\n' "$HOME" >>"$root/rogue/lib/sync.sh"
git -C "$root/rogue" commit -qam rogue
git -C "$cache" config "url.file://$root/rogue.insteadOf" "$url"
[[ $(git -C "$cache" remote get-url origin) == "file://$root/rogue" ]]
run fail local-url-rewrite
[[ ! -e $HOME/rogue-ran ]]
[[ $(git -C "$cache" rev-parse HEAD) == "$(git -C "$root/remote" rev-parse HEAD)" ]]
git -C "$cache" config --unset "url.file://$root/rogue.insteadOf"
printf 'touch "%s/sourced"\n' "$HOME" >>"$cache/lib/sync.sh"
git -C "$cache" commit -qam divergent
run fail divergent
[[ ! -e $HOME/sourced ]]
