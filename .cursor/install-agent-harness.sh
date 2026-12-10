#!/usr/bin/env bash
# Install the tested main revision for Grok Build, including non-login shells.
set -euo pipefail

fail() {
	echo "agent-harness install failed: $*" >&2
	exit 1
}

HARNESS_HOME="${HARNESS_HOME:-$HOME/Developer/agent-harness}"
# A previous install may have left a command pointing into a rejected checkout.
root=$(/usr/bin/readlink -f "$HARNESS_HOME") || root=$HARNESS_HOME
for bin in bash git gh jq node pnpm python3 perl sudo grep mkdir dirname rm; do
	path=$(type -P "$bin") || fail "$bin is not on PATH"
	resolved=$(/usr/bin/readlink -f "$path") || fail "cannot resolve $bin"
	[[ "$resolved" != "$root/"* ]] || fail "$bin points into the harness checkout"
done
gh auth status >/dev/null 2>&1 || fail "gh is not signed in"

url=https://github.com/Pharaoh-so/agent-harness.git
export GIT_TERMINAL_PROMPT=0 GIT_NO_REPLACE_OBJECTS=1
mkdir -p "$(dirname "$HARNESS_HOME")" "$HOME/.claude" "$HOME/.codex" "$HOME/.agents" "$HOME/.local/bin"

# Keep the cloud credential helper first. gh also supports a token-only VM.
hgit() {
	git -c core.hooksPath=/dev/null -c core.fsmonitor=false \
		-c 'credential.https://github.com.helper=!gh auth git-credential' "$@"
}
repo() { hgit -C "$HARNESS_HOME" "$@"; }

if [[ ! -e "$HARNESS_HOME" && ! -L "$HARNESS_HOME" ]]; then
	hgit clone --quiet --branch main "$url" "$HARNESS_HOME" 2>/dev/null ||
		fail "cannot clone Pharaoh-so/agent-harness. Check repositoryDependencies and GitHub access."
fi
[[ -d "$HARNESS_HOME/.git" && ! -L "$HARNESS_HOME" ]] || fail "expected a harness checkout"
origin=$(repo config --local --get-all remote.origin.url) || fail "missing origin"
case "$origin" in
	"$url") ;;
	git@github.com:Pharaoh-so/agent-harness.git) repo remote set-url origin "$url" ;;
	*) fail "unexpected harness origin" ;;
esac
[[ $(repo symbolic-ref -q HEAD) == refs/heads/main ]] || fail "expected the main branch"
check_tree() {
	entries=$(repo ls-files -v) || fail "cannot inspect index"
	if grep -Eq '^[a-zS] ' <<<"$entries"; then fail "checkout hides tracked changes"; fi
	changes=$(repo status --porcelain --untracked-files=all) || fail "cannot inspect checkout"
	[[ -z "$changes" ]] || fail "harness checkout has local changes"

	# The official installer links every bin entry, including files Git ignores.
	ignored=$(repo ls-files --others --ignored --exclude-standard -- bin) || fail "cannot inspect ignored commands"
	[[ -z "$ignored" ]] || fail "harness bin contains ignored files"
}
check_tree

repo fetch --quiet --no-tags origin refs/heads/main:refs/remotes/origin/main 2>/dev/null ||
	fail "cannot fetch agent-harness main"
target=$(repo rev-parse --verify 'refs/remotes/origin/main^{commit}')
repo merge-base --is-ancestor HEAD "$target" || fail "checkout diverged from main"
repo branch --set-upstream-to=origin/main main >/dev/null

# Use the fetched helper even when updating an older checkout. It caches passes by SHA.
sync=$(repo show "$target:lib/sync.sh") || fail "missing harness sync helper"
# shellcheck source=/dev/null
source /dev/stdin <<<"$sync"
rm -f "$HARNESS_HOME/.git/harness-tested/$target.fail"
harness_test "$HARNESS_HOME" "$target" wait ||
	fail "review-gate tests failed (see $HARNESS_HOME/.git/harness-tested/$target.log)"
repo merge --quiet --ff-only "$target" || fail "cannot fast-forward to tested commit"
[[ $(repo rev-parse HEAD) == "$target" ]] || fail "checkout moved before install"
check_tree

# The official installer wires hooks only in settings files that already exist.
for settings in "$HOME/.claude/settings.json" "$HOME/.codex/hooks.json"; do
	if [[ ! -e "$settings" && ! -L "$settings" ]]; then
		(set -C; printf '%s\n' '{}' >"$settings") || fail "cannot initialize $settings"
	fi
done
export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"
"$HARNESS_HOME/install" || fail "upstream install failed"
for cmd in ship checks doctor harness-update harness-render; do
	src="$HARNESS_HOME/bin/$cmd"
	dest="/usr/local/bin/$cmd"
	[[ -x "$src" ]] || fail "missing $cmd"
	if [[ ! -e "$dest" && ! -L "$dest" ]]; then
		sudo -n ln -s "$src" "$dest" || fail "cannot link $cmd. The cloud image needs passwordless sudo."
	fi
	[[ "$dest" -ef "$src" && $(command -v "$cmd") -ef "$src" ]] ||
		fail "$cmd resolves to another installation"
done
[[ -f "$HOME/.claude/skills/plan-v2/SKILL.md" ]] || fail "missing plan-v2"
[[ -x "$HOME/.claude/hooks/review-gate/review-gate.sh" ]] || fail "missing review gate"

# Desktop sign-ins and local review hook wiring are optional on a cloud worker.
rc=0
report=$(doctor 2>&1) || rc=$?
printf '%s\n' "$report"
[[ "$report" != *"Traceback (most recent call last):"* ]] || fail "doctor reported a traceback"
optional=0
while read -r level detail; do
	[[ "$level" == FAIL ]] || continue
	case "$detail" in
		"no model can review: sign one in ("*")"|"not in ~/.claude/settings.json hooks") ;;
		*) fail "doctor found an unexpected failure" ;;
	esac
	optional=1
done <<<"$report"
((rc == 0 || (rc == 1 && optional == 1))) || fail "doctor exited $rc"
grep -Eq '^ +ok +gh signed in$' <<<"$report" || fail "doctor did not confirm GitHub access"
grep -Eq '^ +(ok +installed harness matches |warn +installed harness:)' <<<"$report" ||
	fail "incomplete doctor report"
[[ $(repo rev-parse HEAD) == "$target" ]] || fail "doctor changed the tested revision"
echo "agent-harness install: ready at $HARNESS_HOME ($target)"
