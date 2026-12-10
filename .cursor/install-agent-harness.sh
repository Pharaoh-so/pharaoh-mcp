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
for bin in bash git gh jq node pnpm python3 perl sudo grep mkdir dirname rm mktemp; do
	path=$(type -P "$bin") || fail "$bin is not on PATH"
	resolved=$(/usr/bin/readlink -f "$path") || fail "cannot resolve $bin"
	[[ "$resolved" != "$root/"* ]] || fail "$bin points into the harness checkout"
done
gh auth status >/dev/null 2>&1 || fail "gh is not signed in"

url=https://github.com/Pharaoh-so/agent-harness.git
export GIT_TERMINAL_PROMPT=0 GIT_NO_REPLACE_OBJECTS=1
mkdir -p "$(dirname "$HARNESS_HOME")" "$HOME/.claude" "$HOME/.codex" "$HOME/.agents" "$HOME/.local/bin"

# Keep the cloud credential helper first. gh also supports a token-only VM.
# Pass the helper to doctor too. Its sync performs a separate authenticated fetch.
slot=${GIT_CONFIG_COUNT:-0}
export "GIT_CONFIG_KEY_$slot=credential.https://github.com.helper"
export "GIT_CONFIG_VALUE_$slot=!gh auth git-credential"
export GIT_CONFIG_COUNT=$((slot + 1))
hgit() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
repo() { hgit -C "$HARNESS_HOME" "$@"; }

# Start outside either checkout so Git reads only the image's credential setup.
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
hgit init --quiet --bare "$scratch"
if [[ ! -e "$HARNESS_HOME" && ! -L "$HARNESS_HOME" ]]; then
	hgit -C "$scratch" clone --quiet --branch main "$url" "$HARNESS_HOME" 2>/dev/null ||
		fail "cannot clone Pharaoh-so/agent-harness. Check repositoryDependencies and GitHub access."
fi
[[ -d "$HARNESS_HOME/.git" && ! -L "$HARNESS_HOME" && ! -L "$HARNESS_HOME/.git" ]] || fail "expected a harness checkout"
# Allow only normal clone metadata. Local Git settings can redirect both the
# files inspected by status and the network requests made by doctor.
keys=$(repo config --local --no-includes --name-only --list) || fail "cannot inspect Git configuration"
if grep -Eivq '^(core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode)|remote\.origin\.(url|fetch)|branch\..+\.(remote|merge))$' <<<"$keys"; then
	fail "unexpected harness Git configuration"
fi
[[ $(repo rev-parse --show-toplevel) -ef "$HARNESS_HOME" ]] || fail "unexpected harness worktree"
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

# Fetch in the empty repository, sharing only object storage with the cache.
# Neither the remote nor the selected commit comes from checkout-local config.
objects=$(repo rev-parse --path-format=absolute --git-path objects)
GIT_OBJECT_DIRECTORY="$objects" hgit -C "$scratch" fetch --quiet --no-tags "$url" refs/heads/main 2>/dev/null ||
	fail "cannot fetch agent-harness main"
target=$(GIT_OBJECT_DIRECTORY="$objects" hgit -C "$scratch" rev-parse --verify 'FETCH_HEAD^{commit}')
repo update-ref refs/remotes/origin/main "$target"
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
# A subprocess can fail without a FAIL prefix. Reject unexpected output before
# echoing it so a helper's raw error cannot disclose credentials in build logs.
optional=0
warning=0
while IFS= read -r line; do
	# doctor indents the details of harness and inventory warnings by four spaces.
	if ((warning)) && [[ "$line" == "    "* ]]; then
		[[ "$line" != *"Traceback (most recent call last):"* && "$line" != *"command not found"* ]] ||
			fail "doctor subprocess failed"
		continue
	fi
	warning=0
	case "$line" in
		"  warn  "*:) warning=1 ;;
		"  ok    "*|"  warn  "*|Tools|"Review gate"|"Hook commands"|Versions|Harness|"") ;;
		"Sign-ins (the review gate needs one model; each missing one reviews without that adversary)") ;;
		"Load guard (cleans up after agents when the machine is busy)") ;;
		"  FAIL  no model can review: sign one in (claude: /login in a desktop Terminal; codex: codex login)") optional=1 ;;
		"  FAIL  not in ~/.claude/settings.json hooks") optional=1 ;;
		"  FAIL  "*) fail "doctor found an unexpected failure" ;;
		*) fail "unexpected doctor diagnostic" ;;
	esac
done <<<"$report"
printf '%s\n' "$report"
((rc == 0 || (rc == 1 && optional == 1))) || fail "doctor exited $rc"
grep -Eq '^ +ok +gh signed in$' <<<"$report" || fail "doctor did not confirm GitHub access"
grep -Eq '^ +(ok +installed harness matches |warn +installed harness:)' <<<"$report" ||
	fail "incomplete doctor report"
[[ $(repo rev-parse HEAD) == "$target" ]] || fail "doctor changed the tested revision"
echo "agent-harness install: ready at $HARNESS_HOME ($target)"
