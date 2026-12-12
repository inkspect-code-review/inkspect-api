# Changelog

Record every code, fix, documentation, configuration, test and maintenance change
under `Unreleased` with its actual date. Use Added/Changed/Fixed/Removed sections
as appropriate. The package's `0.1.0` version is not a claim of a tagged release.

## Unreleased

- 2026-12-12 — Accept explicit `@inkspectbot apply` replies on current GitHub suggestions. Check live push access and the original review before committing the displayed edit once on the pinned PR head. Add a dedicated message intent and migration.

- 2026-12-12 — Link delivered inline findings once in GitHub summaries, including findings with verified source ranges and review rule links. Retain details when delivery is unconfirmed.

- 2026-12-12 — Skip the duplicate completion notice on the first PR report. Keep follow-up notifications and command replies when the report changes.

- 2026-12-11 — Conclude completed GitHub review checks from the configured finding severity threshold. Coverage gaps stay in the report. Cancel a check if its report belongs to a different or stale revision.

- 2026-12-10 — Publish the first manually requested review directly in its progress comment when automatic reviews are off. Omit empty finding counts from PR summaries.

- 2026-12-10 — Finish requested GitHub reviews in the existing acknowledgment and link to the updated report once.

- 2026-12-10 — Show the rerun command only on the last inline finding published in each GitHub review.

- 2026-12-10 — Accept `@inkspectbot review` in pull request comments and show it in review instructions. Existing GitHub App mentions still work.

- 2026-12-08 — Submit a GitHub review for completed reports with no new inline comments, including reviews with zero findings.

- 2026-12-07 — Allow authorized PR review comments to start a manual review when automatic reviews are disabled.

- 2026-12-07 — Keep a moved finding eligible for a new inline comment when the diff cannot confirm its original enclosing method.

- 2026-12-06 — Raise the default automatic review limit from 5 to 20 rounds per pull request and resume eligible paused reviews.

- 2026-12-06 — Update one PR summary across rounds, submit new inline findings together, and reuse open threads for matching findings in a moved code scope.

- 2026-12-06 — Pause automatic reviews per pull request at a configurable workspace limit, with a default of five rounds and a manual review command.

- 2026-12-05 — Identify published PR summaries by report and synchronize participant feedback in the PR conversation.

- 2026-12-05 — Wake thread synchronization on inline replies and allow hosts to process finding feedback independently of review requests.

- 2026-12-05 — Give each reviewed PR head a numbered GitHub comment from queueing through completion. Anchor single-line prose on an adjacent changed line when its reported coordinate is blank context and the edit is unambiguous.

- 2026-12-05 — Allow worker hosts to pass optional error reporting settings to the Rust subprocess.

- 2026-12-05 — Synchronize resolved and reopened GitHub finding threads for existing and new pull request reviews.

- 2026-12-04 — Skip description generation for empty default-branch trees and recognize previously indexed empty branches.

- 2026-12-04 — Resolve verified PR findings using a dedicated repository-scoped GitHub App token and confirm the resulting thread state.

- 2026-12-03 — Preserve the published pull request report during subsequent reviews and update the progress comment when the pull request closes.

- 2026-12-02 — Supply workspace rules and searchable documents independently of PR titles.

- 2026-12-02 — Include authorized workspace Knowledge Center passages in pull request reviews.

- 2026-12-01 — Allow hosts to disable repository size admission and to time out inactive index and review workers while giving progressing jobs time to finish.

- 2026-11-28 — Use localized report labels when linking inline findings, publishing check results and resolving review threads.

- 2026-11-28 — Store the workspace review language and pass it to new pull request reviews.

- 2026-11-28 — Store the workspace review language and use localized labels when publishing GitHub reviews, checks and thread resolutions.

- 2026-11-28 — Allow a local retrieval transport alongside customer-provided model credentials.

- 2026-11-28 — Persist pull request states from webhooks, hydrate historical PRs, and read reviewed revisions through scoped GitHub access.

- 2026-11-28 — Read older review jobs in bounded pages from current and legacy storage.

- 2026-11-27 — Allow model-specific output limits for pull request review admission.

- 2026-11-27 — Add optional on-demand review workers for parallel pull requests with job ownership and release draining.

- 2026-11-27 — Use the configured worker runner for indexing and context queries, and allow a retrieval-only transport alongside a customer model credential.

- 2026-11-27 — Allow an edition to serve an additional read-only chat index after signed request validation.

- 2026-11-27 — Let review workers update the existing pull request summary with the current stage of a running review.

- 2026-11-27 — Save the workspace diagram direction with new pull request reviews. Existing workspaces default to top-to-bottom diagrams.

- 2026-11-27 — Allow worker integrations to handle automatic pull requests before admission.

### 2026-11-26

#### Changed

- Trace a GitHub webhook through the pull request and engine workers and document how to run the HTTP service locally.

