#!/usr/bin/env bash
# Install Dan's agent harness before a cloud agent starts work.
#
# Official method (https://github.com/Pharaoh-so/agent-harness):
#   git clone git@github.com:Pharaoh-so/agent-harness.git ~/Developer/agent-harness
#   ~/Developer/agent-harness/install
#
# A later build fast-forwards with the harness's own sync (lib/sync.sh), which
# moves only to a commit whose review-gate tests passed on this machine.
# `harness-update` also runs doctor and exits 1 when Claude or Codex is not
# signed in. That is a doctor report. This script fails when the install breaks.
set -euo pipefail

HARNESS_HOME="${HARNESS_HOME:-$HOME/Developer/agent-harness}"
HARNESS_URL="git@github.com:Pharaoh-so/agent-harness.git"

fail() {
	echo "agent-harness install failed: $*" >&2
	exit 1
}

need() {
	command -v "$1" >/dev/null 2>&1 || fail "$1 is not on PATH"
}

need git
need jq
need node
need python3
need perl

mkdir -p "$(dirname "$HARNESS_HOME")"

fresh=0
if [[ ! -d "$HARNESS_HOME/.git" ]]; then
	if [[ -e "$HARNESS_HOME" ]]; then
		fail "$HARNESS_HOME exists but is not a git checkout"
	fi
	echo "agent-harness: cloning $HARNESS_URL"
	if ! git clone "$HARNESS_URL" "$HARNESS_HOME"; then
		fail "could not clone $HARNESS_URL. The cloud agent git token must be able to read Pharaoh-so/agent-harness (repositoryDependencies: github.com/Pharaoh-so/agent-harness)."
	fi
	fresh=1
else
	echo "agent-harness: checkout present at $HARNESS_HOME"
fi

# url.insteadOf can store the rewritten GitHub URL, token included, as origin.
stored=$(git -C "$HARNESS_HOME" config --get remote.origin.url || true)
case "$stored" in
	*x-access-token* | *ghp_* | *ghs_* | *github_pat_* | *://*:*@*)
		git -C "$HARNESS_HOME" remote set-url origin "$HARNESS_URL" || fail "could not reset origin to $HARNESS_URL"
		;;
esac
stored=$(git -C "$HARNESS_HOME" config --get remote.origin.url || true)
case "$stored" in
	*x-access-token* | *ghp_* | *ghs_* | *github_pat_* | *://*:*@*)
		fail "origin still contains credentials after reset"
		;;
	"")
		fail "origin URL is empty"
		;;
esac

if ! git -C "$HARNESS_HOME" rev-parse --abbrev-ref --symbolic-full-name '@{u}' >/dev/null 2>&1; then
	git -C "$HARNESS_HOME" branch --set-upstream-to=origin/main main || fail "could not set upstream to origin/main"
fi

# harness-render writes ~/.codex/AGENTS.md and does not create that directory.
# A cloud VM that has never run Codex otherwise fails the official install there.
mkdir -p "$HOME/.claude" "$HOME/.codex" "$HOME/.agents"
# The official install wires its Stop hook and hand-off nudge only into files that
# already exist (the harness tests start from `{}`). It does not create them, and
# it leaves review-gate hook wiring per machine.
if [[ ! -e "$HOME/.claude/settings.json" ]]; then
	printf '%s\n' '{}' >"$HOME/.claude/settings.json"
fi
if [[ ! -e "$HOME/.codex/hooks.json" ]]; then
	printf '%s\n' '{}' >"$HOME/.codex/hooks.json"
fi

if [[ "$fresh" -eq 0 ]]; then
	# shellcheck source=/dev/null
	source "$HARNESS_HOME/lib/sync.sh"
	SYNC_FORCE=1 harness_sync "$HARNESS_HOME" || fail "harness sync failed"
fi

echo "agent-harness: running official install"
install_status=0
"$HARNESS_HOME/install" || install_status=$?
if [[ "$install_status" -ne 0 ]]; then
	fail "official install exited $install_status"
fi

shopt -s nullglob
linked=0
for src in "$HOME/.local/bin"/*; do
	name=${src##*/}
	dest="/usr/local/bin/$name"
	if [[ -e "$dest" && ! -L "$dest" ]]; then
		fail "$dest exists and is not a symlink"
	fi
	sudo ln -sfn "$src" "$dest" || fail "could not link $name into /usr/local/bin"
	linked=$((linked + 1))
done
if [[ "$linked" -eq 0 ]]; then
	fail "official install linked no commands into $HOME/.local/bin"
fi

export PATH="/usr/local/bin:$HOME/.local/bin:$PATH"
resolved=$(readlink -f "$(command -v doctor)" 2>/dev/null || true)
if [[ "$resolved" != "$HARNESS_HOME/bin/doctor" ]]; then
	fail "doctor resolved to '${resolved:-missing}', expected $HARNESS_HOME/bin/doctor"
fi

echo "agent-harness: ready ($resolved)"
