# Claude Directory runbook

**Push manually only when the update gives Claude users a clear benefit.**
This guide leaves the release configuration unchanged.

## Prepare the candidate

npm can include features that don't fit the Directory. In that case, prepare
a curated candidate ref. Submit only `plugins/pharaoh` and keep local installer
hooks out of that folder.

For updates, compare the bundle with the last published commit in the portal
and set a valid version in `plugin.json` above the published version.
Record the final commit's full SHA.

## Review the exact commit

1. In GitHub Actions, open [Claude directory review](../.github/workflows/claude-directory-review.yml).
   Choose **Run workflow** on `main`.

2. Enter the final SHA in `candidate` (required). Leave the optional `prior`
   field blank for a first submission. For an update, enter the last published SHA.
   Start the run.

3. Download the JSON artifact and open `claude-directory.json`. Verify the
   candidate SHA, reviewer commit, plugin tree ID, validator version,
   and current [policy](../.github/claude-directory/policy.json) and
   [rubric](../.github/claude-directory/review.md) versions from trusted `main`.

The read-only workflow cannot control who moves a branch or tag.

| Report | Action |
| --- | --- |
| First submission | Expect no `report.prior` field and an `impact.kind` of `"no-comparison"`. Continue to specialist review if all other checks pass. |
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
account access with sample data and three working examples.

mcp.pharaoh.so needs a separate [hosted connector review](https://claude.com/docs/connectors/building/after-publishing)
with a signed-in test account.

After listing, notify Anthropic of material changes to functionality, tool or
capability descriptions, data practices, or connected endpoints.
[Policy §3.H](https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy)
applies even when only the hosted service changes.

## Select the approved commit in the portal

The portal can still detect new commits on `main` until you switch.
To isolate Claude releases, an authorized operator can use a Git tag.

1. Wait for reviews, publication requests and appeals to close. Switching
   cancels a pending publication request and can invalidate an appeal.

2. Create a new Claude-specific tag at the approved commit. Verify its SHA.
   Never move or reuse the tag.

3. In **Settings**, select the new tag under
   [Tracked branch or tag](https://claude.com/docs/plugins/submit#change-the-tracked-branch-or-tag).
   Save and check the portal scan for that SHA.

Anthropic controls the separate [Auto-publish setting](https://claude.com/docs/plugins/submit#publish-a-passing-version)
on **Overview**.

By default, request publication of each passing version with **Publish** or
**Publish update**. An Anthropic reviewer publishes it. Verify the live
version and commit in the portal.

## Policy changes, refusals and rollback

Check the [Terms](https://support.claude.com/en/articles/13145338-anthropic-software-directory-terms),
Policy and [checklist](https://claude.com/docs/plugins/pre-submission-checklist).

policy.json separates Anthropic's requirements from project rules.
review.md guides the specialist.

When either changes, recheck published and pending commits even if the files
match. Save the findings without publishing.

For a refusal, save the portal's wording and SHA. Compare the refused commit
and proposed fix under the same rules.

To roll back, restore the last known good files with a new, higher version.
Repeat the full review and approval process before submitting the new commit.
