# Claude Directory runbook

**Review the exact plugin commit before submitting it to the Claude Directory.**
The manual reviewer is read-only.

mcp.pharaoh.so needs a separate [hosted connector review](https://claude.com/docs/connectors/building/after-publishing)
with a signed-in test account.

## Run a manual review

1. In GitHub Actions, open [Claude directory review](../.github/workflows/claude-directory-review.yml).
   Choose **Run workflow** on `main`.

2. Enter the full commit SHA in `candidate` (required). To compare releases,
   enter the last published SHA in `prior` (optional). Start the run.

3. Download the JSON artifact and open `claude-directory.json`. Match the
   commits to your inputs. Save the report even on failure. Check the reviewer
   commit, plugin tree ID, validator version, and versions of the
   [policy](../.github/claude-directory/policy.json) and
   [rubric](../.github/claude-directory/review.md) from trusted `main`.

## Read the report

| Finding | Action |
| --- | --- |
| Missing evidence, wrong commit or incomplete checks | Hold the candidate. Resolve the gap and run a fresh review. |
| A rule blocks a file | Read the cited rule and inspect the file at the reported commit. Fix the cause and review the new SHA. |
| Local checks pass | Read the warnings and complete the rubric. Record evidence for each open question before portal review. |
| Matching fingerprints | Skip publication. A version bump alone leaves the fingerprint unchanged. |
| Different fingerprints or no prior release | Inspect the full bundle. A change can affect users even when the version stays the same. |

The fingerprint covers paths, modes and bytes in `plugins/pharaoh`.
plugin.json contributes everything except its valid version value.

Read the findings even on a match. Repository attributes can change what
goes into the archive.

For the human review, check intent, consent, privacy, rights, disclosures and
external instructions. Verify that reviewers can access sample data and run
three working examples.

After listing, [Policy §3.H](https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy)
requires you to notify Anthropic of material changes to functionality, tool or
capability descriptions, data practices, or connected endpoints.

## When the rules change

Check the [Terms](https://support.claude.com/en/articles/13145338-anthropic-software-directory-terms),
Policy and [checklist](https://claude.com/docs/plugins/pre-submission-checklist).

policy.json distinguishes Anthropic's requirements from stricter project rules.
review.md covers human judgment. Review and version changes to either file
independently on `main`.

Recheck the published commit and pending candidates even if the files match.
Save a clean report without publishing. Hold any candidate with new findings.

## Portal publication and appeals

Anthropic controls the [Auto-publish setting](https://claude.com/docs/plugins/submit#publish-a-passing-version)
on **Overview**.

By default, select **Publish** to ask an Anthropic reviewer to publish each
passing version. Verify the live version and commit in the portal.

While approval or an appeal is pending, hold publication and keep the tracked
branch or tag fixed. Record the decision before resuming.

Keep the portal's wording with the refused SHA. If the cause is unclear,
record it as unknown. Compare the refused commit and proposed fix under
the same current rules.

## Proposed weekly check (inactive)

Weekly checks and early manual runs could only advance a reviewed candidate.
Activation requires separate approval.

1. Compare against the last published version. Keep intentional differences
   in explicitly curated Claude files. Local installer hooks stay out of the
   Claude bundle.

2. Prepare the final artifact with its own version for the protected
   `claude-directory` branch. npm releases and merges to `main` must keep
   working during a Claude reviewer outage.

3. Require passing CI and independent review of that exact artifact against
   the latest policy and rubric. Before advancing the branch, verify the commit,
   parent, rules and approval still match. Rerun checks and review on any
   mismatch. Never bypass either check.

### Blocked candidates

Keep one report per blocked candidate with the file, evidence, rule, owner
and next action. Retry only transient errors, up to a preset limit.

Match blocks by effective bundle content, reviewer, rules and relevant inputs
such as archive attributes. For the same block, skip retries, alerts and releases
even if the npm SHA or version changes.

Run a fresh review when any of those inputs change or an operator requests
a recheck with new evidence.

### Rollback under the proposal

Hold scheduled and early runs. Review the last known good files as a fresh
candidate under current rules. All release checks and appeal holds apply.

After publication, verify the restored release in the portal and keep it
selected until a reviewed replacement is ready.
