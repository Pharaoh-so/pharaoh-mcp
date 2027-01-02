# Changelog

All notable changes to `@pharaoh-so/mcp` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.157] - 2027-01-02 (prepared)

### Fixed
- If you share usage data, it now names the Pharaoh and client versions you're running. Before, it kept naming the versions you had when you signed up, even after an update. Nothing else about the data changes.

### Removed
- Helpers no longer get the older notice "Saved file changed. Author unknown." It named no author, and could reach the helper that had just saved the file. In Claude Code, the notices added in 0.3.156 cover this and say which lines changed. In Codex, helpers no longer get a notice when a file changes. Reports that helpers send each other work as before.

## [0.3.156] - 2027-01-02

### Added
- In Claude Code on macOS and Linux, your lead agent now gets a one-line notice when a helper changes lines it read or a file it edited. A single helper working with the lead gets them too. Before, only helpers running beside other helpers did. It's on by default on the trial and Pro. To turn it off, run `npx @pharaoh-so/mcp@latest --disable-native-context --client claude-code`.

### Changed
- An agent that just ran its own shell command can now still hear about a file another agent saved with its edit tools. Before, Pharaoh skipped that change.

### Removed
- The sibling save pilot (`PHARAOH_NATIVE_SIBLING_SAVES=1`), which was off unless you turned it on. The notices above replace it, and the variable now does nothing.

## [0.3.155] - 2026-12-31

### Fixed
- Everyday words such as "background", "radius" or "page" no longer make Pharaoh treat a request as design work. Before, they could bring up design references you didn't ask for, and that turned project memory off for the rest of the chat. Words inside a quoted reply no longer count either.

## [0.3.154] - 2026-12-31

### Fixed
- Codex now gets Pharaoh's memory tools from the start of a chat. Before, Pharaoh told Codex to look up saved notes, but Codex never received the tools to do it.

## [0.3.153] - 2026-12-31

### Changed
- Pharaoh has now tested Claude Code 2.1.354, Claude Code 2.1.355, Claude Code 2.1.356, Claude Code 2.1.357, and Claude Code 2.1.358. Nothing changes for you.

## [0.3.152] - 2026-12-31

### Removed
- Two extras that were off unless you turned them on: the native context preview (`--enable-native-context-preview`) and the native delegation text (`install --native-delegation`). In our tests they didn't make agents better at their work. If you used one, this update deletes the settings it saved and takes its text back out of your instruction files. Text you edited stays. The old flags now say the extra is gone. Notices about changed files still work.
- The change review (`--enable-change-review`), also off unless you turned it on. It didn't help in our tests either. If you used it, this update deletes its settings, its hook and its Claude Code plugin, even if you're signed out. Files you edited stay. The old flags now say it's gone. Project memory works as before.

## [0.3.151] - 2026-12-31

### Fixed
- Handoff now saves your work in a checkout that has no branch, which some worktrees start as. The task reopens in that folder from Claude Code or Codex, even after you commit there. Before, it saved nothing and asked you to make a branch.

## [0.3.150] - 2026-12-31

### Fixed
- Handoff now saves a request that names one piece of code in backticks, like "Fix `parseCount` so blank input returns zero." Before, it asked your agent to restate the task.
- Handoff now saves nothing when you say so in other words, like "Fix the parser without saving this chat" or "Leave this chat unsaved." Before, only wording like "Do not save this chat" worked.
- Handoff now adds about half a second less to each edit. It now tells Pharaoh which tasks are open after your agent has moved on. Before, each edit waited for that, and it often didn't get through, so the count on your other computers could be out of date.
- When Pharaoh can't be reached, Handoff no longer holds up your edits. Before, the first edit could wait about 14 seconds. Your agent still hears that the edits won't be saved.
- Your terminal or chat now tells you when to compare the sign-in code in your browser and when to type it in.

## [0.3.149] - 2026-12-30

### Fixed
- On Windows, when Pharaoh can't add its hooks because an app's settings aren't private to your account, install now names the folder or file and says what to change. `--doctor` points it out too. Before, install only said the hooks could not be configured.

## [0.3.148] - 2026-12-30

### Fixed
- Handoff now says when an edit wasn't saved because Pharaoh couldn't be reached, or because it came more than 30 minutes after your message. Your agent sees the reason and what to do. Before, the edit was lost without a word.
- In Claude's desktop app, a Code chat gets its Handoff, design and saved-file tools back by itself after the app replaces Pharaoh's tool list: with your next message, or within about five minutes while Claude is working. Before, they could stay missing for the rest of the chat.

## [0.3.147] - 2026-12-30

### Added
- On Windows, Pharaoh now shows your agent the components, callers and style tokens to reuse before it starts on a design request. Turn it off with `npx @pharaoh-so/mcp@latest --disable-native-context`.

### Fixed
- Handoff now works in chats that have an extra folder open, such as a notes folder outside Git. Before, its tools were missing from those chats. If a chat has two repos or worktrees open, Handoff now says why it can't pick one.
- On Windows, setting Pharaoh up as administrator no longer turns off answers from your saved files in your normal sessions. If that already happened to you, it now fixes itself.
- In Claude's desktop app, a Code chat can now ask who calls a function in your saved files. The app runs its own copy of Pharaoh beside the chat's, and that copy can't read your folder, so the question was always refused. It now goes to the chat's own copy. When Pharaoh can't answer from saved files, it says why and what clears it.
- Pins the local analyzer 0.1.24.

## [0.3.146] - 2026-12-30

### Added
- Pharaoh now updates itself on macOS and Linux. It checks npm about once a day in the background, verifies the release and runs it in your next session. If a release can't start, your last working version takes over. Turn it off with `npx @pharaoh-so/mcp@latest update --off`.
- Installing an exact version with `npx @pharaoh-so/mcp@<version> install` now keeps you on that version.

### Changed
- The README of the Pharaoh plugin in Claude's directory now says when a teammate adds a seat, and which questions need Pro after the trial.

### Fixed
- Handoff now saves your whole request, up to 480 characters, so a limit like "change only the first place" is there when you reopen the task. If part of it can't be saved, the task says so and tells the agent to ask before editing. Before, it kept one sentence and your commit and push limits, and dropped the rest without a word.
- A limit you add later, like "Continue, but leave the docs alone", now stays with the task.
- A reopened task now lists up to 8 files it changed. Before, it listed only the files from the latest edit.
- Handoff now tells you when a checkout isn't on a branch, and how to make one. Before, it told you to check your sign-in, even when that was fine.
- When Pharaoh adds a newer Claude Code version, shared notes between helper agents stay on for the version you already have.
- After an update, Pharaoh's hooks now finish updating in your first session, even on a slow connection or when your checkout doesn't have the latest commits yet. Before, design help, memory and answers from your saved files could stay off for several sessions.
- On Codex 0.177.3 to 0.180.0, helper agents connect to Pharaoh and share notes again. Before, Pharaoh stayed quiet on any Codex newer than 0.177.1.
- On Windows, install and `--doctor` now say in one line which features aren't available there yet. If Pharaoh can't confirm that its folder is private to your Windows account, it now names the folder instead of saying the analysis failed.
- Asking who calls a function in your saved files now takes about 5 seconds in a repo with 2,000 source files, down from 25. Pharaoh reads up to 8,192 files. If it runs out of time, you get the callers it can confirm so far and a count of the files it didn't read. Before, a slow computer could get no answer.
- Answers from your saved files now work in repos where Git tracks more than about 7,500 files. Before, Pharaoh couldn't read Git's list of them.
- Asking for the exact lines that call a function now finds calls inside small helper functions too. Calls inside callbacks, which may run later or never, are listed apart from the callers.
- A long list of callers is now shortened, and Pharaoh says how many it left out. Before, it refused to answer.
- Pins the local analyzer 0.1.23.