- Condense API startup, worker activation and automatic review settings in the README.

- Refresh the shared authentication library with support for additional OAuth providers.

### 2026-11-25

#### Fixed

- Continue interrupted vector indexing on the pinned revision and allow review workflows to prepare optional index context in the background.
- Finish publishing a review when GitHub lets the installation reply to an earlier finding but reserves thread resolution for a collaborator.

#### Added

- Allow fix policies to grant repository members access to manual fixes during admission, execution and publication.

### 2026-11-23

#### Changed

- Share the engine document embedding rate directory across concurrent worker jobs.

- Coalesce default-branch PR merges into one index refresh an hour after the latest merge, skipping repositories already refreshed manually.

- Honor an optional indexing size limit on each registered repository.

### 2026-11-22

#### Added

- Store account email preferences and expose device management for self-hosted accounts.

#### Fixed

- Open a fresh GitHub check for each re-run and explain when a review reaches its inference budget.
- Allow the host to configure separate budgets for managed reviews and other operations.
- Reuse the first verification reply on a finding thread when a later review retries closing it.

- Publish the full finding range on GitHub when its lines are visible in the PR diff.
- Read earlier findings with access to their original commits so verified repairs can resolve the corresponding conversations.

### 2026-11-21

#### Changed

- Expose saved index coverage for visible, connected repositories in the workspace.

- Recognize Bedrock GPT-6.2 Sol Global pricing when measuring review costs.

- Refresh the chat dependency to identify individual findings for issue drafts.
- Refresh the shared chat dependency with text-only input guidance and optional product guides.

#### Fixed

- Preserve finding details when a PR summary cannot be matched to its inline comments.
- Reconcile GitHub check re-runs and completed dashboard reviews against the same pull request and revisions. Link inline findings from the PR summary and keep full details for findings without a comment.

### 2026-11-20

#### Added

- Verify earlier bot findings on subsequent PR reviews and reply with the repair and a source link before resolving the GitHub conversation.

#### Fixed

- Bind fix eligibility and latest-review lookup to the reviewed PR head and target branch. Older reviews without a recorded target require a new review.
- Restore the queue schema fixture used by PostgreSQL metadata and indexing tests.

### 2026-11-19

#### Added

- Allow host applications to supply a review/fix executor and an authenticated loopback model transport without forwarding upstream credentials to the engine. Default and customer-key execution remain unchanged.

### 2026-11-17

#### Fixed

- Report excluded authors, disabled automation, drafts and unscheduled reviews instead of implying that a review will start.

- Allow fixes when only the target branch advances; link changed PR heads to their latest scoped review.

- Disable fix readiness when the reviewed head or target branch differs from the live PR.

- Distinguish closed, draft, changed-commit and changed-target-branch reasons when an auto-fix cannot start.

#### Added

- Allow applications to extend fix request validation and present execution-specific diagnostics without changing default admission rules.

#### Changed

- Upgrade Next.js and eslint-config-next to 16.4.6.
- Refresh shared review history to include stored open finding counts and severity indicators.
- Refresh the shared review-model catalog used by provider validation and credential handling.

### 2026-11-15

#### Changed

- Refresh shared authentication to remember the last completed sign-in method.

### 2026-11-07

#### Added

- Let edition policies run background work within the engine's existing active
  generation, capacity and graceful drain lifecycle. Standby, draining and busy
  workers do not start that work; in-flight operations remain counted until done.

### 2026-11-05

#### Added

- Allow autofix publishers to include a co-author in fix commit messages.
- Allow review policies to explain blocked admissions and waiting jobs in the PR summary and a failed check.
- Save pull request titles with reviews and show queued and paused reviews in GitHub checks.

- Apply a configurable workspace severity threshold to new GitHub review checks, defaulting to P0.

- Publish an Inkspect check for each PR review, showing progress, critical findings and incomplete or failed reviews.
- Workspace PR author exclusions for automatic reviews, replies and fixes, with live rechecks, cancellation and resumption.

#### Fixed

- Link continuing inline findings to their original open discussions from the PR summary across pushes and review reruns.

### 2026-11-04

#### Added

- Route instance AI requests through the Inkspect provider when selected at installation (2026-11-04).

- Initial self-hosted API and shared review workers source snapshot with independent setup and automated checks.
- MIT license, contribution and community guidelines, security/support policies,
  issue forms, a pull-request checklist and dependency-update configuration.
- Pull-request title validation matching the review engine's commit notation.

#### Changed

- Standardized the initial commit subject and future commit/PR titles as
  `type(scope): short imperative description` (maximum 72 characters).
- Included the approved MIT license and contribution documentation in packaged
  source artifacts; removed the provisional license marker.

#### Fixed

- Treat repositories without commits as an empty indexing result; preserve permission failures and allow retry after the first commit.
