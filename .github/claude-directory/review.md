# Review the Pharaoh plugin

**A green run covers local checks only.** The workflow reads one commit. It cannot publish, change the listing or authorize a release.

## Run a review

Open **Actions → Claude directory review → Run workflow** on `main`.

1. candidate takes a full public commit ID.
2. prior takes an optional commit ID, branch or tag such as `refs/tags/v1.0.0`.

Other workflows can call the reviewer. Replace the placeholder with a full commit ID.

```yaml
jobs:
  review:
    permissions:
      contents: read
    uses: Pharaoh-so/pharaoh-mcp/.github/workflows/claude-directory-review.yml@<40-character commit ID>
    with:
      candidate: ${{ inputs.candidate }}
      prior: ${{ inputs.prior }}
```

Each run reads the script, rules and checklist from one commit on public main. It reads the plugin from the same public repository, even when another repo calls it.

## Read the report

Download the JSON artifact, even on a failed run. Check the reviewer and candidate IDs first.

1. status tells you whether local checks passed, found a blocker or ran into missing evidence.

2. findings lists file paths and line numbers where available.

3. validator lists Claude Code warnings, errors and advice.

4. impact compares the two bundles. The fingerprint ignores only the manifest version value.

Equal fingerprints can get different results when repository attributes, rules or tools change. GitHub's archive may also differ from the local estimate.

Pharaoh allows five regular files and one exact connector configuration. These limits are local. The command scan cannot establish why the Directory reached a decision.

## Specialist review

Rubric version 2026-12-12.1

For each question, record the commit, evidence and verdict. Cite a file and line or a dated test. Mark gaps open. Keep account credentials and customer data out of reports.

1. **What did the user ask for?** Match each tool description to its behavior. Identify the user's consent for each external call or side effect. Check for instructions to run other programs, fetch new instructions, hide behavior or interfere with other tools. Read the full text, including links and commands the local rules missed.
2. **What leaves the session?** Compare the README and privacy links with a signed-in trace from connection through the first tool call. Account for each field, recipient, purpose, retention period and deletion path. Check that the tool needs the data and leaves unrelated context alone.
3. **Who owns it?** Verify rights to distribute the software, docs and artwork. Check control of connected resources or approval of the connector. Verify support and security contacts, troubleshooting steps and current product claims.
4. **Can a reviewer reproduce it?** Confirm access to a standard account with sample data. Run three distinct prompts on a sample repo. Record the exact prompts, expected answers and actual results. Test the hosted service separately, including authentication, tool annotations, permissions and error messages.
5. **What changed since the last listing?** Compare capabilities, tool descriptions, data use and endpoints. Record whether section 3.H requires notice and why. Include changes outside the plugin folder. Check portal validation, scan status and any holds separately.

Read the [Terms][terms], [Policy][policy] and [checklist][guide] before each release review. If a source has changed, update its date, the affected rules and tests in a reviewed PR.

Bump the [policy version](policy.json) for rule changes and the rubric version for judgment changes.

[terms]: https://support.claude.com/en/articles/13145338-anthropic-software-directory-terms

[policy]: https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy

[guide]: https://claude.com/docs/plugins/pre-submission-checklist
