These fixtures preserve the event/identity fields and canonical tool names observed in isolated interactive Codex 0.166.0 and Claude Code 2.1.327/2.1.328 transport checks on 2026-11-19. Both checks used ordinary native hook trust and subscription authentication. Each child received an initial `SubagentStart` marker and a later `PostToolUse` marker; recipient-side output contained both.

On 2026-12-02, a macOS terminal session running the pinned Claude Code 2.1.334 binary identified itself as `claude-code` version `2.1.334` during MCP initialization. Its native hooks observed `SessionStart`, `UserPromptSubmit`, `SubagentStart` and a child `Read` at `PostToolUse`. The same child quoted the two independently generated hook markers in order in its final answer. Only the hooks had the markers. The prompt and the synthetic file contained neither.

On 2026-12-04 the release harness (`scripts/qualify-claude-code.mjs`) qualified Claude Code 2.1.335, 2.1.336 and 2.1.337. It ran each build headless against a scripted local model, with no sign-in or Anthropic API, and Pharaoh's real hooks in a throwaway home. Each build identified itself as `claude-code` at its own version during MCP initialization. Its hooks observed `SessionStart`, `UserPromptSubmit`, `SubagentStart`, a child `Read` at `PostToolUse` with the same session and child IDs, and a failed `Bash` at `PostToolUseFailure`. Markers from the harness's own recording hook at `SessionStart` and `UserPromptSubmit` reached the root's next model request, and its `SubagentStart` and `PostToolUse` markers reached the child's next request in order. Those markers prove the transport; Pharaoh's own hook output is the change notice below, and its start-of-session output is covered by the replay tests. After an out-of-band write, Pharaoh's change notice reached the child at its next quiet boundary (`ToolSearch`, since these builds no longer offer `Grep` or `Glob` by default). The same run passes on 2.1.334 and fails only the notice check on the unlisted 2.1.333.

On 2026-12-05 the same harness qualified Claude Code 2.1.330 (the build the Claude desktop app embeds) and 2.1.332 (npm's `stable` tag), 3 of 3 runs each, with 2.1.334 passing as the control. A signed-in run the same day with a real model on 2.1.330, 2.1.335, 2.1.336 and 2.1.337 matched 2.1.334's payload fields for every hook event and tool the feed reads, and its child quoted both hook markers in order.

On 2026-12-09 the Codex release harness (`scripts/qualify-codex.mjs`) qualified Codex 0.174.0, 3 of 3 runs. It ran `codex exec` against a scripted local Responses API, with no sign-in or OpenAI API, and Pharaoh's real hooks written to a throwaway `CODEX_HOME/hooks.json` the way install writes them. The build identified itself as `codex-mcp-client` at its own version during MCP initialization. Its hooks observed `SessionStart`, `UserPromptSubmit`, `SubagentStart`, a child shell read at `PostToolUse` (`tool_name` `Bash`) with the same session and child IDs, and the child's `mcp__pharaoh__pharaoh_share` call at `PostToolUse` with the receipt in its text content. Markers from the harness's recording hook reached the root's next request, and the child's `SubagentStart` and `PostToolUse` markers reached its next request in order. Pharaoh's seed reached the child, the share was accepted, and the note reached the sibling (whose interest came from a `get_blast_radius` file selector) at its next boundary, not before. Codex 0.166.0 passes the same run; the unlisted 0.173.0 and 0.175.0 fail only the seed, share and note checks. The harness approves the two Pharaoh tools it calls and runs hooks with `--dangerously-bypass-hook-trust`, since it wrote every hook itself. Change notices are not checked: Codex offers no `PostToolUseFailure` event, and its writes carry no executor identity.

Identifiers, paths, tool inputs and responses here are synthetic. There are no copied transcripts, prompts, credentials or repository contents. These are adapter regression inputs, not a claim that the production feed's relevance, performance, sibling races, compaction, reconnect or unsupported surfaces have been proven.

Codex's shell hook payload names the tool `Bash`, although the underlying API tool is `exec_command`. Its exact release's schema and hook tests are at commit `6ff1e1ca3b30fc8b914720681fcf5fe62e95f856`. Patch handling was not exercised by the interactive read-only transport check and needs a separate release fixture before being advertised as verified.

The sibling-save pilot has a narrower producer contract. On 2026-12-03 a fresh macOS Claude Code 2.1.328 probe recorded the field names and types from three successful local PostToolUse callbacks. Write returned `type=create` or `type=update`, `filePath`, `content`, `originalFile`, `structuredPatch` and `userModified`. Edit returned `filePath`, `oldString`, `newString`, `replaceAll`, `originalFile`, `structuredPatch` and `userModified`. All three included an invocation ID and matched the absolute requested file path. The synthetic hook tests reproduce these shapes. Codex 0.166.0's patch callback can represent a remote executor and does not identify the executor. That profile cannot originate a verified sibling-save notice.

The daily release check qualified Claude Code 2.1.339 with the release harness.

The daily release check qualified Claude Code 2.1.340 with the release harness.

The daily release check qualified Claude Code 2.1.341 with the release harness.

The daily release check qualified Claude Code 2.1.345 with the release harness.

The daily release check qualified Claude Code 2.1.346 with the release harness.

The daily release check qualified Codex 0.175.0 with the release harness.

The daily release check qualified Codex 0.176.0 with the release harness.

The daily release check qualified Codex 0.176.1 with the release harness.

The daily release check qualified Codex 0.177.0 with the release harness.

The daily release check qualified Codex 0.177.1 with the release harness.

The daily release check qualified Claude Code 2.1.347 with the release harness.

The daily release check qualified Claude Code 2.1.348 with the release harness.

The daily release check qualified Claude Code 2.1.349 with the release harness.

The daily release check qualified Claude Code 2.1.350 with the release harness.

The daily release check qualified Claude Code 2.1.351 with the release harness.

The daily release check qualified Codex 0.177.3 with the release harness.

The daily release check qualified Codex 0.177.4 with the release harness.

The daily release check qualified Codex 0.178.0 with the release harness.

The daily release check qualified Codex 0.179.0 with the release harness.

The daily release check qualified Codex 0.180.0 with the release harness.

The daily release check qualified Claude Code 2.1.354 with the release harness.

The daily release check qualified Claude Code 2.1.355 with the release harness.

The daily release check qualified Claude Code 2.1.356 with the release harness.

The daily release check qualified Claude Code 2.1.357 with the release harness.

The daily release check qualified Claude Code 2.1.358 with the release harness.
