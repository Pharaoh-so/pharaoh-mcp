# Pharaoh

Pharaoh maps your GitHub repositories into a graph of modules, functions, call relationships, endpoints, cron jobs and dependencies, for TypeScript, JavaScript, Python, C and C++. Each graph covers a repo's default branch and is re-mapped on every push to it while the repo is live. This plugin adds the Pharaoh connector, which answers questions from that graph.

## What's in the plugin

The plugin registers Pharaoh's MCP server at `https://mcp.pharaoh.so/mcp`. Its tools answer whether a function already exists, what calls it and what a change to it could break, what a module contains, what code nothing runs and how the repo is laid out.

## How to use it

Open Claude Code in a local checkout of a repo Pharaoh maps and work as usual. Claude calls Pharaoh's tools when a question fits them, such as before it changes a function or while it reviews a branch. On claude.ai and in Cowork, name the repo you're asking about.

## Connect

1. Connect the plugin's Pharaoh connector and sign in with GitHub:
   - **Claude Code:** run `/mcp` and select `plugin:pharaoh:pharaoh`.
   - **claude.ai and Cowork:** open Pharaoh in Customize > Plugins and use its Connectors tab.
2. Install the Pharaoh GitHub App on the personal account or organization that owns your code, and choose the repositories it can read: https://github.com/apps/pharaoh-so/installations/new
3. Wait for the first map. The setup page at https://mcp.pharaoh.so/setup shows its progress.

Every repo is live during the trial and on Pro. After the trial, an account without Pro keeps `get_codebase_map`, and questions about functions, callers, modules and unused code need Pro. If the account stays unpaid for 90 days after your trial or last subscription ends, updates stop and `get_codebase_map` keeps answering from saved graphs.

One Pro subscription covers every account the payer owns. It also adds a seat for each other person Pharaoh answered in those accounts in the last 30 days.

## What data it sends, and where

This is a summary. The [privacy policy](https://pharaoh.so/docs/use-pharaoh/terms-and-privacy#privacy) has the complete list of what's recorded, why and for how long.

- **To `mcp.pharaoh.so`:** each Pharaoh tool call, with the arguments Claude fills in. For repo queries, these can include a repo name, a module, function or file name, or search text. Pharaoh's 90-day usage logs for hosted tool calls include your GitHub user ID, username and tool arguments. The logs omit project memory arguments, including note text, and arguments from some refused calls. For some caller queries, the only arguments logged are options and counts. Pharaoh keeps milestones such as your first sign-in, first map and first tool call for 90 days too. The logs record rate-limit refusals and serve debugging, the audit trail, onboarding, scheduling map refreshes and product analytics. A logged text argument over 500 characters is cut to 500, though text inside a list argument is kept in full, and arguments with secret-like names such as token or password are replaced with `[REDACTED]`. Daily usage and context totals have no expiry date and stay on file as long as the related repo, account and user records do. Removing a repo from the GitHub App, renaming it or transferring it clears its totals.
- **Back to your agent:** tool results go to the agent you connect and the model provider behind it, which handle them under their own terms.
- **In server logs:** application logs of sign-ins, errors and refused requests, which can include GitHub usernames and IDs, repo names, and an IP address or user agent. They're kept for 14 days.
- **In alert records:** internal alerts can name an account, a repo or a GitHub username. They're kept for 90 days.
- **On the setup page and pharaoh.so:** a `ph_vid` cookie holds a random visitor ID, and Pharaoh records how you use these pages, including what you view and click and where you came from, for 90 days. Signing in links that visitor ID to your GitHub account.
- **When you connect:** each session records your agent's details, such as its name and version, for 90 days. Signing in shares your GitHub identity with Pharaoh, including your user ID, username, organization memberships and primary verified email. Pharaoh keeps your GitHub sign-in token, encrypted, to re-check which organizations and repositories you can reach.
- **Your email:** Pharaoh sends at most two setup emails to your primary verified address through Resend, which reports whether each was delivered, bounced, opened or clicked, and for a click, the IP address and browser that clicked. Installing the GitHub App starts its owner's Pro trial, which creates a Stripe customer for that person, as subscribing does; installing and signing in create none for the account itself. An account that already has its own Stripe customer from before Pro keeps it. Pharaoh preserves existing account contacts and Stripe emails. A confirmed admin signing in from an agent or the billing page can fill a missing account contact with their primary verified GitHub email. On the setup page, the recorded installer or personal account owner can do the same. To fill a missing email on that Stripe customer, Pharaoh uses a verified GitHub address on file for the personal account owner, installer or a recorded admin, preferring the account contact if it qualifies. For that customer, Pharaoh also sends Stripe the number of connected repos and the full name of one live repo (`owner/repository`), which may be private. Pharaoh updates both while the GitHub App is installed, and Stripe may keep them after uninstall until you reinstall the App or Pharaoh deletes the account.
- **Through the GitHub App:** Pharaoh reads the repositories you install it on and builds the graph from them. Mapping uses a temporary clone that is deleted when the job ends. The graph keeps what the code declares and how it connects, such as names, file paths, imports and calls, routes, cron schedules, signatures as written, short doc comment excerpts, top-level constant values, one-way hashes of function bodies and file history. It doesn't store source files or function bodies. Signatures, doc comments and constant values are copied from your code, so they can hold code or hard-coded values. Mapping-quality records, kept for 90 days, can include import paths a map couldn't resolve. On Pro, PR Guard checks pull requests the same way and keeps a record of each check for 90 days. The App's only write permission is posting check results to GitHub.
- **In your session:** the plugin has no hooks, scripts or skills. Claude can ask Pharaoh to refresh a repo's map or save a project note. Anyone with access to the repo in Pharaoh can read a note. Pharaoh keeps it until an account admin deletes it, GitHub confirms the repo was deleted or removed from the GitHub App, the App is uninstalled or the account is deleted. A transferred repo's notes are kept but hidden.

## Privacy

Mapping doesn't keep source files, function bodies, environment variable values, commit messages or diffs.

Uninstalling the GitHub App revokes its access and starts a 30-day retention period, after which the account's graphs and data are deleted. What stays: a record under your GitHub user ID that you unsubscribed or that your address bounced, so you're never emailed again; your own records, if you also belong to another Pharaoh account; and the payment records Stripe is required to keep. Records on their own clock, such as alert records, server logs and hosting backups, age out on it. Pharaoh runs on Render, Neo4j Aura and Cloudflare, and the [privacy policy](https://pharaoh.so/docs/use-pharaoh/terms-and-privacy#privacy) lists every provider and retention period. For a data request, email privacy@pharaoh.so.