## [0.3.145] - 2026-12-30

### Added
- Ask for Pharaoh settings and the switches for Memory and PR Guard open in the chat. A flip saves at once. PR Guard's switch shows for account owners, and an app that can't draw the card gets a link to the settings page.
- A new user's first setup card starts with the same two switches.
- On the Free plan, a new Claude Code or Codex chat now tells you how many tasks Handoff saved in that checkout, with a link to open them with Pro. You see it at most once a week per repo.

### Fixed
- Handoff no longer waits on the server for every edit. One access check now covers automatic saves for up to 6 hours. Reopening saved work still checks every time.
- Two chats that reopen saved work at the same moment on a busy computer now both get it. Before, one could say that Pharaoh reached its request limit when it hadn't.
- Handoff keeps saving your edits for 30 minutes after your message, up from 5. It also keeps saving after the chat is compacted, or after Claude Code moves to another folder in the same checkout. Before, those edits were lost without a word.
- Handoff now asks again once when GitHub or Pharaoh is briefly unavailable during an automatic save. Before, that one refusal lost the save without a word.
- Memory now notices when your tests pass in many more commands, such as ones with pipes or several lines, and asks your agent to save a short note. Before, it missed most of them.
- Memory no longer counts a check as passed when the passing result came from an earlier command in the same chain. It also stopped saving commands that contain a full path on your computer.
- In worktrees made by the Claude desktop app, answers from your saved files, design cues and notices between agents now work.
- Asking who calls a function in your saved files now lists the callers Pharaoh can prove, even when part of the repo can't be traced. Before, one unreadable file could empty the whole list. A list that may be missing callers says so.
- Design help and questions about your saved files now work in repos with more than 2,048 source files. Pharaoh reads the files closest to your question first, skips tests before anything else, and says when it left files out. Before, it refused to answer.
- Asking who calls a function in your saved files no longer comes back empty because a test folder has a linked or unreadable `tsconfig.json`.
- A question about your saved files no longer fails when the first reply from Pharaoh is lost. It asks once more.
- On Windows, `pharaoh-mcp design context` now works when you run it as administrator, if you signed in as a normal user. Answers about callers from your saved files still need your AI app to run as a normal user.
- Pharaoh now keeps reconnecting until its server is back, however long your computer sleeps or the network is out. Before, it quit after about a minute, and the Claude desktop app left it off.
- Pharaoh now shuts down a minute after the app that started it closes or crashes. Before, it could keep running in the background.
- Pins the local analyzer 0.1.22.

## [0.3.144] - 2026-12-29

### Changed
- The progress bar in Pharaoh's card is now a mesh without gaps. Its color alone shows how far along it is.
- A button in Pharaoh's card that opens a page outside Claude now has an external link icon on its right.
- The first question that Pharaoh's setup card suggests is now 35 words, down from 126.

### Fixed
- When you switch Memory off in settings, the package stops asking your agent for notes and stops showing old ones. Switch it back on and both return by themselves.
- Updates that arrive while Memory is off now install fully, so answers from your saved files and Handoff keep working.
- If Pharaoh runs out of time to update its hooks, it now says so once and tries again next session.

## [0.3.143] - 2026-12-28

### Changed
- If no repo is mapped yet when you sign in, the installer no longer says "0 mapped repos" or prints a GitHub link. You pick your repos in the browser.

## [0.3.142] - 2026-12-28

### Added
- In apps that can show Pharaoh's cards, asking to set up Pharaoh now shows a card with your next step. Where the app allows it, the card updates by itself while your repo is being mapped.

### Fixed
- Two chats working on the same machine no longer lose a Handoff save, or have a resume refused, when one updates a shared Pharaoh file while the other is reading it.
- A local query is no longer refused with "Verify Pharaoh scope again" when the computer's clock is corrected backwards by a few seconds just after it was approved.

## [0.3.141] - 2026-12-28

### Fixed
- A tool call made just after a Pharaoh server update now waits for the reconnect and completes instead of failing with "Connection closed". A call that may already have run is never sent twice.

## [0.3.140] - 2026-12-28

### Changed
- Pharaoh now tells your agent when to use it: before writing new code, before changing code that something else may use, and when reviewing a diff.

## [0.3.139] - 2026-12-28

### Changed
- The instructions Pharaoh gives your agent are shorter. Nothing else changed.

## [0.3.138] - 2026-12-19

### Fixed
- In Claude Code desktop worktree sessions, local caller analysis and project memory now work instead of being refused.

## [0.3.137] - 2026-12-19

### Fixed
- Handoff now saves your first edit even after a long run of tool calls that changed nothing. Before, that edit could be lost.
- Once Pharaoh's server says your plan no longer includes Memory, saved notes stop showing on your edits. Before, they could show for up to five more minutes.

## [0.3.136] - 2026-12-15

### Fixed
- Memory now works in all the repos your plan covers when you have more than 200. Before, it could miss the ones past the first 200.
- When two chats resume Handoff work at the same time, each can get its saved edits back, even if the chat that made them closed early.
- Listing your Handoff tasks no longer tells you to update every app first. If your plan can't reopen saved work, the reply links to Setup.
- On macOS and Linux, looking up direct callers in your saved files no longer fails after `pnpm install` fills a large `node_modules` folder that Git ignores.

## [0.3.135] - 2026-12-15

### Fixed
- Running `npx @pharaoh-so/mcp@latest install` again now updates Memory in Claude Code even if the order of Pharaoh's settings there has changed. Before, Claude Code kept using the old version of Memory.

## [0.3.134] - 2026-12-15

### Fixed
- After an upgrade, the CLI can repair an oversized saved sign-in the next time you use it.

## [0.3.133] - 2026-12-15

### Changed
- On an 80×24 terminal, the installer keeps the next action and agent choices in view. Press `d` for setup details.

## [0.3.132] - 2026-12-14

### Changed
- When you sign in with many mapped repositories, the CLI can shorten the list it saves on disk and still show the full count.

## [0.3.131] - 2026-12-14

