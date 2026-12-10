# Agent instructions

Every coding task uses Dan's agent harness. The cloud-agent build installs it with `.cursor/install-agent-harness.sh` (checkout `~/Developer/agent-harness`, commands on `PATH` from `~/.local/bin` and `/usr/local/bin`, skills in `~/.claude/skills` and `~/.agents/skills`).

Run the harness workflow:

1. Start with plan-v2 (`~/.claude/skills/plan-v2/scripts/run.mjs`).
2. Run `checks` before pushing.
3. Run `doctor` when the loop fails, and whenever you change this install.
4. Open the pull request, then the cross-model review gate.
5. Run `ship` only when the task allows it to merge.
6. Validate the change against the behavior it is supposed to change.

This repo has no GitHub `review` workflow. The fresh review below is the only review gate here.

When `review-gate.sh ready` reports that no external model can review, review with a fresh session of the local model (Grok):

- Start a fresh subagent or a new context. Give it only the diff, the plan, and the review prompt (`~/.claude/hooks/review-gate/review-fast.md` for a docs-only or small change, otherwise `review.md`). Do not pass the build context.
- Record the verdict where the gate expects it. That is `git rev-parse --path-format=absolute --git-common-dir` plus `/claude-review/<head-sha>.json`, and `<head-sha>.md` beside it. The JSON has `sha`, `pr`, `verdict` (`SHIP`, `SHIP WITH CHANGES`, or `BLOCK`), `summary`, `required_changes`, `findings`, `report_markdown`, and `lead` set to `grok, fresh session`.
- Report the reviewer as `grok, fresh session`.

The final report lists plan-v2, checks, doctor, the cross-model review gate, validation, and ship. For each one, say whether it ran or was skipped, and why.
