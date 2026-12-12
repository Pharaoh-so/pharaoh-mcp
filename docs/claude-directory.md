# Claude Directory runbook

**Publish manually only when the update gives Claude users a clear benefit.**
Once you switch the portal, it follows `claude-directory`.
npm releases stay on `main`.

## Prepare the candidate

Open the plugin under **Submissions** in the [developer portal](https://claude.ai/directory/manage).
Record the tracked ref, scan result and full published SHA.

A passing scan alone doesn't prove a version went live.
Resolve any [appeal](#policy-changes-refusals-and-rollback)
before moving the tracked ref.

Check [Auto-publish](https://claude.com/docs/plugins/submit#publish-a-passing-version)
on **Overview**.

If auto-publish applies, turn off **Publish new versions automatically** in
**Settings** and verify the change before merging.

Submit only `plugins/pharaoh` and keep local installer hooks out of that folder.

Record the source commit for `@pharaoh-so/mcp@latest`. Compare the five plugin
files, subtree ID and manifest version. Document any changes needed
for the Directory.

For updates, compare the bundle with the last published commit in the portal
and set a valid version in `plugin.json` above the published version.
Record the final commit's full SHA.

## Review the exact commit

1. In GitHub Actions, open [Claude directory review](../.github/workflows/claude-directory-review.yml).
   Choose **Run workflow** on `main`.

2. Enter the full SHA in `candidate` and the last published SHA in `prior`.
   Leave `prior` blank only when you can prove the plugin has never gone live.
   Stop if you're unsure.

3. Download the JSON artifact and open `claude-directory.json`. Verify the
   candidate SHA, reviewer commit, plugin tree ID, validator version,
   and current [policy](../.github/claude-directory/policy.json) and
   [rubric](../.github/claude-directory/review.md) versions from trusted `main`.

Keep the run link and report. A manual run records the `main` workflow SHA in
`workflow`. A pull request run records the commit pinned by the
[caller](../.github/workflows/claude-directory-gate.yml).

Both load the script, rules and rubric from the public `main` commit in
`reviewer`. Record the pin and the SHA-256 of the current review workflow
file on `main` separately.

| Report | Action |
| --- | --- |
| First publication | Expect no `report.prior` field and an `impact.kind` of `"no-comparison"`. Continue to specialist review if all other checks pass. |
| Update | Hold the update unless `report.prior` identifies the supplied SHA and the report includes a valid fingerprint comparison. |
| Wrong commit, missing required evidence or failed check | Hold the submission. Keep one report with the file, rule, evidence, owner and fix. |
| Matching fingerprints | Skip version-only releases. Check findings for repository attributes that affect the archive. |
| Different fingerprints | Inspect the changed files and resolve warnings before specialist review. |

The fingerprint covers file paths, modes and bytes.
plugin.json contributes everything except its valid version value.

## Get independent approval

Require a passing manual workflow, passing CI and fresh approval from an
independent specialist for the final SHA. Repeat all three if the commit,
policy or rubric changes.

The specialist checks the final files against the current rubric for intent,
consent, privacy, rights, disclosures and external instructions. Verify test
account access with sample data. Record three signed-in prompts, expected
answers and actual results with the approval.

mcp.pharaoh.so needs a separate [hosted connector review](https://claude.com/docs/connectors/building/after-publishing)
with a signed-in test account.

After listing, notify Anthropic of material changes to functionality, tool or
capability descriptions, data practices, or connected endpoints.
[Policy §3.H](https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy)
applies even when only the hosted service changes.

## Protect the branch once

Start with an approved commit from `main` that passed CI and the manual review.
Confirm `claude-directory` doesn't exist. Apply an active ruleset only to
`refs/heads/claude-directory`.

Require a pull request, one approving review, dismissal of stale approvals,
and an up-to-date branch. Require `quality` and `Claude Directory release gate`
from GitHub Actions. Block force pushes and deletions. Allow no bypasses.

Check the effective rules before creating the branch at the approved SHA.
Use the status check exception for branch creation only.

Remove it immediately. Verify the rules, branch SHA and root tree.
Confirm `main` protection stayed intact.

## Promote an update by pull request

1. Open a PR from this repository with base `claude-directory`. The gate compares
   the head with the base. If you changed the base and `quality` is missing,
   close and reopen the PR.

2. A PR can change its own caller. Have the specialist inspect the actual
   workflow, pin, logs, and single JSON report for the current run and attempt.
   Match both full SHAs and root trees to Git. Keep both passing checks and
   the approving review's commit ID. Verify the rules on the first promotion.

3. Immediately before merge, recheck both commits and the review inputs.
   If anything changed or the report is stale, rerun all jobs and renew approval.

4. Compare the merged root tree with the approved head. Stop on a mismatch.
   Run the manual review on the merged SHA and get independent approval.
   The published SHA can differ from the PR base.

## Save the branch and request publication

Wait for reviewer holds, appeals and pending publication requests to close.
Switching branches cancels a pending request.

Verify the repository is `Pharaoh-so/pharaoh-mcp` and the folder is
`plugins/pharaoh`.

Run these checks immediately before **Save** and again before **Publish**
or **Publish update**.

- Match the protected tip to the approved `candidate.sha` and the portal's
  current published SHA to `prior.sha`. A missing prior still requires proof
  of no previous publication.
- Confirm manual publication. Recheck the workflow pin, current workflow file
  hash, script, policy and rubric hashes against the approval.
- Recheck npm `latest`, its source commit, plugin tree and manifest version.

If anything changed or evidence is missing, stop. Establish the live version,
review the exact pair again, repeat the three examples and get fresh approval.
Restart the whole check before acting.

For the initial switch, enter `claude-directory` under
[Tracked branch or tag](https://claude.com/docs/plugins/submit#change-the-tracked-branch-or-tag)
in **Settings**.

After saving, verify the scan passed for the approved SHA and manifest version.
Request publication, then confirm the public listing and portal show the
approved release.

## Policy changes, refusals and rollback

Check the [Terms](https://support.claude.com/en/articles/13145338-anthropic-software-directory-terms),
Policy and [checklist](https://claude.com/docs/plugins/pre-submission-checklist).

policy.json separates Anthropic's requirements from project rules.
review.md guides the specialist.

When either changes, recheck published and pending commits even if the files
match. Save the findings without publishing.

Save the decision, SHA, deadline and case link.

To dispute a refusal or rejection, use [Appeal this decision](https://claude.com/docs/plugins/submit#appeal-a-refusal-or-a-rejection)
once. Contact Anthropic if the control is missing.

A new tracked commit ends a refusal appeal. If Anthropic grants the appeal
first, that version goes live.

Appeal a rejection before editing or resubmitting. If it stands, read
**Requested changes**, put any fix through the protected PR and choose
**Resubmit for review**.

To roll back, restore the last known good files with a new, higher version.
Repeat the full review and approval process before submitting the new commit.