### Changed
- If you close the Handoff picker while it is saving a change, it gives the save time to finish.

## [0.3.130] - 2026-12-14

### Changed
- Pharaoh can follow edits you save in a linked Claude Code worktree. If an older installation loses its connection to the project folder, Pharaoh shows how to reconnect it.

## [0.3.129] - 2026-12-14

### Changed
- When Codex has limited capacity to start workers, selected Handoff tasks can wait in the queue for a slot.

## [0.3.128] - 2026-12-14

### Changed
- After upgrading, you can reopen a Handoff task you saved manually.

## [0.3.127] - 2026-12-14

### Changed
- From Codex, you can ask Pharaoh to continue several saved Claude tasks in one request.

## [0.3.126] - 2026-12-13

### Changed
- The installer and offline doctor show how to resume a saved Handoff task.

## [0.3.125] - 2026-12-13

### Changed
- You can connect Claude Code to Pharaoh in a linked Git worktree without connecting the other worktrees.

## [0.3.124] - 2026-12-13

### Fixed
- Signed updates keep trusted Codex hooks in their approved positions and leave removed diagnostics off.
- After a Handoff chat stops, you can review the task in the terminal and recover it. The old session can't write to the new checkpoint.

## [0.3.123] - 2026-12-13

### Added
- You can move a reviewed Handoff project between independent checkouts and return it to the original checkout.

### Fixed
- The Handoff terminal picker leaves waiting chats out of `All ready`.

## [0.3.122] - 2026-12-13

### Added
- You can resume selected Handoff tasks in Codex or Claude Code. Each task runs in its own checkout.

## [0.3.121] - 2026-12-13

### Fixed
- Codex can see saved changes on the first question while Pharaoh updates.

## [0.3.120] - 2026-12-13

### Added
- Choose which private Handoff tasks to continue in chat or from the terminal.

## [0.3.119] - 2026-12-13

### Fixed
- If a chat stops again after you resume a Handoff task, Pharaoh saves new progress to the task you selected.

## [0.3.118] - 2026-12-12

### Fixed
- Handoff can save a coding request after a verified edit even if you didn't spell out the next step. When you resume, it suggests reviewing the saved changes and affected callers.

## [0.3.117] - 2026-12-12

### Fixed
- Claude Code checks whether you installed Pharaoh for the project or for your account before looking up callers in saved files or using Project Memory.

## [0.3.116] - 2026-12-12

### Fixed
- You can resume and move Handoff tasks during a Premium trial.
- Handoff keeps your Git restrictions with the task. Repeating the consent command checks whether you still have access.
- Signed updates repair both Claude Code and Codex when you've set up both clients.

## [0.3.115] - 2026-12-12

### Changed
- Handoff saves progress by default after your first verified edit in an eligible checkout. Previous opt-outs still apply.

## [0.3.114] - 2026-12-12

### Fixed
- Handoff keeps the task current through long turns and gives access checks more time to finish when you save or resume.

## [0.3.113] - 2026-12-11

### Added
- You can move a Handoff task to another computer. Review the export, then import it into a matching checkout.

## [0.3.112] - 2026-12-11

### Added
- To enable Handoff in a checkout, send `Pharaoh handoff setup` in Claude Code or Codex. Read the notice and send `Pharaoh handoff consent` in the same chat if you agree.
- Handoff saves a private checkpoint after a verified edit. With Premium, send `Pharaoh handoff resume` in a new chat in the same client, checkout and branch.

## [0.3.111] - 2026-12-11

### Added
- With local analyzer 0.1.21, `get_blast_radius` can list direct calls to a function in your saved files, one call per row.

## [0.3.110] - 2026-12-11

### Changed
- If you connected before setup explained usage reporting, the next interactive install asks once whether to share basic usage. Answer no to keep reporting off.

## [0.3.109] - 2026-12-11

### Fixed
- Local analyzer 0.1.20 no longer reports incomplete coverage for class calls it can trace through an explicit constructor.

## [0.3.108] - 2026-12-11

### Fixed
- The feed hook retries until its deadline when another agent holds the lock. A brief delay could make you miss a notice.

### Changed
- Change review checks file metadata for dependency changes instead of hashing every file.
- The package pins local analyzer 0.1.19. npm installs it as an optional dependency.

## [0.3.107] - 2026-12-10

### Changed
- Local analyzer 0.1.18 reads the module name from CommonJS re-exports when tracing callers in saved files.

## [0.3.106] - 2026-12-10

### Added
- Claude Code suggests a Pharaoh tool the first time you search for a code symbol with `grep -r`, `rg` or `git grep`. Repeating the search runs it.
- `install` and `--doctor` warn when Node starts too slowly for Claude Code to receive notices from parallel agents.
- Setup explains what Pharaoh keeps after sign-in and tells you when diagnostics can include code or prompts.
- With runtime analytics on, Claude Code and Codex count searches after a Pharaoh answer for up to five tool calls or ten minutes. Search terms, paths and results stay on your machine.

### Changed
- By default, `install` adds Pharaoh to each client before showing the sign-in code. If sign-in times out, you can sign in on the first tool call. Run `install` again to add the hooks.
- Setup adds Pharaoh guidance and structural hints to Claude Code and Codex without asking again. It respects previous opt-outs and leaves removed guidance out.
- Local analysis uses a two-second deadline when a parser stalls. npm installs local analyzer 0.1.17 with this release.

### Fixed
- Project Memory gives Claude Code capture hooks 10 seconds to record a passing check on a busy machine, up from 3 seconds.
- Text added by a client no longer turns off Project Memory. A background task notice by itself no longer reads project history.
- Claude Code's global feed hooks use the launcher on each computer, so syncing settings no longer copies machine-specific commands.

### Removed
- The package drops skills, MCP prompts, `/plan`, `/review` and the skills' `NOTICE` file. The Claude Code plugin keeps the Grep routing hook.
- Setup removes unchanged skills and commands that Pharaoh installed. It keeps edited or unverifiable files.

## [0.3.105] - 2026-12-06

### Changed
- Pins the local analyzer 0.1.16. Its changes harden hosted mapping; saved-worktree answers are unchanged.

## [0.3.104] - 2026-12-06

### Changed
- `--logout` on a computer with no stored credentials says so, and mentions setup cleanup only when it removed a managed registration.
- A non-interactive launch from an MCP client the installer doesn't detect keeps serving and prints "Pharaoh: not signed in yet. Any Pharaoh tool call returns the sign-in steps." instead of naming Claude Code.
- `pharaoh_manage_repo` advertises only `refresh_repo`.

### Fixed
- `design context --target` for a file that doesn't exist in the checkout exits 2 and names the path, instead of printing every fact and exiting 0. A design capture over 2,048 files fails with the file count, the cap and the checkout root. Help says `--target` is relative to the checkout root and what `--search` matches.
- The daily release check records the day only after Pharaoh's server answers, so a failed request is retried.
- Design context, through the local analyzer 0.1.15, recognizes `forwardRef`, `memo(forwardRef(...))` and exported `cva(...)` components, and `export default <identifier>`.

