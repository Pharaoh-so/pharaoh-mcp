# @pharaoh-so/mcp

[![npm version](https://img.shields.io/npm/v/@pharaoh-so/mcp)](https://www.npmjs.com/package/@pharaoh-so/mcp)
[![license](https://img.shields.io/npm/l/@pharaoh-so/mcp)](https://github.com/Pharaoh-so/pharaoh-mcp/blob/main/LICENSE)
[![node](https://img.shields.io/node/v/@pharaoh-so/mcp)](https://nodejs.org)
[![pharaoh MCP server](https://glama.ai/mcp/servers/Pharaoh-so/pharaoh/badges/score.svg)](https://glama.ai/mcp/servers/Pharaoh-so/pharaoh)

MCP proxy for [Pharaoh](https://pharaoh.so). It maps codebases into queryable knowledge graphs for coding agents.

Pharaoh gives coding agents such as Claude Code, Cursor, Codex and OpenClaw a map of modules, functions, dependencies and detected call paths. Agents query it over MCP for callers, blast radius, unused code and related code.

This package is the recommended developer install for Claude Code, Codex, Claude Desktop and Cursor. Claude clients get a local stdio proxy to Pharaoh's hosted MCP service; Cursor gets the hosted Streamable HTTP URL in `~/.cursor/mcp.json`. The hosted map covers the last completed mapping of the repository's default branch.

## Quick Start

Run the installer in a terminal:

```bash
npx @pharaoh-so/mcp@latest install
```

Complete GitHub sign-in. If a browser is unavailable on that machine, open the displayed device authorization URL on another device and enter the code.

The installer enables runtime analytics by default when it creates a managed Claude Code or Codex connection during device sign-in on macOS or Linux. Use `install --skip-runtime` to keep it off or `--runtime-revoke --client claude-code` (or `--client codex`) to turn it off later. [What Pharaoh measures](https://pharaoh.so/docs/use-pharaoh/what-we-measure#optional-runtime-analytics)

The installer checks supported clients independently, including Claude Code and Codex CLI or desktop installations, Claude Desktop Chat, and Cursor (`~/.cursor`). A coding-agent CLI is optional. Each result says whether that client was configured, already configured, preserved, unavailable, ambiguous or failed. Follow the reported restart, trust or recovery step. The summary also prints the hosted MCP URL for editors the installer does not write (for example VS Code). Successful client configuration is retained if another client fails.

Custom and disabled Pharaoh registrations are preserved. For enabled legacy registrations running an exact npx version, the installer offers migration confirmation. Without an interactive terminal, review the report and explicitly authorize that migration with:

```bash
npx @pharaoh-so/mcp@latest install --migrate-legacy
```

Global setup adds the Pharaoh-first instruction to configured Claude Code and Codex clients without asking. See [what the installer writes](#what-the-installer-writes-on-your-machine).

Pharaoh's skills and slash commands are retired.

Desktop Chat uses the MCP tools. Bare `npx @pharaoh-so/mcp` in an interactive terminal remains an install alias.

In your repository, ask your agent:

```text
Run the Pharaoh setup tool.
```

### Local worktree answers

In a supported, managed coding session, Pharaoh tells the agent when it can answer callers and blast radius from the active saved worktree. Save an edit and the next local query can see it without a commit or push. A local answer shows its scope, capture time and coverage. The local query path keeps source, paths, selectors and results on the device. GitHub repository access and an eligible Pharaoh plan still authorize each query.

The analyzer runs on x64 and arm64 on macOS 15 or later, Linux with glibc 2.34 or later, and Windows with a fixed local NTFS checkout and standard Git for Windows. Hosted maps are available through ordinary Desktop Chat, HTTPS and other connections that cannot verify a local worktree. Existing managed users can run the same install command to upgrade, then start a fresh coding session and follow their client's normal trust prompt if shown.

When automatic Project Memory hooks may be active, use the connected Pharaoh tool for local worktree answers. The standalone shell command cannot verify the coding session's privacy state. Automatic first-prompt and shell-action diagnostics carry metadata. Opted-in hosted sessions can still collect supported edit observations and final-response excerpts.

### Handoff

**Pick up an unfinished task in a fresh Claude Code or Codex chat.** After a verified edit, Handoff saves an encrypted copy of the task on your computer. Your edits stay in the working tree.

On Free, you can save tasks and see a private count. During an active free trial or on paid Pro, you can also resume or move a task.

macOS users need version 15 or later, and Linux users need glibc 2.34 or later. Sign in and work in a repo Pharaoh maps for you.

Follow your client's hook review and trust steps. Handoff needs project memory hooks and automatic capture. From 0.3.115, it's on by default and keeps your earlier choices.

When you ask for a change Handoff can save, your client sends Pharaoh the repo name to check access before the first edit.

To resume, send this message on its own in a fresh chat in the same client, checkout and branch.

```text
Pharaoh handoff resume
```

Send `Pharaoh handoff off` to turn it off for this checkout or `Pharaoh handoff setup` to turn it back on. If you see a notice and agree, send `Pharaoh handoff consent` separately in the same chat.

**To move a task**, use an interactive terminal and the same GitHub account on both computers.

In the original checkout, replace `YOUR_PIN` with the pin your agent gets when it opens the task. Choose a new file in an existing private folder outside the checkout.

```bash
npx @pharaoh-so/mcp@latest handoff export YOUR_PIN ~/private/handoff.json
```

Review the brief and type `EXPORT` to approve. Transfer the readable file privately and move your edits separately.

On the second computer, check out the same repo, branch and saved commit, then run this within one hour of export.

```bash
npx @pharaoh-so/mcp@latest handoff import ~/private/handoff.json
```

Review the brief and type `IMPORT` to approve. In a fresh chat, send the exact `Pharaoh handoff resume <pin>` command the import prints.

See the [Handoff guide](https://pharaoh.so/docs/use-pharaoh/handoff) for setup, chat commands and privacy details.

### Inspect a parallel agent session

After working with parallel agents in a supported Codex or Claude Code CLI, you can inspect the session with this command.

```bash
npx @pharaoh-so/mcp --native-context-status
```

The command prints JSON from your local installation. Each authorized checkout includes a `sessionRecap` with recent native sessions. It separates observed parent and worker tool use from findings shared by an agent and notices handed to a worker automatically. Pharaoh also counts verified native read or edit callbacks recorded for that worker and file after a handoff. The order of callbacks cannot establish when an action began, whether a worker understood a notice or why it changed the code. Claude Code can corroborate typed file tools. Codex 0.166.0 does not identify the local executor on shell or patch callbacks, so it cannot establish a file follow-up. Graph queries also do not count.

Retained counts have partial coverage because native hooks can be missed and a resumed session can include earlier work. If the checkout branch or detached revision changes, the old recap no longer appears. Missing coverage is unknown. Tool calls with a retained invocation ID are deduplicated. Callbacks with no usable ID or with a new ID after the tracking limit are counted separately and can include repeats. Two observed workers may have worked at different times. The command preserves authorized checkout delivery counters first when it reaches its output limit. Session summaries stay on your machine.

### Sibling save pilot

On macOS, start a supported CLI with `PHARAOH_NATIVE_SIBLING_SAVES=1` and the installed native context feed enabled and trusted. No extra task prompt is needed. The pilot is off by default.

In Claude Code 2.1.328, when a worker successfully uses a supported local Edit or Write tool, other recently registered workers in that job can see a short notice such as `Sibling saved "src/provider.mjs"` at their next supported tool call. This works even if they have never opened the file. The notice identifies the saved path. It contains no diff, file contents or instructions. A verified worker start and a matching native process are required. Enrollment lasts up to 30 minutes. Already-finished workers can still appear in the audience count until expiry and will receive no further tool-boundary notice. Coordinators, late joiners and other checkouts are excluded. Busy hooks and bounded queues can miss saves.

Codex CLI 0.166.0 cannot send or receive this pilot’s notices. Its shell and patch callbacks cannot establish a local writer, and native jobs are scoped by client. Codex can still receive existing Pharaoh context updates.

`--native-context-status` can include `siblingSaves.runs` with local counts for captured saves, eligible recipients per file, notices handed off, capacity and deadline misses, and qualifying later file callbacks. Missing coverage is unknown. These counts do not establish that a notice caused a correction.

### HTTPS connections

Clients that support remote MCP can connect directly to `https://mcp.pharaoh.so/mcp` using Streamable HTTP and GitHub OAuth. Existing HTTPS and custom registrations stay available. The [setup guides](https://pharaoh.so/docs) cover each client.

### OpenClaw

OpenClaw keeps its existing setup command:

```bash
npx @pharaoh-so/mcp --install-skills
```

It adds a version-pinned MCP registration. Authorize on the agent's first Pharaoh tool call.

Setup removes skills listed in the old OpenClaw install manifest when their folders contain only a regular `SKILL.md`. It keeps and reports symlinks and folders with other contents.

The command needs an existing `~/.openclaw/` folder to set up OpenClaw. It also refreshes the Claude Code plugin and removes retired Pharaoh skills for detected Claude Code and Codex clients.

## How It Works

```
Coding agent ← stdio → @pharaoh-so/mcp ← SSE/HTTP → mcp.pharaoh.so
```

The proxy implements the [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) specification:

1. **The client** launches the installed proxy as a child process and communicates via **stdio** (stdin/stdout)
2. **The proxy** authenticates with Pharaoh using stored credentials (or triggers device flow)
3. **All MCP messages** (tool calls, responses, notifications) are relayed to the remote Pharaoh server over **SSE** (Server-Sent Events)
4. **Pharaoh** queries the knowledge graph and returns architectural data to the proxy
5. **The proxy** forwards responses to the client via stdio

Authentication uses the [RFC 8628](https://datatracker.ietf.org/doc/html/rfc8628) device authorization flow. The browser can run on another device.

## Available Tools

Once connected, Pharaoh provides these MCP tools:

### Orient

| Tool | What it answers |
|------|----------------|
| `get_codebase_map` | What modules exist and how do they relate? |
| `get_module_context` | What does this module look like before I modify it? |
| `search_functions` | Does this function already exist somewhere? |
| `pharaoh_recon` | Map, module context, search and blast radius in one call |

### Investigate

| Tool | What it answers |
|------|----------------|
| `get_blast_radius` | What breaks if I change this function/file/module? |

### Audit

| Tool | What it answers |
|------|----------------|
| `get_unused_code` | Which functions can no production entry point reach? |
| `get_issue` | What is this Codebase Health issue? Takes a Pharaoh issue ID |

### Manage

| Tool | What it answers |
|------|----------------|
| `pharaoh_setup` | Is Pharaoh connected and set up for this repo? Writes no files |
| `pharaoh_account` | Which plan am I on, and are my repos mapped? Read-only |
| `pharaoh_manage_repo` | Re-map a repo now. Asks before it runs |
| `pharaoh_update` | Verify the newest release and stage it for your next session. Asks before it runs |

### Memory

The recall, expand and capture tools are available by default on connections with the GitHub App. Use the full `owner/repo` name of a repo tracked by the app, such as `acme/web-app`.

[How memory works and which plans can read notes](https://pharaoh.so/docs/use-pharaoh/overview#memory-tools)

| Tool | What it does |
|------|--------------|
| `pharaoh_memory_recall` | Finds saved notes for a repo by topic |
| `pharaoh_memory_expand` | Opens one note with its reason and its sources |
| `pharaoh_memory_capture` | Saves a new note that recall can use right away |
| `pharaoh_memory_feedback` | Reports whether a recalled note helped. It shows up only when feedback is on |

## Shell Commands

Run the six question tools from a shell after signing in: `get_codebase_map`, `get_module_context`, `search_functions`, `get_blast_radius`, `get_unused_code` and `pharaoh_recon`. `pharaoh_setup` runs the same way, so an agent that just installed Pharaoh can run setup before its next session loads the MCP tools.

```bash
npx @pharaoh-so/mcp <tool> --repo <name> [flags] [--json] [--server <url>]
npx @pharaoh-so/mcp <tool> --help

npx @pharaoh-so/mcp get_blast_radius --repo pharaoh --entity resolveTenantPlan --entity-type function > callers.md
npx @pharaoh-so/mcp get_unused_code --repo pharaoh --module utils | grep '^- '
npx @pharaoh-so/mcp search_functions --repo pharaoh --query retry --json | jq -r '.content[] | select(.annotations == null) | .text'
```

Flags come from each tool's schema. Both `--kebab-case` and `--snake_case` work. Pass strings and integers as values, booleans as `--flag` or `--flag false`, and string arrays by repeating the flag (`--modules mcp --modules auth`). Object arrays take JSON (`--blast-radius '[{"entity":"resolveTenantPlan","entity_type":"function"}]'`). Use `--args '<json>'` for a complete argument object; explicit flags override it.

By default, stdout contains the answer's text blocks in order, including freshness notes, with user-only insight panels removed. Diagnostics go to stderr. `--json` prints the complete MCP `CallToolResult`, including all content blocks. `<tool> --help` works without signing in or connecting.

#### Compare callers of several functions

Request `--scope hosted --format rows`. Name the first function with `--entity` and up to four more with `--and-targets`. Each row has a repo-relative function ID (`uid`), its file, and its shortest detected distance to each target (`depths`, `null` where it doesn't reach one). This finds production functions within three calls of **both** graph queries in the Pharaoh repo.

```bash
npx @pharaoh-so/mcp get_blast_radius --repo pharaoh --scope hosted \
  --entity src/graph/neo4j-queries.ts:productionCallGraphQuery \
  --and-targets src/graph/neo4j-queries.ts:moduleLoadGraphQuery \
  --entity-type function --depth 3 --format rows --json \
| jq -er '.content[] | select(._meta["so.pharaoh/format"] == "caller-set-v1") | .text | fromjson
  | if .publication == null then error("No verified graph publication. Retry.")
    elif .truncated or .coverage != "passing" then error("Caller data is partial or unknown")
    else [.rows[].uid] end'
```

`--min-targets 1` returns callers of any target. `--exclude` takes up to three functions and drops every caller that reaches one of them within the depth. `--exclude-paths` takes up to five path prefixes and drops callers in files under them. A row with `topLevel: true` is a file's top-level code, which runs when the file is imported.

MCP agents pass the same options directly. Select the marked blocks before decoding their text. Unmarked blocks carry prose, notices and errors. `omittedRows` counts rows left out for size. Coverage describes what the static graph could resolve. `publication` is null when the graph's publication couldn't be verified; treat that answer as unverified, and join rows from separate calls only under the same non-null `publication`. One function without these options returns `caller-rows-v1`, with one `depth` per row. `pharaoh_recon` returns the same block for a function's `blast_radius` entry with `format: "rows"`, beside its text sections. Saved-worktree analysis and file or module targets still use the text format.

| Exit code | Meaning |
|-----------|---------|
| 0 | Answer printed, including a search with no matches (also a closed output pipe, such as `head`) |
| 1 | Tool error, refusal such as an unavailable repository (see 4 for plan limits), connection or refresh failure, or suspended account |
| 2 | Usage error, before connecting |
| 3 | Not signed in, or sign-in required again |
| 4 | The account's plan allows the codebase map only and blocks the requested tool |

Commands use the same stored credentials and proxy dispatch as MCP clients. They refresh credentials when needed and never launch sign-in or install skills. If a command exits 3, run `npx @pharaoh-so/mcp@latest install` in a terminal to sign in. Custom servers require HTTPS; loopback HTTP is allowed for development.

## Inspect Mode

`--inspect` prints the bundled tool catalog as JSON and exits without connecting to Pharaoh.

```bash
npx @pharaoh-so/mcp --inspect
```

## CLI Options

```
Usage: pharaoh-mcp [options]
       pharaoh-mcp design [context|login|lint|propose|bootstrap|upgrade|uninstall|logout] --help
       pharaoh-mcp install [--scope global|local] [--path <repository>] [options]
       pharaoh-mcp cleanup --client <name> --scope global|local [--path <repository>]
       pharaoh-mcp update   Verify the newest release and stage it for your next session
       pharaoh-mcp <tool> --repo <name> [flags] [--json] (use <tool> --help)

Options:
  --server <url>    Pharaoh server URL (default: https://mcp.pharaoh.so)
  --logout          Clear credentials, MCP config, the Claude Code plugin and the CLAUDE.md line, then exit
  --clean           Remove global Pharaoh setup, preserving managed Local installations
  --memory-hooks    Re-enable eligible memory reminders and worktree cues, and offer diagnostics
  --disable-memory-hooks  Remove Pharaoh's memory hooks and remember the choice
  --disable-memory-capture  Stop saving fixes to project memory automatically
  --enable-change-review   Check completed Claude Code changes and show verified catches
  --disable-change-review  Stop automatic change review for this installation
  --undo-memory     Remove the last automatic project memory save
  --install-skills  Reinstall the Claude Code plugin and OpenClaw's MCP entry
  --migrate-legacy  Move plain pinned NPX connections to the managed runtime during install
  --scope <scope>   Install globally (recommended) or in one local Git checkout
  --path <path>     Select the checkout for --scope local (default: current checkout)
  --skip-runtime    Turn off runtime analytics during install and remember the choice
  install --scope global --native-delegation  Offer optional pilot guidance for eligible native CLIs
  --native-context-status  Inspect local delivery counts and observed session activity
  --disable-native-context [--client <name>]  Stop automatic design guidance and native subagent context updates
  --enable-native-context [--client <name>]   Enable native context updates on the next install
  --enable-native-context-preview [--client <name>]   Opt into new native context notices
  --disable-native-context-preview [--client <name>]  Leave the native context preview
  --doctor          Report bounded local setup markers offline; changes nothing
  --client <name>   With --doctor, select claude-code to inspect project markers
  --inspect         Print the bundled tool catalog as JSON and exit
  --runtime-enable --client <name>  Opt in to native runtime observations (claude-code or codex)
  --runtime-revoke [--client <name>]  Turn off collection and revoke consent
  --runtime-status [--client <name>] [--json]  Read local runtime status
  --runtime-profile <id> --client <name> [--json]  Choose a profile for the next episode
  --runtime-profile-receipt <id> --client <name> [--json]  Read a consumed profile selection
  --version, -v     Print the version
  --help, -h        Show this help

Get started:
  npx @pharaoh-so/mcp@latest install
```

## Configuration

### Credentials

Credentials are stored at `~/.pharaoh/credentials.json` with `0600` permissions (owner-read/write only). The file contains:

- **Access token** — used to authenticate MCP requests
- **Refresh token** — used to obtain new access tokens when they expire
- **Expiry timestamp** — tokens are refreshed automatically before expiration

To clear credentials:

```bash
npx @pharaoh-so/mcp@latest --logout
```

### Custom Server

For self-hosted Pharaoh instances or development, register manually, pinned to a version (`npx @pharaoh-so/mcp --version` prints the one you have):

```bash
claude mcp add --scope user pharaoh -- npx @pharaoh-so/mcp@<version> --server https://your-pharaoh-instance.com
```

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `PHARAOH_SERVER_URL` | `https://mcp.pharaoh.so` | Pharaoh server URL (alternative to `--server`) |

## Requirements

- **Node.js** 22.20 or later, or 24.5 or later, and npm. Node 23 does not work. Node's OpenSSL 3.5 makes the post-quantum connection to Pharaoh. On an older Node the CLI stops before sending anything and says what to install.
- A supported local client configuration for automatic registration. The installer detects each client and reports its result, including desktop-only installations and configuration locations it cannot safely resolve.
- A **Pharaoh account** with GitHub access to the repositories you want to query. Install the [GitHub App](https://github.com/apps/pharaoh-so) on those repositories.

## Security

- Credentials are stored with restrictive file permissions (`0600` — owner-read/write only)
- Authentication uses the [RFC 8628](https://datatracker.ietf.org/doc/html/rfc8628) device authorization flow — no secrets are embedded in the package
- All communication with the Pharaoh server uses HTTPS/TLS
- The proxy never sends your code or the text of any file. Pharaoh reads your code from GitHub through its GitHub App, maps it into a knowledge graph of structural metadata (function names, file paths, dependency relationships), and deletes the clone when mapping ends.
- When it connects, the proxy tells Pharaoh whether your `~/.claude/CLAUDE.md` holds the Pharaoh-first instruction, mentions Pharaoh another way, doesn't, or is missing, and whether setup's block is still in it. In Claude Code started at a git repo's root, it does the same for that project's `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md` and `AGENTS.md`. Only these values are sent, never the files' text.
- Tokens expire after 7 days and are refreshed automatically
- Only use trusted server URLs — the proxy sends your auth token to the configured server
- Installation downloads the exact proxy version and its production dependencies from the configured npm registry to prepare a managed runtime. Normal proxy connections use device authorization, token refresh and MCP over HTTPS. The MCP connection reports the client name and version and the documented Claude plugin and instruction state.

### What the installer writes on your machine

`npx @pharaoh-so/mcp@latest install` prepares an exact-version runtime and independently configures detected clients. Registration points to an absolute Node executable and the managed runtime entry. Runtime versions are retained for existing registrations. The installer records ownership so later installs update only registrations that still match its records.

Codex CLI and desktop installations are checked independently of Claude clients. The Codex CLI is optional: desktop-only setup can use the guarded configuration writer. Existing custom or disabled definitions are preserved.

Eligible Claude Code and Codex clients get memory reminders and worktree cues by default. Setup remembers `--disable-memory-hooks` on reinstall. Diagnostic excerpts need a separate opt-in.

`install --memory-hooks` restores reminders and worktree cues. It also turns automatic saving back on for Claude Code and Codex after `--disable-memory-capture`.

After a turn that changed code and passed a check, the agent saves the fix and its reason to project memory. `--undo-memory` removes the last save. `--disable-memory-capture` stops automatic saving.

Follow your client's hook review and trust steps.

| Path | Mode | When | What |
|------|------|------|------|
| `~/.pharaoh/` | `0700`, set again on every start | Always | Credentials, managed runtime versions, installer ownership records and the Claude Code plugin marketplace |
| `~/.pharaoh/credentials.json` | `0600` | After sign-in | Access token, refresh token, expiry |
| `~/.pharaoh/claude-marketplace/` | — | Global setup when Claude Code is detected | The `pharaoh@pharaoh` plugin routes Grep and shell `grep -r`, `rg` and `git grep` searches. Setup rewrites it when the package version changes |
| `~/.claude.json` | — | Installation, when Claude Code is detected | Merges the user-scope `mcpServers.pharaoh` registration. Project settings, unrelated keys, custom entries and disabled entries are preserved |
| Codex `config.toml` under `CODEX_HOME` or `~/.codex/` | — | Installation, when Codex is detected | Adds or updates an owned registration through the CLI when available, or a guarded installer-generated TOML block for desktop-only setup |
| Claude Desktop Chat configuration | — | Installation, at verified application paths | Merges the separate `mcpServers.pharaoh` entry. Unresolved packaged-app configuration paths are reported as ambiguous |
| `~/.claude/settings.json` | — | Optional coding-client setup, for an enabled registration and an existing file | Adds to `permissions.allow`, each by full name: `mcp__pharaoh__get_codebase_map`, `mcp__pharaoh__get_module_context`, `mcp__pharaoh__search_functions`, `mcp__pharaoh__get_blast_radius`, `mcp__pharaoh__get_unused_code`, `mcp__pharaoh__pharaoh_recon`, `mcp__pharaoh__pharaoh_account`. The setup prints a line saying what it did. The proxy never creates this file and never touches it on a start |
| `CLAUDE.md` under `CLAUDE_CONFIG_DIR` or `~/.claude/` | — | Global setup for a configured Claude Code client | A marked block that tells Claude to ask Pharaoh before reading or searching mapped repos. User text and symlinks stay. Setup reports changed or malformed blocks it keeps |
| `~/.pharaoh/update-notice-hook.mjs`, `update-notice.json`, `update-notice-shown/` | `0600` / `0700` | Installation, for each connected Claude Code and Codex client | The session-start update notice: the hook, the installed and latest versions (the proxy's daily check refreshes the latest), and today's marker so the line shows once a day. One `SessionStart` handler, ending `--pharaoh-update-notice-v1`, is added to `~/.claude/settings.json` and Codex's `hooks.json`; `--clean` and `--logout` remove it |
| `~/.pharaoh/claude-md-answer` | `0600` | After setup adds the Claude Code line or after an earlier decline | A saved `yes` or a `no` from when setup asked. A saved answer means setup skips adding the line, so you can remove it by hand |
| Codex `AGENTS.override.md` when nonempty, otherwise `AGENTS.md`, under `CODEX_HOME` or `~/.codex/` | — | Global setup for a configured Codex client | The same Pharaoh-first line in a marked block. User text, symlinks and malformed or changed blocks stay |
| `~/.pharaoh/codex-agents-answer` | `0600` | After setup adds the Codex line or after an earlier decline | A saved `yes` keeps a removed line from coming back in the same file. Setup can add the line if Codex switches files. A saved `no` applies to either file |
| `~/.openclaw/openclaw.json` | — | `--install-skills` with an existing `~/.openclaw/` | An `mcpServers.pharaoh` entry running `npx @pharaoh-so/mcp@<version>`. A custom command is kept |

`--logout` removes the marked block from `~/.claude/CLAUDE.md` and unchanged blocks from the other global instruction files. Text outside the blocks stays. A file that held only the block stays empty.

`--clean` does the same when no Local installs are recorded. If a Local install is on record or the record is unreadable, `--clean` keeps the global blocks and answers.

When either command cleans up the global blocks, it clears saved `yes` answers and keeps saved `no` answers. The per-client `cleanup` command keeps the Codex answer file.

Setup removes old Codex skills from `~/.agents/skills/pharaoh*/` and old Claude skills from `skills/pharaoh*/` under the Claude configuration directory.

It also cleans up Pharaoh's old `/plan`, `/review` and `/sessions` files in Claude's `commands/` directory.

- A personal skill folder goes only when it contains a `SKILL.md` and the matching Pharaoh hash marker. Setup reports edited folders it keeps. Folders without a marker stay.
- A command goes only when its bytes match Pharaoh's record. Setup keeps and reports changed or unverified files with a Pharaoh marker or record. Other files and symlinks stay.
- With `--scope local`, setup also keeps any of these files that Git tracks in the checkout.

If Pharaoh's global Claude Code plugin still contains a `skills/` folder, setup replaces the whole plugin, including any edited files. Local setup leaves the marketplace alone.

See [OpenClaw](#openclaw) for its separate skill removal rules.

Versions 0.3.46 and earlier wrote one rule, `mcp__pharaoh`, on every proxy start. That prefix auto-approved every Pharaoh tool, including the ones that change your account or delete data, so a prompt injection could run them without a human prompt. The next interactive setup replaces that rule with the list above; `pharaoh_manage_repo` and any tool not listed prompt before they run. To take the blanket rule out by hand, delete `mcp__pharaoh` from `permissions.allow`.

### Runtime versions and updates

On macOS and Linux, managed registrations and hooks launch Pharaoh's stable launcher, `~/.pharaoh/runtimes/mcp/launcher-v1.mjs`, which runs the version `current.json` names. An update changes that file. It also moves a Pharaoh registration still pinned to one version, left by an older install, onto the launcher; it adds none and leaves entries you changed alone. An open Claude Desktop saves its earlier settings over a changed registration, so on macOS `install` asks to restart it. On Windows, registrations launch the exact installed runtime.

The session-start update notice (above) tells you when a newer release is out. Updating is your choice: ask your agent to update Pharaoh (`pharaoh_update`). The version you already run then does the checks below. In a terminal, `npx @pharaoh-so/mcp@latest update` stages the release the same way, but npx runs npm's newest code before anything checks it, as `install` does:

```bash
npx @pharaoh-so/mcp@latest update
```

The update installs the release into a private folder from registry.npmjs.org, with scripts disabled. It keeps the release only when npm's registry signature and its build provenance both match the bytes npm installed, and `npm audit signatures` passes for every dependency. The provenance is checked with Sigstore and must come from the publish workflow on `main` of `Pharaoh-so/pharaoh-mcp`. If Sigstore can't be reached, nothing is staged. The provenance covers Pharaoh's own package; its dependencies are checked by npm's registry signatures, and their versions resolve within the package's ranges at update time, as with `install`. A verified release becomes active at your next session start. The running session keeps its version, and the previous version stays installed. `~/.pharaoh/runtimes/mcp/update.log` records each step.

On Windows, update by reinstalling:

```bash
npx @pharaoh-so/mcp@latest install
```

Installation verifies a new runtime before changing client registrations. It upgrades matching managed entries, preserves custom and disabled entries, and reports partial failures. If an enabled legacy exact-version npx entry has no ownership record, review the migration confirmation. Noninteractive migration requires `install --migrate-legacy`.

When a newer version is on npm, the first Claude Code or Codex session of the day says so in one line, and your agent gets this command and the restart step. An agent that runs it for an existing sign-in finishes with the clients to restart.

An existing runtime stays available for registrations that still use it. If the registered Node executable moves, rerun installation. OpenClaw's `--install-skills` route retains its version-pinned npx registration.

### Inspect local setup without changes

```bash
npx @pharaoh-so/mcp --doctor
```

The diagnostic itself reads bounded local Pharaoh plugin and instruction markers, and counts the Pharaoh hooks in Claude Code and Codex settings whose Node or script is missing. It does not sign in, contact Pharaoh, upload observations, edit settings or inspect credentials and transcripts. The `npx` launcher may need to download the package; after it is cached, `npx --offline @pharaoh-so/mcp --doctor` avoids a registry request too. The reported version belongs to the command you ran; it does not establish the runtime registered in an agent's configuration.

By default the client is unverified and project markers are unknown. To inspect the existing project instruction markers for Claude Code, run from the repository root:

```bash
npx @pharaoh-so/mcp --doctor --client claude-code
```

The user-level scan honors an absolute `CLAUDE_CONFIG_DIR`; an invalid or unreadable location stays unknown. These file observations do not show what an agent loaded or followed. For a general instruction and skill audit, use Claude Code's `/doctor prompt-audit`. The directory plugin retains its working hosted connector until local-process launch and trust are verified for its supported surfaces; it does not supply these local observations.

### Reporting Vulnerabilities

If you discover a security vulnerability, please report it responsibly by emailing [security@pharaoh.so](mailto:security@pharaoh.so). Do not open a public issue.

## Troubleshooting

### "Connection refused" or "ECONNREFUSED"

The Pharaoh server may be temporarily unavailable. Try again in a few minutes. If it keeps failing, see [Troubleshooting](https://pharaoh.so/docs/use-pharaoh/troubleshooting).

### "Token expired" or "401 Unauthorized"

Run installation to sign in again:

```bash
npx @pharaoh-so/mcp@latest install
```

To change the GitHub account used by the npx proxy, run:

```bash
npx @pharaoh-so/mcp@latest --logout
npx @pharaoh-so/mcp@latest install
```

An HTTPS connector has a separate OAuth session. Sign out and in again from that client's MCP or connector settings. A direct Codex HTTP registration uses `codex mcp logout pharaoh`, then `codex mcp login pharaoh`.

### Pharaoh is missing from the client

Run installation and read that client's outcome:

```bash
npx @pharaoh-so/mcp@latest install
```

A configured client may need a restart or a trust approval. A preserved custom or disabled registration needs the recovery action printed in the report. Resolve a malformed configuration before rerunning installation.

### Device code not working

- Open the displayed authorization URL on a device with browser access.
- If the code has expired, run installation again for a new one.
- Use the intended GitHub account when authorizing.

### Runtime fails to start

Managed registrations use an absolute Node executable and runtime entry. If Node moved or a runtime file is missing, rerun `npx @pharaoh-so/mcp@latest install`. The installer verifies the replacement runtime before updating client registrations.

## How Pharaoh Works

Pharaoh parses your repositories using [tree-sitter](https://tree-sitter.github.io/) and maps structural metadata into a [Neo4j](https://neo4j.com/) knowledge graph. The graph contains:

- **Functions** — names, signatures, complexity scores, export visibility
- **Files** — paths, module membership, language classification
- **Modules** — logical groupings detected from directory structure
- **Dependencies** — import/export relationships, call chains, module connections
- **Vision specs** — PRD/spec documents linked to implementation

No source code is stored — only structural metadata. When an agent queries Pharaoh, it gets architectural facts in minimal tokens, not raw code dumps. This means your agent can understand your entire codebase architecture without consuming its context window reading files one by one.

## Supported Languages

- **TypeScript / JavaScript** — full support (functions, classes, imports, exports, JSX)
- **Python** — full support (functions, classes, imports, decorators)
- **C / C++** — functions, `#include` edges and calls. Measured against the compiler on 10 open-source projects: 96.8-100% of each project's function definitions found, all 2,789 `#include` edges resolved to the file the compiler opens, and 84.7% of the compiler's calls found (66-100% per project), with an estimated 99.6% of the calls Pharaoh draws correct (hand-checked samples).
  - Nothing is preprocessed: both branches of `#if` are read, and files the grammar can't read are read through rewrites of their macros.
  - Calls through function pointers and virtual dispatch to overrides aren't followed. Functions defined by macros, such as test macros like `TEST()`, aren't extracted. C++20 modules and reflection aren't parsed. A repository with more than 20 MB of C and C++ maps its other languages only.
  - C and C++ functions are never called Dead or Possibly unused; `get_unused_code` reports how many it didn't check.
  - Local worktree answers don't read C or C++ files.

## Contributing

Contributions are welcome. Please open an issue first to discuss what you'd like to change.

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## License

[MIT](LICENSE) -- 2407066 Alberta Inc.

## Links

- [Pharaoh website](https://pharaoh.so)
- [Documentation](https://pharaoh.so/docs)
- [MCP specification](https://modelcontextprotocol.io/)
- [Claude Code](https://docs.anthropic.com/en/docs/build-with-claude/claude-code)
- [Report an issue](https://github.com/Pharaoh-so/pharaoh-mcp/issues)

## Design intelligence

On macOS and Linux, in a verified checkout, managed Claude Code and Codex installations can add local component definitions, callers and style tokens to the initial model input for an identifiable visual request. You can ask for a change in plain language. The client must trust the installed hook. If the checkout or surface cannot be verified, the hook skips the guidance. No design enrollment, credentials or vision file are required. Use `--disable-native-context --client codex` or `--client claude-code` to stop automatic context for that client. The hook sends no prompt or source to Pharaoh. It supplies bounded references to your coding client, which may include them in its model request. Before sharing a reference it marks that conversation local so optional Pharaoh diagnostics retain only metadata. If the installed memory hooks cannot honor that boundary, no automatic cue is sent. Windows users can query the design tool directly.

With Project Memory enabled for a signed-in repository, the hook can also show up to two current decisions and the reasons your team recorded. It labels a relevant design policy approval separately. The request sends only the repository name with your sign-in. The hook matches decisions to files and components on your machine. If the service is busy or offline, local references can still appear. Use `--disable-memory-hooks` to turn off automatic memory. Codex may then mark the remaining hooks as modified because their positions changed. Review and trust them again in `/hooks` to keep receiving local references.

For a deeper read, call `design_context` with a checkout-relative target or run `pharaoh-mcp design context --target src/components/Button.tsx`. A root `VISION.md` is optional for discovery and captures the project's intended direction. Hosted-only MCP connections have no local prompt hook.

To adopt lint, prepare the first policy review for your repository using the address printed by `design bootstrap`. An administrator reviews the candidate and confirms the exact change and reason with an approval key. Registering the key is only necessary for policy decisions. A collaborator with read access can run lint and read evidence. Write access and an explicit design draft grant allow proposing rules for review.

Run `npx @pharaoh-so/mcp design bootstrap --maintain` in the checkout to install standalone design lint. Add `--eslint` on an npm project with a flat ESLint configuration to include its native diagnostics. Bootstrap requests the dedicated sign-in, pins the CLI in the project's package manager, and installs the `lint:design` script. Private repositories also receive a workflow pinned to the authorized public release commit. Review and commit the generated wiring.

Use `npm run lint:design` or `pnpm run lint:design` locally. The managed ESLint command adds design diagnostics for that invocation. Running ESLint directly uses the project's ordinary rules. A vision-only edit produces a single review link while the approved revision stays effective. Exit 0 means the evaluated rules passed, 1 indicates a violation, 2 indicates an unknown target or integration failure, 3 requires sign-in or a connection, and 4 indicates unavailable access or approved policy.

An administrator can run `pharaoh-mcp design maintain` or bootstrap with `--maintain` to enable automatic suggestions. Pharaoh derives them from its mapped default branch. Reviewers see proposed rules and examples in setup and decide which changes become policy. Run `pharaoh-mcp design maintain --off` to turn off automatic suggestions, or `design uninstall` to remove the managed local wiring.
