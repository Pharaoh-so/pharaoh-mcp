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

## Get independent review and final sign-off

Require the manual workflow and CI to pass for the final SHA.
Run the automated specialist review separately from those checks.
The specialist must be independent of the implementer.

The specialist checks the final files against the current rubric for intent,
consent, privacy, rights, disclosures and external instructions. Verify test
account access with sample data. Record three signed-in prompts, expected
answers and actual results. For each rubric question, record the full SHA,
evidence and verdict. Cite a file and line or a dated test.

Stop unless every check passes and the specialist records a passing verdict
with evidence for each question. Save the project owner's explicit sign-off
on that SHA in the release record.

Repeat the checks, specialist review and sign-off if the commit, policy or
rubric changes.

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

Require a pull request, set required approvals to **0**, dismiss stale
approvals, and require an up-to-date branch. Turn off
[Require approval of the most recent reviewable push](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#require-a-pull-request-before-merging).
Require all review conversations to be resolved.

Require all four checks and bind each to its source.

| Required check | GitHub App ID |
| --- | --- |
| `quality` | GitHub Actions `15368` |
| `review / directory` | GitHub Actions `15368` |
| `Claude Directory release gate` | GitHub Actions `15368` |
| `Pharaoh Claude Directory workflow integrity v1` | Pharaoh `2881128` |

Block force pushes and deletions. Allow no bypasses.

**Lock updates before creating the branch.** Add an active **Restrict updates**
rule for the same ref with no bypasses. Verify the effective rules, then create
the branch at the approved SHA.

Use the status check creation exception only for that commit. Remove it
immediately. Verify the lock, branch SHA and root tree. Confirm `main`
protection stayed intact.

## Require an independent check before promotion

A PR can change the workflow that reports a named GitHub Actions check.

**Keep updates locked and the portal on its existing ref.** Verify that the
effective rules for `refs/heads/claude-directory` require all four checks
from the listed App IDs before lifting the lock.

Open `Pharaoh Claude Directory workflow integrity v1` on the PR head. Confirm
that App `2881128` reported success for the current head and base.

Use `git rev-parse <sha>:.github/workflows` on each commit. For unchanged
workflows, match both tree IDs to the reviewed tree in the App's report.
Stop if any check, source or commit differs.

### When a workflow changes

Merge workflow changes through reviewed `main` first. In the caller,
`claude-directory-gate.yml`, the SHA in `jobs.review.uses` pins the reusable
reviewer.

**Keep updates locked unless App `2881128` verifies the exact transition.**
claude-directory still has the old tree. Replacing a single trusted tree or
rerunning the check cannot verify both versions.

Match the approved base SHA to the old tree in the App's report and the
head SHA to the new tree from reviewed `main`. If the App can only check
one tree, stop.

After the merge, confirm the App trusts the new tree for future promotions.

## Promote an update by pull request

1. Open a PR from this repository with base `claude-directory`. After
   retargeting, close and reopen the PR to trigger the required workflow
   and `quality`.

2. Have the specialist verify the App result and ID, the reviewer pin,
   the logs, and the single JSON report for the current run and attempt.
   Match both full SHAs and root trees to Git.

   Keep every required result, the specialist's evidence and verdict for that
   pair, and the project owner's sign-off on the PR number and both full SHAs.

   Confirm GitHub enforced the independent check on the first promotion.

3. Immediately before merge, recheck both commits and the review inputs.
   If either SHA moved, push the updated branch or close and reopen the PR
   to trigger a fresh event.

   A [rerun](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)
   reuses the old event.

   Rerun all jobs for stale reports or changed review inputs only if both
   commits still match. Verify the new report against the current head and
   base, then repeat the review and sign-off.

4. **Keep the lock until the owner has exclusive merge access.** The four
   checks do not enforce sign-off.

   Verify that only the owner can update either ref. Check team access,
   Apps, deploy keys and workflows.

   claude-directory must have just one open PR, the one the owner signed.
   Stop if auto-merge, a queue or another session could merge anything else.

5. The owner's release process must reject every other PR number and commit
   pair. Keep the lock if you can't enforce this. Hold exclusive access
   through step 6.

   Remove only **Restrict updates**. Recheck the remaining protections and
   both SHAs.

   Bind the merge request to the signed PR number. Pass the approved head
   as [GitHub's `sha` parameter](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request).

6. **Immediately restore Restrict updates** after the merge or any failed,
   interrupted or abandoned attempt. Verify the effective lock has no
   bypasses. Stop until GitHub confirms it.

7. Compare the merged root tree with the approved head. Stop on a mismatch.
   Repeat the manual workflow, specialist review and sign-off on the merged SHA.
   The published SHA can differ from the PR base.

## Save the branch and request publication

Wait for reviewer holds, appeals and pending publication requests to close.
Switching branches cancels a pending request.

Verify the repository is `Pharaoh-so/pharaoh-mcp` and the folder is
`plugins/pharaoh`.

Run these checks immediately before **Save** and again before **Publish**
or **Publish update**.

- Verify all four required checks and App IDs. GitHub must still require
  `Pharaoh Claude Directory workflow integrity v1` from App `2881128`.
  Match its result to the approved PR head and base.
- Match the protected tip to the approved `candidate.sha` and the portal's
  current published SHA to `prior.sha`. A missing prior still requires proof
  of no previous publication.
- Confirm manual publication. Recheck the workflow pin, current workflow file
  hash, script, policy and rubric hashes against the owner's sign-off.
- Recheck npm `latest`, its source commit, plugin tree and manifest version.

If anything changed or evidence is missing, stop. Establish the live version,
review the exact pair again, repeat the three examples and get fresh sign-off.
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