## [0.3.103] - 2026-12-06

### Changed
- The session-start update notice this version installs names the next step in its once-a-day line: run `npx @pharaoh-so/mcp@latest install`, or ask your agent to update Pharaoh where the stable launcher is in place.
- `--inspect` prints the bundled tool catalog as JSON. An unknown top-level flag exits 1.
- `pharaoh_recon`'s description shows the object shapes `blast_radius` and `dependencies` take.

## [0.3.102] - 2026-12-05

### Changed
- `install` configures Cursor when `~/.cursor` is present: it writes the hosted MCP URL into `~/.cursor/mcp.json` (remote HTTP, not the local stdio proxy). Custom and disabled Cursor entries are preserved. A Cursor-only machine is a valid install target. The summary always prints the hosted URL for editors install does not write. Cleanup can remove a managed Cursor registration.

### Fixed
- Runtime analytics hooks no longer fail at `UserPromptSubmit` with `ERR_MODULE_NOT_FOUND` for `~/.pharaoh/runtime-observations/bundles/project-memory/hook-config.mjs`. The installed observer bundle no longer pulls package-only project-memory helpers. After this release, run `npx @pharaoh-so/mcp@latest install` (or `--runtime-enable --client …`) so settings point at the new bundle; `update` alone does not rewrite that path.

## [0.3.100] - 2026-12-04

### Added
- `--doctor` says when design guidance and first-prompt recall are off in every client because one client's project memory runtime doesn't match the Pharaoh version its hooks run. It names that client and the command that refreshes it, `npx @pharaoh-so/mcp@latest install`. `update` says the same when a client's runtime won't match and nothing will refresh it at its next session start, as when its hooks come from settings synced from another computer.
- `plugins/cursor/`: the Cursor Marketplace plugin, generated from the same skills as the Claude directory plugin (plan, review, refactor and pharaoh) with the hosted MCP server at `https://mcp.pharaoh.so/mcp`. `.cursor-plugin/marketplace.json` lists it, so Cursor reads it from this repository's link. It has no hooks or commands and isn't part of the npm package.

## [0.3.99] - 2026-12-04

### Changed
- Claude Code's Global worktree, update-notice and project-memory hooks no longer name this computer's Node or home folder. `install` writes a per-computer entry, `~/.pharaoh/bin/pharaoh-hook`, and those hooks run `"$HOME/.pharaoh/bin/pharaoh-hook" …`, so a `~/.claude/settings.json` synced between computers works on each one. Another computer's older entries (under a different home folder) stay in place, guarded so they do nothing here, until you run `install` there. A computer that uses the same home path shares this computer's entries, so the summary asks you to run `install` once on every computer that shares the settings. Codex, Windows, Local installs, native-feed and runtime-observation hooks keep their commands.
- Installs and updates accept a release only when its signed evidence verifies. The evidence carries Ed25519 and ML-DSA-65 signatures, both from keys this package pins. They cover the version, the source commit, the tarball and the exact lockfile it's installed from with `npm ci`. Without that evidence the release isn't installed, and your current version keeps running. Updates also still check npm's registry signature and Sigstore's build provenance. `install` puts this release's launcher in place. So does any update this release stages with verified evidence. From then on, the launcher checks both signatures again before it switches versions. An install that reaches this release through `pharaoh_update` from an earlier version keeps its earlier launcher until this release stages an update or `install` runs again.

## [0.3.98] - 2026-12-04

### Added
- Managed Claude Code and Codex sessions can receive checkout-local component, caller and style references on visual requests. No design enrollment or lint policy is needed. The native-context switch controls delivery.
- On visual requests, managed Claude Code and Codex can receive relevant Project Memory decisions and their recorded reasons before the first edit. A separate entry gives the reason for a matching design policy approval. The hook sends only the repository name with your sign-in and matches the evidence locally.

### Changed
- Every connection to Pharaoh (sign-in, token refresh, the MCP connection, project memory, Local authorization and feed publication) uses TLS 1.3 with one key-exchange group, the post-quantum hybrid X25519MLKEM768, set on each connection. A server or network device that won't negotiate it, or doesn't answer within 10 seconds, is refused before the request is sent, with the reason on one line, and nothing falls back to classical TLS. Updates from registry.npmjs.org are unchanged. A loopback `--server` (local development) is exempt.
- The local analyzer runs only when every one of its files matches the SHA-256 list this package ships for its exact version. A changed or missing file keeps answers hosted and prints the command that reinstalls it.
- Verified catch receipts report that the same test failed on the draft and passed after the fix. They name the test file when its path is safe to display. The receipt and its proof no longer repeat an agent-written headline.

### Removed
- Node 18, 20 and 23, and Node 24 before 24.5: their OpenSSL can't offer ML-KEM. Pharaoh needs Node 22.20 or later (24.5 or later on Node 24), and the check reads the OpenSSL version, so a Node built against an older system OpenSSL is refused too. On an older one, `install` and every command that reaches Pharaoh stop before any request or install step and say which Node to install; `--help`, `--version`, `--doctor`, `--clean`, `cleanup` and `--logout` still run. An install that updates to this release on an older Node keeps its MCP server up, answers every tool call with that line, and records it in `~/.pharaoh/runtimes/mcp/update.log`, until a newer Node runs `install` again. An installed hook on an older Node sends nothing and says the same once. Updates no longer check for Sigstore's Node versions, which the new floor covers.

### Fixed
- `install` no longer leaves Claude Code's hooks broken without a word. A Claude Code registration that `claude mcp add` wrote for an older pinned version (`npx @pharaoh-so/mcp@x.y.z` with an empty `env`) was kept silently as custom, so install skipped every Claude Code hook. It now counts as a pin `--migrate-legacy` moves, and the migrated client's hooks are rewritten. Any Pharaoh hook that still can't run because the Node or script it names is gone (Node moved, or settings copied from another machine) is named on that client's summary line, and `--doctor` counts them per client. Your own hooks are never counted or changed.

## [0.3.97] - 2026-12-03

### Added
- Design lint can require Ed25519 and ML-DSA-65 signatures on the same approved policy. Pass `--require-pq-signature` on a current Node 24 LTS installation. An older server or a missing signature makes the check fail.

### Fixed
- Opted-in Claude Code change review can retry a missed first snapshot once before the agent starts editing. The retry preserves the original capture history.

## [0.3.96] - 2026-12-03

### Changed
- Setup keeps its interactive card. Routine lookups return the answer and relevant limitations without opening a Pharaoh card or asking the agent to repeat a panel.

## [0.3.94] - 2026-11-24

### Fixed
- Claude Code keeps its verified receipt on the first edit when the home directory is reached through a symlink. Startup now uses the same installed hook path as setup, so the receipt plugin stays loaded through the final reply.

