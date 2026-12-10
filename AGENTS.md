# Agent instructions

Every coding task uses Dan's agent harness. The cloud-agent build installs it with `.cursor/install-agent-harness.sh` (checkout `~/Developer/agent-harness`, commands on `PATH` from `~/.local/bin` and `/usr/local/bin`, skills in `~/.claude/skills` and `~/.agents/skills`).

1. Start with plan-v2 (`~/.claude/skills/plan-v2/scripts/run.mjs`).
2. Run `checks` before pushing.
3. Run `doctor` when the loop fails, and whenever you change this install.
4. In Grok Build, run a fresh `/harness-reviewer` in the foreground before shipping. Pass only the task requirements and the exact base and head commit IDs. Use the current Grok model without adding API keys. Fix blockers and repeat with a fresh reviewer whenever either commit changes. Require `PASS` for that pair. If review is unavailable or incomplete, report the blocker and leave the PR unmerged.
5. Run `ship` only when the task allows a merge. It runs the separate cross-model review gate on this repo. If the gate lacks a signed-in reviewer, leave the PR open for a machine that can run it. GitHub's `quality` check and the Grok review cannot replace that gate.
6. Validate the change against the behavior it is supposed to change.

The final report lists plan-v2, checks, doctor, the Grok review, the cross-model review gate, validation, and ship. For each one, say whether it ran or was skipped, and why.
