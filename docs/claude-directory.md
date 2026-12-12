# Claude Directory runbook

**Review the exact plugin commit before submitting it to the Claude Directory.**
The manual reviewer is read-only. The plugin portal on claude.ai decides
whether to accept a submission.

mcp.pharaoh.so needs a separate [hosted connector review](https://claude.com/docs/connectors/building/after-publishing)
with a signed-in test account.

## Run a manual review

1. Copy the candidate's full commit SHA. For an update, also copy the SHA of
   the last release the portal published.

2. In Actions, open the [review workflow](../.github/workflows/claude-directory-review.yml)
   on `main`. Choose **Run workflow** and enter the SHAs from step 1.

3. Match the reported commits to your inputs. Save the report even on failure,
   including the reviewer commit, plugin tree ID, validator version,
   [policy](../.github/claude-directory/policy.json) and
   [rubric](../.github/claude-directory/review.md) versions from trusted `main`.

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

Check whether a material change requires notice under the
[Directory Terms](https://support.claude.com/en/articles/13145338-anthropic-software-directory-terms).

## When the rules change

Check the Terms, [Policy](https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy)
and [checklist](https://claude.com/docs/plugins/pre-submission-checklist).

policy.json distinguishes Anthropic's requirements from stricter project rules.
review.md covers human judgment. Review and version changes to either file
independently on `main`.

Recheck the published commit and pending candidates even if the files match.
Save a clean report without publishing. Hold any candidate with new findings.

## Refusals and appeals

Keep the portal's wording with the refused SHA. If the cause is unclear,
record it as unknown. Compare the refused commit and proposed fix under
the same current rules.

While an appeal is open, hold publication and keep the tracked branch or tag
fixed. Record the decision before resuming.

## Proposed weekly releases (inactive)

Under this proposal, an early manual run would follow the same steps as the
weekly check. Activation requires separate approval.

1. Compare the candidate with the last publication. Keep intentional differences
   in explicitly curated Claude files.

2. Prepare the final artifact with its own version for the protected
   `claude-directory` branch. npm releases and merges to `main` must keep
   working during a Claude reviewer outage.

3. Require passing CI and independent review of that exact artifact against
   the latest policy and rubric. Before advancing the branch, verify the commit,
   parent, rules and approval still match. Rerun checks and review on any
   mismatch. Never bypass either check.

4. Keep one report per blocked candidate with the file, evidence, rule, owner
   and next action. Update it on repeat failures without another alert or
   release. Retry only transient errors, up to a preset limit.

### Rollback under the proposal

Hold scheduled and early runs. Review the last known good files as a fresh
candidate under current rules. All release checks and appeal holds apply.

After publication, verify the restored release in the portal and keep it
selected until a reviewed replacement is ready.