## [0.3.93] - 2026-11-24

### Fixed
- Claude Code can discover Pharaoh’s tools on the first edit even when the hosted tool list is slow. The proxy supplies the catalog shipped with the package, then asks Claude to reload the live descriptions when they become available.

## [0.3.92] - 2026-11-22

### Fixed
- In an interactive Claude Code chat, an enabled change review now shows its verified catch after the final reply, even when another Stop hook keeps Claude working. The receipt needs Claude Code to load the completion plugin. Older clients and sessions where the plugin is disabled or blocked keep the local proof without showing a receipt. For a Local installation, start Claude Code at the repository root.

## [0.3.87] - 2026-11-18

### Changed
- On macOS and Linux, the Claude Code plugin's Grep hook runs the Node.js Pharaoh was installed with, like its MCP entry and other hooks, instead of whichever `node` is first on PATH. A Node unpacked into your home folder, which isn't on Claude Code's PATH, now works for the hook too.
- A shell query made before signing in says to run the command on a computer with Claude Code, Codex or Claude Desktop, and links the other ways to connect.

### Fixed
- After you agree to restart Claude Desktop, `install` no longer waits out 30 seconds when you then say no to Desktop's own quit question. It can't see that answer, so from 2 seconds in the line reads `Waiting for Claude Desktop to quit · Enter skips`, and Enter ends the wait. A Desktop left open gets one line saying what it's missing (`No Pharaoh until you quit it and run the install again.`, or `Stays on an older Pharaoh until…` when it had Pharaoh already) and no "restart it and ask" after it. When the check for a running Desktop fails, `install` no longer takes that to mean Desktop is closed.

## [0.3.86] - 2026-11-17

### Added
- `npx @pharaoh-so/mcp pharaoh_setup --repo <name>` runs Pharaoh's setup from a shell, like the six question tools. An agent that just ran `install` can't call Pharaoh's MCP tools until its next session, so it runs setup this way in the same one.

