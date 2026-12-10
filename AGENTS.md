# Agent instructions

Every coding task uses Dan's agent harness. The cloud-agent build installs it with `.cursor/install-agent-harness.sh` (checkout `~/Developer/agent-harness`, commands on `PATH` from `~/.local/bin` and `/usr/local/bin`, skills in `~/.claude/skills` and `~/.agents/skills`).

Run the harness workflow:

1. Start with plan-v2 (`~/.claude/skills/plan-v2/scripts/run.mjs`).
2. Run `checks` before pushing.
3. Run `doctor` when the loop fails, and whenever you change this install.
4. Open the pull request, then the cross-model review gate.
5. Run `ship` only when the task allows it to merge.
6. Validate the change against the behavior it is supposed to change.

The final report lists plan-v2, checks, doctor, the cross-model review gate, validation, and ship. For each one, say whether it ran or was skipped, and why.