### Changed
- `install` stops before sign-in when the computer has no Claude Code, Codex or Claude Desktop (an agent's cloud sandbox, say), and says to run it on your own computer. Before, it signed in anyway and suggested shell queries.
- The sign-in box shows the activation link with your code already in it, and says to keep the command running until sign-in is approved.
- An update (`pharaoh_update`, or `npx @pharaoh-so/mcp@latest update`) also moves any Pharaoh registration still pinned to one version onto the launcher, even when nothing newer is out, so every client on the machine follows updates. It adds no registration and leaves entries you changed alone. An agent still on a pinned version runs that version's update, so update from an agent on the launcher, or from the terminal.
- When Claude Desktop is open on macOS, `install` asks to restart it: an open Desktop saves its earlier settings over a changed registration. Desktop closes the way ⌘Q closes it, Pharaoh registers while it's closed, and Desktop opens again. Run from Desktop's own terminal, `install` can't restart it, and says to quit Desktop and run again.

### Fixed
- `install` moves a Claude Code, Codex or Claude Desktop registration still pinned to one version folder (`~/.pharaoh/runtimes/mcp/0.3.82/…`) to the stable launcher, so it follows updates. Before, a pin without an install receipt was kept as your own setting and never updated. Codex moves when its CLI is installed. Your other MCP servers, and a Pharaoh entry you changed, stay as they are. When Claude Desktop is open on macOS, `install` says to quit it and run again: an open Desktop saves its earlier settings over the change.
- A Codex registration stays install's when `codex mcp add` wrote it but a later check failed (Codex saved another setting meanwhile, say). Before, it had no install receipt, so it got no Pharaoh hooks or skills and later installs kept it as your own.

## [0.3.84] - 2026-11-14

### Added
- Pharaoh updates itself when you say so. When the session-start notice says a release is out, ask your agent to update Pharaoh (`pharaoh_update`), and the version you already run checks the release; `npx @pharaoh-so/mcp@latest update` does the same from npm's newest code, which runs before it is checked, as with `install`. The release is installed into a private folder from registry.npmjs.org. It is kept only when npm's registry signature and its Sigstore build provenance from the publish workflow of `Pharaoh-so/pharaoh-mcp` match the installed bytes, and nothing is kept when Sigstore can't be reached. It becomes active at your next session start; the running session keeps its version. `~/.pharaoh/runtimes/mcp/update.log` records each step. Windows keeps updating with `install`.
- An update notice at session start. When npm has a newer Pharaoh, the day's first Claude Code or Codex session shows one line, "Pharaoh 0.3.86 is available — you're on 0.3.84.", and every session gives your agent the update command (`npx @pharaoh-so/mcp@latest install`) and the restart step. Nothing shows while you're current, and a session never waits on the network: the proxy's daily background check keeps npm's latest in `~/.pharaoh/update-notice.json`. `install` adds the hook for each Claude Code and Codex client it connects, at a path that stays put across updates, so Codex asks you to trust it once in `/hooks`. `--logout` and `--clean` remove it. When an agent runs `install` for an existing sign-in, the output ends with "Restart … to use Pharaoh …" instead of commands that start another agent.

### Changed
- `install` prepares Pharaoh while you sign in, then shows what's left on one line, with the step and the seconds so far (`Installing Pharaoh 0.3.83 · 4s`, then `Connecting Claude Code and Codex · 5s`), erased before the summary. A new version installs from the release npx just downloaded, with npm still checking every package, and goes online only when npm's cache can't supply that exact version. Piped and CI output is unchanged.
- `install` ends with a "Try Pharaoh in:" menu of your connected Claude Code and Codex, plus Skip: ↑/↓ and Enter pick, a number picks at once, and n or Esc skips. One agent gets the same menu instead of a yes/no question. The one you pick starts with the setup prompt, and the menu collapses to "Starting Claude Code…". Without either CLI there's no menu, and piped output still prints each agent's command.
- On macOS and Linux, `install` registers Claude Code, Codex and Claude Desktop, and the saved-worktree hooks, through a stable launcher (`~/.pharaoh/runtimes/mcp/launcher-v1.mjs`) instead of the versioned runtime path, so updates change no client setting. Codex asks you to trust Pharaoh's hooks once after this install, and not after later updates. Only the version the launcher runs writes the Claude Code plugin.
- `pharaoh-mcp` depends on `sigstore` 3.1.0, loaded only when an update runs.

## [0.3.82] - 2026-11-12

### Added
- Project memory saves by itself. When a turn edits code and a check (tests, a type check, lint or a build) then passes, the session-end hook asks your agent once to end its reply with the fix or decision and why, and saves that with a procedure built from what the hooks saw: the files edited, the check command and that it passed. A turn without that proof saves nothing. The session shows each save; `npx @pharaoh-so/mcp --undo-memory` removes the last one, and `npx @pharaoh-so/mcp --disable-memory-capture` stops automatic saving (`install --memory-hooks` turns it back on). Claude Code reports a check's exit status; Codex doesn't, so there a check counts only when the test runner's own summary shows it passed. Existing installs get the hooks at their next session start; Codex asks you to trust them in `/hooks` or Settings > Hooks.
- The background memory check at session start turns memory on for each repo as soon as the server confirms it, instead of waiting for the full list, and a check cut short by a short session no longer holds the next one off for an hour.
- The edit-time memory cue now comes with project memory, with no question: when your agent edits a file a project memory cites, it shows what the memory says about that file. Existing installs get it at their next session start; Codex asks you to review and trust the new hook in `/hooks` or Settings > Hooks. The structural hints (a Pharaoh query for a code grep, a note when an edited file differs from the mapped revision) stay a separate question, reworded plainly. `npx @pharaoh-so/mcp --disable-memory-hooks` turns all of it off; `pharaoh_setup` names it. Install prints memory lines only when something fails.

### Changed
- `install` ends in four lines in the usual case: who's signed in, which agents are connected, anything that needs you (a problem, or trusting Pharaoh's hook in Codex, shown only until you've trusted it), then the next step. In a terminal the last line asks to start Claude Code or Codex with "Run the Pharaoh setup tool." as the first message: Enter starts it, and with both installed Enter picks the first. Without a terminal, or with `CI` or `NO_COLOR` set, it prints each agent's command instead. Claude Desktop has no command to start, so it gets one line: open it (restart it after a new registration) and ask. The agent runs in the same terminal after install finishes, without npx's own `npm_*` variables; your npm credentials and registry settings stay. Project memory and the CLAUDE.md line no longer report at install unless something failed.

### Fixed
- `--undo-memory` keeps its receipt when Pharaoh answers with its rate limit or a stale sign-in, so running it again finishes the undo; before, those records were left saved and the receipt was gone.

## [0.3.81] - 2026-11-11

### Added
- `install` no longer waits to learn which of your repos have project memory. It sets up the memory hooks right away; they stay quiet until the check that runs in the background at your next session start confirms a repo, and install says so in one line.

## [0.3.80] - 2026-11-11

### Added
- Project memory reaches sign-ins from before it existed. The proxy asks the server once a day, read-only, which of your repos have memory; no token rotates, and a failed check leaves your credentials untouched and retries in an hour. `install` asks too, so an existing sign-in gets the memory hooks without signing in again.
- When a Claude Code or Codex session starts, the proxy turns on the memory reminder hooks if they are missing, and says so once in a tool reply with the off command (`npx @pharaoh-so/mcp --disable-memory-hooks`). It never asks, and it leaves alone anyone who declined, Claude Code with `disableAllHooks`, and a Pharaoh hook entry you edited. Codex runs a new hook only after you review and trust it in `/hooks` or Settings > Hooks.

## [0.3.77] - 2026-11-06

### Added
- Ask your agent to find something worth building or run a codebase audit from the Pharaoh setup card. Each choice has a chat fallback.
- Request a Codebase Health baseline with `get_codebase_map` for a source-verified audit.

## [0.3.76] - 2026-11-06

### Added
- Supported NPX coding sessions can answer callers and blast radius from the saved Git worktree. The agent sees local readiness before it supplies a selector. Pharaoh's local query path keeps source, paths, selectors and results on the machine.

## [0.3.75] - 2026-11-06

### Fixed
- Setup starts with one line: "Run the Pharaoh setup tool." The tool delivers the bounded investigation guidance to the agent, and Pharaoh's in-chat card keeps agent-only instructions out of its visible text.

## [0.3.74] - 2026-11-05

### Added
- Negotiated, finite model and installation-build metadata for runtime analytics. Claude Code keeps selected-model provenance across ordinary hooks and invalidates ambiguous lifecycle changes; Codex request observations remain explicitly uncorrelated.
- Registered-hook capability and daily build refresh distinguish recognized models from clients that can support a separately validated exploration estimate. No savings numbers are bundled with the package.

## [0.3.73] - 2026-11-05

### Changed
- Setup now hands you a complete request for your agent to investigate one useful thing you could build from existing capabilities, with three verified code links and Codebase Health as an ongoing goal. The request bounds the investigation to read-only work; the setup tool returns factual status, and the npx skill supplements the request without assuming setup invokes it.

## [0.3.72] - 2026-11-05

### Changed
- First-use guidance leads with a detected code dependency and a concrete work offer, then introduces Codebase Health progress and supported project-memory capabilities without claiming unmeasured savings or passive learning. Function references remain distinct from verified calls.

## [0.3.71] - 2026-11-05

### Changed
- New managed Claude Code and Codex connections can enable runtime analytics during ordinary device sign-in. `install --skip-runtime` and `--runtime-revoke` persist the choice to keep collection off.

## [0.3.70] - 2026-11-05

### Added
- Separate opt-in runtime analytics for supported local clients. Claude Code can report finite instruction-load and Pharaoh skill events, and Codex can report model-request counts. No instruction or skill text, local paths, prompts, transcripts or tool output is sent.
- `--runtime-enable`, `--runtime-status` and `--runtime-revoke` control collection without changing project-memory choices. `--doctor` reports local status offline.

## [0.3.69] - 2026-11-05

### Fixed
- Shell commands return exit code 1 for repository and other request refusals even when the MCP result has `isError: false`. A tool blocked by a plan that allows only the codebase map returns 4. Successful searches with no matches return 0.

## [0.3.68] - 2026-11-05

### Added
- Reports the native client's configured memory reminder state independently of diagnostic content collection. Configured hooks remain separate from host trust and execution.

### Fixed
- Installer import ordering passes the standalone public package lint gate.

## [0.3.67] - 2026-11-05

### Added
- `--doctor` reports bounded local Pharaoh plugin and instruction markers offline, without sign-in, uploads or changes. Project markers stay unknown unless the user selects a verified client with `--client claude-code` and runs from a repository root. It does not inventory skills or inspect the configured package pin.

### Changed
- Local instruction and plugin observations honor an absolute `CLAUDE_CONFIG_DIR`. Unreadable or invalid plugin settings report unknown rather than absent.

## [0.3.66] - 2026-11-05

### Added
- Optional project-memory diagnostics with bounded task/action/final evidence, record-version links and background delivery. Collection starts disabled and requires a separate client choice when offered.
- Sampled usefulness feedback from the active agent, including negative outcomes and improvement suggestions, with no separate model invocation or task continuation.

### Fixed
- Diagnostic delivery preserves uncertain queued evidence, recovers dead sender leases and isolates rejected events. Old revocations affect only their original collection generation.

## [0.3.65] - 2026-11-05

### Added
- One-command developer setup: `npx @pharaoh-so/mcp@latest install`, with the bare terminal command retained as an alias. Claude Code, Codex and supported Claude Desktop installations are checked independently, including desktop-only machines.
- An exact-version managed runtime that starts through an absolute Node executable, survives npm cache cleanup and repairs damaged installations. No separate local server command is needed.
- Eight portable Codex skills and one instruction consent for the effective global Claude Code and Codex instruction files. Desktop-only Claude Code can use personal skills when plugin registration is unavailable; plugin hooks remain inactive in that fallback.

### Fixed
- Codex setup no longer depends on Claude's absence or project-memory pilot eligibility.
- Installation preserves custom, disabled and project-specific registrations, reports each client outcome, and asks before migrating legacy pinned NPX connections.
- Failed authentication keeps usable credentials; failed runtime preparation leaves client settings unchanged. Ordinary logout removes managed registrations without resetting custom Claude connections.

## [0.3.64] - 2026-11-05

### Added
- Shell commands for the six question tools: `npx @pharaoh-so/mcp <tool> --repo <name> [flags]`. Answers go to stdout for pipes and files; `--json` returns the complete MCP result, and `<tool> --help` lists flags from the bundled schema.
- CLI exit codes distinguish tool or connection errors (1), usage errors (2), sign-in required (3), and tools outside the account's plan (4). Other refusals could return 0 when the MCP result had `isError: false`. Commands use stored credentials without running setup, and mask access and refresh tokens in output.

## [0.3.63] - 2026-11-05

### Fixed
- New calls wait briefly for the existing upstream reconnect to finish. Cancellation stays local to its request, and interrupted calls are never replayed.
- Pilot stale-evidence cues bind short repository requests to the map's ownership-validated full repository header, even when credential hints omit an organization.

## [0.3.62] - 2026-11-05

### Added
- `pharaoh_setup` in the tool list served before sign-in: what's set up for the repo you're in, and the first questions to ask Pharaoh.

### Changed
- Setup ends with one thing to ask: "Run the Pharaoh setup tool", in a new conversation in your repo, instead of three sample questions.
- The interactive setup's allow rules add `pharaoh_setup`, which is read-only.

## [0.3.61] - 2026-11-05

### Changed
- Eligible project memory pilot setup recommends quiet reminders and remembers declines through upgrades. The normal authenticated MCP connection provides memory when hooks are disabled or unavailable.

### Added
- Optional pilot worktree cues suggest graph tools for structural Bash searches and flag local edits that differ from a previously consulted codebase map revision.

## [0.3.60] - 2026-11-05

### Added
- When it connects, the proxy tells Pharaoh what your agent's instruction files say about it: whether `~/.claude/CLAUDE.md` holds the line setup suggests, mentions Pharaoh another way, doesn't, or is missing, and whether setup's block is still there. In Claude Code started at a git repo's root, the same for the project's `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md` or `AGENTS.md`. Only those values are sent, never file text. A file over 64 KB, or one that isn't a regular file or can't be read, counts as unknown. Pharaoh uses this to learn whether the line leads agents to use it (privacy policy § 9, connection records).

## [0.3.59] - 2026-11-04

### Changed
- The project memory pilot uses Pharaoh's MCP tools by default. Interactive setup removes managed pilot hooks from user settings and from eligible ignored settings in the current checkout. Tracked or linked checkout hooks require manual removal.
- Use `--memory-hooks` during interactive setup to opt in to a prompt reminder for the MCP tools. Use `--disable-memory-hooks` to remove managed pilot hooks without signing in again.

## [0.3.58] - 2026-11-04

### Changed
- The ankh (☥) is gone: the Trace card's header has no mark, and the skills no longer set it as their emoji.

## [0.3.57] - 2026-11-04

### Changed
- Project memory uses compact recall by default. The agent can save one candidate during the task, and completion ends without a memory follow-up.

## [0.3.56] - 2026-11-04

### Added
- `plugins/pharaoh/`: the Claude directory plugin, generated from the same skills (plan, review, refactor and pharaoh) with the hosted connector at `https://mcp.pharaoh.so/mcp`. It has no hooks or commands and isn't part of the npm package.
- `NOTICE`: the brainstorm, debug, tdd and verify skills are adapted from [superpowers](https://github.com/obra/superpowers) (MIT, Copyright (c) 2025 Jesse Vincent). Each skill's `license:` field says so too.

### Changed
- Every tool declares `openWorldHint: false` (Pharaoh reaches only your own connected repos), and `pharaoh_account`'s description says it links the plans page.
- When a repo isn't live, and in `pharaoh_account` for free workspaces, replies link to the plans page on pharaoh.so instead of showing a price and a checkout link.
- `get_unused_code` says a Dead function's file has no import that could reach it, instead of "file not imported". An import that names other functions from the same file doesn't count, and never did.
- The Trace card draws its bars in block characters (`█ ▏ ░`) in your client's monospace font instead of solid CSS bars.
- `/review` works as before, second opinion from Codex or Claude included. It no longer calls itself "the definitive code review", and Phase 0 says that `gh pr view` asks GitHub for the open PR's target branch with your gh login.
- `/plan` says "This is a review: make no code changes during it" instead of claiming plan mode. A plain "yes" or "yes to all" still doesn't pick BIG or SMALL, so it asks once more; if the reply still doesn't pick one, or you tell it to choose, it picks and says which. `.claude/plan-review.md` adds review criteria, and your own instructions come first.
- `pharaoh:refactor` runs the six steps its description lists: module context, blast radius, reachability, dependencies, naming conflicts, and a search for the tests to change.
- Skills install from `npx-skills/`, this package's build of `skills/`.
- `pharaoh_account` only reads now: your plan, live repo and upgrade link. Switching the live repo and refreshing a repo moved to the new `pharaoh_manage_repo`, which Claude Code asks about before it runs. The interactive setup's allow rules need no change: they already list the read-only tools, `pharaoh_account` among them, and leave `pharaoh_manage_repo` out.
- Every tool has a title, and the tool descriptions say what each tool returns instead of which other tool to avoid.
- The steering that used to sit in the server instructions moved to the npx `pharaoh` skill. Registrations are pinned to a version, so it takes effect when you upgrade. Codex gets only the review skill, so it doesn't get this.
- The `pharaoh` skill's connection URL is `https://mcp.pharaoh.so/mcp` instead of `/sse`. The skill also carries the guidance that was only in the server instructions: one Pharaoh call answers what grep and file reads take many turns to piece together, load Pharaoh's tools before the first code search when your client defers them, summarize a block marked "Trace view available" instead of reproducing it, and check related repos when a change touches shared interfaces.
- The server instructions state facts: what Pharaoh maps, which tool answers which question, what the graph leaves to grep, how repos are mapped and what each account tool does. Asking Pharaoh first, not re-checking its answers with grep, surfacing and crediting its ★ blocks and the rest of that guidance now live in the `pharaoh` skill. Claude Code and OpenClaw list the skill in every session and load its body only when they use it. The Grep hook and the optional `~/.claude/CLAUDE.md` line are unchanged and apply from the start of a session.

### Fixed
- A connected project that is still mapping during normal setup now starts memory on an ordinary prompt after its mapped revision is verified.

## [0.3.55] - 2026-11-04

### Added
- Normal interactive setup and upgrades configure local project-memory hooks for accounts with an existing pilot grant. Codex uses its native hook review.

## [0.3.54] - 2026-10-24

### Added
- The interactive setup (`npx @pharaoh-so/mcp` in a terminal) asks once whether to add one line to `~/.claude/CLAUDE.md`: "In repos Pharaoh has mapped, before searching or reading files, ask Pharaoh where the relevant code is, what calls it, and whether what you need already exists." Enter means yes. In Pharaoh's adoption benchmark, Claude Code called Pharaoh first when this line was in a CLAUDE.md, and rarely when the same sentence came from the server instructions or a plugin hook.
- The line sits between `<!-- pharaoh-mcp:start … -->` and `<!-- pharaoh-mcp:end -->` markers. Setup appends that block or replaces the line inside it, and nothing else in the file changes. A symlinked file is left alone, and a proxy start (Claude Code launching the server) never asks or writes. Your answer is saved in `~/.pharaoh/claude-md-answer`, so a no stands.

### Changed
- `--clean` and `--logout` also remove that block, leaving the rest of the file byte for byte, and delete the saved answer so the next setup asks again.
- `--logout` deletes the saved credentials first, so a cleanup step that fails can't leave them behind.

## [0.3.53] - 2026-10-23

### Changed
- The Trace card is a compact receipt: the finding with its counts, a verdict such as risk, and one bar showing where the results sit (callers by module, dead or possibly unused, matches by module, code by module). The evidence opens on Details. A single-tool card is about 80px tall instead of 290 to 2,200px.
- While a tool runs, the card says what Pharaoh is doing ("Tracing callers of parseEvent…"). Caveats such as an incomplete graph or a stale map stay visible while the evidence is closed.

### Fixed
- With no `claude` CLI on PATH, `npx @pharaoh-so/mcp` stops before sign-in and says why: setup registers Pharaoh through that CLI, and the Claude desktop app's built-in Claude Code isn't on PATH. The message gives the CLI installer. It used to link the desktop app download, write the slash commands anyway and end with "Pharaoh is ready".
- When `claude mcp add` fails, setup ends without "Pharaoh is ready" and names the `claude mcp add` command to run by hand.

## [0.3.52] - 2026-10-23

### Added
- The proxy tells Pharaoh which client it serves (its `initialize` name and version) and whether Pharaoh's Claude Code plugin is enabled in `~/.claude/settings.json`, once per upstream session. Pharaoh stores it with that session, to compare adoption with and without the plugin. Nothing else is sent.

### Removed
- The `sessions` and `parallel` skills, the `/sessions` slash command and their MCP prompts (`session-decomposition`, `parallel-agents`). Claude Code and Codex now run subagents and parallel sessions on their own.
- The installer deletes the `~/.claude/commands/sessions.md` it wrote, only while it carries the `# managed-by: pharaoh-mcp` marker. A file of your own with that name, or a symlink, is kept.

### Fixed
- `npx @pharaoh-so/mcp --version` (or `-v`) prints the version and exits, as README § Custom Server says. It used to start setup: in a terminal it deleted saved credentials and signed in again against mcp.pharaoh.so; on a pipe it started the proxy.

## [0.3.51] - 2026-10-23

### Added
- Codex gets the review skill as `$pharaoh-review` in `~/.agents/skills/` when `~/.codex/` exists. No other skill and no other file there is touched.

### Changed
- The review skill's adversarial pass (Phase 3) asks the other model: Codex when run in Claude Code, Claude when run in Codex. The second reviewer is read-only, has no MCP servers, apps, plugins, hooks or web access, and uses only a subscription login. When that CLI is missing or signed out, a same-model subagent reviews instead and the review says so.
- `/review` always reaches a verdict: with no shell it reviews the diff it was given, without subagents it runs each reviewer pass itself, and the output names what was missing.

## [0.3.50] - 2026-10-20

### Changed
- Tighten Trace card spacing without shrinking text or hiding evidence.
- Stop requesting a duplicate ASCII panel when a usable Trace view is attached. Keep the complete insight available to the agent and preserve text-only output.

## [0.3.49] - 2026-10-20

### Changed
- Publish from the standalone public source repository with npm provenance, after the reviewed source passes its required checks.
- Include the test runtime needed to validate the package independently.

Security review of 2026-10-17 (findings SC-2, SC-6, SC-7, SC-8, SC-9). See README § Security for what the installer writes.

- The interactive setup allow-lists Pharaoh's six read-only tools and `pharaoh_account` by full name in `~/.claude/settings.json`, only when that file already exists, and says so. It replaces the blanket `mcp__pharaoh` rule earlier versions wrote on every start, which also auto-approved account deletion and `pharaoh_admin`. Proxy starts no longer touch permissions.
- Slash command files in `~/.claude/commands/` are written only when absent or Pharaoh's own (front-matter marker `# managed-by: pharaoh-mcp`, or the header and `$ARGUMENTS` footer of an earlier install). A user's file with the same name is kept and named in the output; symlinks are never followed.
- `~/.pharaoh` is created `0700` and set to `0700` on every start, whichever path creates it first.
- Every registration (`claude mcp add`, OpenClaw, the shipped `.mcp.json`) runs `npx @pharaoh-so/mcp@<the installed version>`. Upgrading is `npx @pharaoh-so/mcp@latest`; the interactive setup prints a hint when the registry has a newer version.
- `package.json` `repository` names the building repository. The release workflow requests npm provenance when the source repository is public; private-source releases publish without it.

## [0.3.48] - 2026-10-20

### Added
- Compact Trace views for supporting MCP App clients, with expandable evidence, yellow bars and green success markers. Existing text results remain available.
- The same static Trace resource before and after sign-in. Resource reads do not start device authentication, and view data comes only from authorized tool results.

## [0.1.5] - 2026-03-24

### Added
- Inspect mode (`--inspect`) for MCP registry validation and debugging
- Tool manifest JSON output for Glama and other MCP registries

### Fixed
- Improved error messages for connection failures

## [0.1.3] - 2026-03-23

### Added
- `inspect-tools.json` bundled in package for offline tool schema access

### Changed
- Updated `@modelcontextprotocol/sdk` to ^1.26.0

## [0.1.2] - 2026-03-22

### Fixed
- Credential file permissions set correctly on first write
- Token refresh race condition when multiple requests arrive simultaneously

## [0.1.0] - 2026-03-20

### Added
- Initial release
- Stdio-to-SSE proxy for headless Pharaoh MCP connections
- RFC 8628 device authorization flow
- Automatic token refresh
- Credential storage with restrictive file permissions (`0600`)
- `--server` flag for custom Pharaoh instances
- `--logout` flag to clear stored credentials
- Support for all 19 Pharaoh MCP tools
