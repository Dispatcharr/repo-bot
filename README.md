# repo-bot

Org-internal GitHub Actions for the Dispatcharr project.

## Actions

Each action writes a workflow step summary with its decisions, reasons, and recorded operations. Skips and failures are included, as are operations completed before a failure. Dry-run summaries identify simulated changes. Large summaries limit the number and length of entries and report when entries are omitted.

`template-enforcer`, `branch-guard`, and `comment-collapse` support `schedule` and `workflow_dispatch` in addition to their existing single-item events. Batch runs fetch all pages of open items before making changes. `branch-guard` scans PRs; the other two use `event-type` (`issue`, `pull_request`, or `any`, default `any`). Closed items are not scanned. Every scan evaluates the entire open backlog, so test with `dry-run: 'true'` before enabling enforcement on a schedule.

Template and branch enforcement reuse bot-authored, action-marked comments instead of posting duplicates. When an item passes again, their marked warning comments are removed, including any configured compliance marker. Existing unmarked comments are left alone. Template warning ownership is scoped to the configured checks, match mode, event type, and compliance marker; changing those settings does not remove warnings from the old configuration. Item failures are reported without preventing the remaining items from being processed.

For example, replace a PR-target trigger with this workflow (no PR checkout is needed):

```yaml
on:
  schedule:
    - cron: '*/30 * * * *'
  workflow_dispatch:

concurrency:
  group: repo-bot-batch
  cancel-in-progress: false

jobs:
  enforce:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/create-github-app-token@v1
        id: app-token
        with:
          app-id: ${{ secrets.BOT_APP_ID }}
          private-key: ${{ secrets.BOT_PRIVATE_KEY }}
      - uses: Dispatcharr/repo-bot/actions/template-enforcer@v1
        with:
          github-token: ${{ steps.app-token.outputs.token }}
          event-type: pull_request
          required-markers: '### Description,### Testing'
          enforcement: comment-only
          compliance-marker: repo-bot:pr-compliance
          dry-run: 'true'
      - uses: Dispatcharr/repo-bot/actions/branch-guard@v1
        with:
          github-token: ${{ steps.app-token.outputs.token }}
          allowed-targets: 'main,release/*'
          dry-run: 'true'
```

The App token needs Issues and Pull requests read/write permissions for these operations. Workflows run the version referenced by `uses`; consumers must select a release containing the batch implementation. Avoid running both scheduled and event-triggered enforcement concurrently, which can race when creating comments.

### template-enforcer

Enforces issue templates and directs non-compliant items to the template chooser.

```
uses: Dispatcharr/repo-bot/actions/template-enforcer@v1
```

#### Inputs

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `github-token` | yes | | Installation token for the bot GitHub App |
| `dry-run` | no | `false` | Report proposed operations without writing changes |
| `event-type` | no | `any` | Limit this job to one event type: `issue`, `pull_request`, or `any` |
| `required-markers` | no | `''` | Comma-separated strings that must all appear in the body. Matching ignores case, repeated whitespace, ANSI escape sequences, and non-ASCII characters after Unicode normalization. |
| `required-labels` | no | `''` | Comma-separated label names that must all be present |
| `required-type` | no | `''` | Comma-separated type names; item type must match one of them |
| `match` | no | `all` | How to combine checks: `all` (every configured check must pass) or `any` (at least one must pass) |
| `enforcement` | no | `close` | What to do with non-compliant items: `close`, `lock`, `close-and-lock`, `comment-only` |
| `lock-reason` | no | `off-topic` | Lock reason when enforcement includes `lock`: `off-topic`, `too heated`, `resolved`, `spam` |
| `close-comment` | no | built-in message | Comment posted on non-compliant items; `{new-issue-url}` is replaced with the repo's template chooser URL |
| `compliance-marker` | no | `''` | Hidden marker appended to a non-compliance comment. Configure the same marker in `pr-freshness` to make unresolved compliance a freshness condition. |
| `bypass-for-members` | no | `false` | If `true`, skip enforcement when the item author is a repository collaborator |

#### Usage

Two jobs in one workflow, each gated to its event type:

```yaml
on:
  issues:
    types: [opened, reopened]
  pull_request:
    types: [opened, reopened]

jobs:
  enforce-issues:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/create-github-app-token@v1
        id: app-token
        with:
          app-id: ${{ secrets.BOT_APP_ID }}
          private-key: ${{ secrets.BOT_PRIVATE_KEY }}
      - uses: Dispatcharr/repo-bot/actions/template-enforcer@v1
        with:
          github-token: ${{ steps.app-token.outputs.token }}
          event-type: issue
          required-markers: "### Describe the bug,### Steps to Reproduce"
          enforcement: close-and-lock

  enforce-prs:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/create-github-app-token@v1
        id: app-token
        with:
          app-id: ${{ secrets.BOT_APP_ID }}
          private-key: ${{ secrets.BOT_PRIVATE_KEY }}
      - uses: Dispatcharr/repo-bot/actions/template-enforcer@v1
        with:
          github-token: ${{ steps.app-token.outputs.token }}
          event-type: pull_request
          required-markers: "### Description,### Testing"
          enforcement: comment-only
          compliance-marker: repo-bot:pr-compliance
```

When a PR event fires, `enforce-issues` exits immediately (wrong event type) and vice versa. `required-markers` should match section headings from your templates.

When `compliance-marker` is configured, the action appends it as an HTML comment whenever an item fails its configured checks. Pair it with `pr-freshness` to close inactive PRs whose compliance remains unresolved. The marker is action-owned and is not part of the consumer's visible `close-comment` text.

To override the default comment, use the `close-comment` input. `{new-issue-url}` is replaced with a link to the template chooser:

```yaml
      - uses: Dispatcharr/repo-bot/actions/template-enforcer@v1
        with:
          github-token: ${{ steps.app-token.outputs.token }}
          event-type: issue
          required-markers: "### Describe the bug"
          enforcement: close
          close-comment: |
            Please open a new issue using one of the [available templates]({new-issue-url}).
            Issues opened without a template are closed automatically.
```

---

### comment-collapse

Minimizes (collapses) bot comments on an issue or PR. Useful as a first step in workflows that re-post updated status comments.

```
uses: Dispatcharr/repo-bot/actions/comment-collapse@v1
```

#### Inputs

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `github-token` | yes | | Bot installation token with Issues read/write permission |
| `dry-run` | no | `false` | Report matched comments without changing them |
| `event-type` | no | `any` | Process issues, PRs, or both; batch scans include only open items |
| `mode` | no | `minimize` | What to do with matched comments: `minimize` or `delete` |
| `reason` | no | `OUTDATED` | Minimize classifier (only used when `mode` is `minimize`): `OUTDATED`, `RESOLVED`, `DUPLICATE`, `OFF_TOPIC`, `SPAM`, `ABUSE` |
| `filter-login` | no | `''` | Only collapse comments by this login. If blank, collapses all comments where `user.type` is `Bot`. |
| `bypass-for-members` | no | `false` | If `true`, skip collapsing when the item author is a repository collaborator |

#### Usage

```yaml
steps:
  - uses: actions/create-github-app-token@v1
    id: app-token
    with:
      app-id: ${{ secrets.BOT_APP_ID }}
      private-key: ${{ secrets.BOT_PRIVATE_KEY }}

  - uses: Dispatcharr/repo-bot/actions/comment-collapse@v1
    with:
      github-token: ${{ steps.app-token.outputs.token }}
      reason: OUTDATED

  # ... post a fresh comment after collapsing old ones
```

For batch cleanup, use the same scheduled/manual triggers shown above and optionally set `event-type: pull_request`. All pages of comments are processed. With the default filter, this affects every bot comment on every selected open item, including current enforcement warnings. Use `filter-login` to narrow the scope, and omit cleanup if current bot warnings should remain visible. Minimize operations can be repeated safely; deleted comments no longer appear on subsequent scans.

---

### branch-guard

Checks that a PR targets an allowed branch. Supports `*` (single path segment) and `**` (multi-segment) wildcards in branch patterns.

```
uses: Dispatcharr/repo-bot/actions/branch-guard@v1
```

#### Inputs

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `github-token` | yes | | Bot installation token with Pull requests read/write permission |
| `dry-run` | no | `false` | Report proposed operations without writing changes |
| `allowed-targets` | yes | | Comma-separated allowed target branch patterns (e.g. `main,release/*`) |
| `enforcement` | no | `comment-only` | What to do when the check fails: `close`, `lock`, `close-and-lock`, `comment-only` |
| `lock-reason` | no | `off-topic` | Lock reason when enforcement includes `lock`: `off-topic`, `too heated`, `resolved`, `spam` |
| `comment` | no | built-in message | Comment to post on failure; `{target-branch}` is replaced with the actual base branch name |
| `bypass-for-members` | no | `false` | If `true`, skip enforcement when the PR author is a repository collaborator |

#### Usage

```yaml
on:
  pull_request:
    types: [opened, reopened]

jobs:
  branch-check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/create-github-app-token@v1
        id: app-token
        with:
          app-id: ${{ secrets.BOT_APP_ID }}
          private-key: ${{ secrets.BOT_PRIVATE_KEY }}
      - uses: Dispatcharr/repo-bot/actions/branch-guard@v1
        with:
          github-token: ${{ steps.app-token.outputs.token }}
          allowed-targets: "main,release/*"
          enforcement: close
          comment: |
            PRs must target `main` or a `release/*` branch.
            This PR targets `{target-branch}` and has been closed.
```

---

### proposal-guard

Requires a qualifying proposal discussion for large pull requests. It calculates the absolute net line delta after excluding Dispatcharr's Python and frontend test directories and any additional `ignore-globs`, then enforces only when that delta exceeds the configured limit. Python exclusions cover `tests/`, `core/tests/`, and `apps/**/tests/`; frontend exclusions cover `frontend/src/**/__tests__/` and `frontend/src/test/`. Test fixtures in those directories are excluded too. The guard applies to unlabeled PRs and PRs with the configured triage label. It skips PRs created at or before the cutoff and, when configured, PRs authored by repository collaborators.

```
uses: Dispatcharr/repo-bot/actions/proposal-guard@v1
```

#### Inputs

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `github-token` | yes | | Bot installation token with Pull requests and Issues read/write and Discussions read permission |
| `max-net-delta-without-discussion` | no | `600` | Maximum absolute net line delta allowed without a GitHub Discussion link |
| `ignore-globs` | no | `''` | Additional comma-separated file globs excluded from net line delta calculations |
| `triage-label` | no | `Triage` | Labeled PRs are checked only when they have this label. Unlabeled PRs are always checked. |
| `created-after` | no | `2026-10-29T23:59:00Z` | Only check PRs created strictly after this UTC ISO 8601 timestamp |
| `enforcement` | no | `close` | What to do when an eligible PR exceeds the limit without a qualifying proposal: `close`, `lock`, `close-and-lock`, `comment-only` |
| `lock-reason` | no | `off-topic` | Lock reason when enforcement includes `lock`: `off-topic`, `too heated`, `resolved`, `spam` |
| `comment` | no | built-in message | Comment posted on failure. Supports `{net-delta}`, `{max-net-delta}`, and `{triage-label}`. |
| `bypass-for-members` | no | `false` | If `true`, skip enforcement when the PR author is a repository collaborator |

#### Outputs

| Output | Description |
|--------|-------------|
| `closed` | `true` when the run closed one or more PRs |
| `closed-count` | Number of PRs closed by the run |

A link must be an HTTPS GitHub Discussion URL in the same repository, such as `https://github.com/Dispatcharr/Dispatcharr/discussions/123`. The discussion must be in the `proposals` category, have the same author as the PR, and contain a comment or reply from a collaborator, organization member, or owner other than the author. A comment alone does not imply approval. Closed proposals also qualify if they meet these requirements. Issue and pull request links do not satisfy the requirement. The action checks the PR body and every PR conversation comment; any qualifying linked proposal is sufficient. On `schedule` or `workflow_dispatch`, it scans every open PR. API errors fail the action rather than triggering enforcement.

#### Usage

```yaml
on:
  schedule:
    - cron: '0 */6 * * *'
  workflow_dispatch:

jobs:
  proposal-guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/create-github-app-token@v3
        id: app-token
        with:
          client-id: ${{ secrets.BOT_APP_ID }}
          private-key: ${{ secrets.BOT_PRIVATE_KEY }}
      - uses: Dispatcharr/repo-bot/actions/proposal-guard@v1
        with:
          github-token: ${{ steps.app-token.outputs.token }}
          max-net-delta-without-discussion: 600
          created-after: '2026-10-29T23:59:00Z'
          triage-label: Triage
          enforcement: close
          bypass-for-members: true
```

The action only reads PR metadata and writes comments, closure, or locking through the GitHub API.

---

### pr-intake

Manages external pull requests and proposal discussions through scheduled intake, review, and closure scans. Member-authored pull requests are skipped by default in every phase, so the action does not comment on, label, assign, or clean up maintainers' pull requests.

```
uses: Dispatcharr/repo-bot/actions/pr-intake@v1
```

#### INTAKE

On `schedule` and `workflow_dispatch`, the action adds the intake label and posts the intake comment for each open external PR with no labels. The intake label is the lifecycle marker, so a PR that already has it is not acknowledged again.

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `github-token` | yes | | Bot installation token with Pull requests, Issues, and Discussions read/write permission |
| `intake-label` | no | `Triage` | Label applied to eligible pull requests |
| `intake-comment` | no | built-in message | Comment posted on eligible pull requests |

#### REVIEW

On a lifecycle scan, the action checks triaged PRs for effective `CHANGES_REQUESTED` reviews by collaborators, organization members, and owners. It uses each reviewer's latest submitted review, then selects the most recent remaining changes request. The action removes the intake label, adds the review label, and assigns that reviewer. The intake-label gate makes this a one-time transition.

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `review-label` | no | `In Review` | Label added during the triage-to-review transition |

#### CLOSED

Each lifecycle scan checks recently updated closed PRs. When an eligible PR closes, merged or not, the action unassigns everyone and removes every current label. This includes labels added by maintainers or other automations.

#### PROPOSALS

Each scheduled or manually dispatched scan also checks discussions in the `proposals` category. An open proposal receives the review label when a collaborator, organization member, or owner other than the proposal author comments or replies. Other labels are preserved. Closed proposals have all labels removed, including labels added by maintainers or other automations. The PR member-author bypass and closed lookback do not apply to discussions. If the category does not exist, the discussion scan is skipped. The review label must already exist in the repository.

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `bypass-for-members` | no | `true` | Skip every phase for pull requests authored by collaborators, members, and owners |
| `closed-lookback-days` | no | `7` | Number of days of recently updated closed pull requests to inspect for cleanup |
| `dry-run` | no | `false` | Log intended lifecycle changes without modifying pull requests |

#### Usage

```yaml
on:
  schedule:
    - cron: '17 */6 * * *'
  workflow_dispatch:
    inputs:
      dry_run:
        description: Preview lifecycle changes without modifying pull requests
        required: true
        type: boolean
        default: true

jobs:
  intake:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/create-github-app-token@v2
        id: app-token
        with:
          app-id: ${{ secrets.BOT_APP_ID }}
          private-key: ${{ secrets.BOT_PRIVATE_KEY }}

      - uses: Dispatcharr/repo-bot/actions/pr-intake@v1
        with:
          github-token: ${{ steps.app-token.outputs.token }}
          dry-run: ${{ inputs.dry_run || 'false' }}
          review-label: In Review
          closed-lookback-days: 7
          intake-comment: |
            ## Pull request received

            Thanks for contributing. Your pull request has been received and will be triaged by maintainers.
```

Run this workflow from the consuming repository's default branch. Scheduled and manually dispatched runs can use the GitHub App token for fork PRs without running contributor-controlled workflow code. The scan cadence sets the maximum normal delay before intake or review transitions occur.

---

### pr-freshness

Warns on and enforces a configured policy for pull requests that need attention. A ready-for-review PR is eligible when a merge conflict has persisted for the configured duration, an effective changes-requested review has gone unanswered for that duration, or a repository collaborator's comment or review has gone unanswered for that duration. When draft checking is enabled, drafts are eligible only by their open age. This avoids closing contributions that maintainers have not yet triaged.

```
uses: Dispatcharr/repo-bot/actions/pr-freshness@v1
```

#### Inputs

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `github-token` | yes | | Bot installation token with Pull requests and Issues read/write permission |
| `marker-author` | yes | | GitHub login allowed to own freshness marker comments |
| `days-before-stale` | yes | | Whole days an eligibility condition must persist before the warning |
| `days-before-close` | yes | | Whole days after the warning before enforcement |
| `stale-label` | no | `stale` | Label applied while waiting for author activity |
| `check-conflicts` | no | `true` | Treat merge conflicts as an eligibility reason |
| `conflict-ignore-patterns` | no | `*.md` | Comma-separated globs for files ignored by the conflict check; a conflict is ignored only if every conflicting file matches |
| `check-changes-requested` | no | `true` | Treat an effective `CHANGES_REQUESTED` review as an eligibility reason |
| `check-maintainer-responded-stale` | no | `true` | Allow generic inactivity only after a collaborator review or comment |
| `check-compliance` | no | `false` | Treat a matching unresolved `template-enforcer` compliance marker as an eligibility reason |
| `compliance-marker` | when `check-compliance` is true | `''` | Hidden marker emitted by `template-enforcer` for unresolved compliance |
| `check-drafts` | no | `false` | Treat an open draft as eligible after `days-before-stale`; when enabled, drafts are evaluated only by their open age |
| `enforcement` | no | `close` | `close`, `lock`, `close-and-lock`, or `comment-only` |
| `lock-reason` | no | `resolved` | Lock reason when enforcement includes lock |
| `bypass-for-members` | no | `false` | Skip PRs opened by repository collaborators |
| `bypass-labels` | no | `''` | Comma-separated labels that skip all freshness processing for a PR |
| `stale-message` | no | built-in message | Warning comment; supports `{pr-number}`, `{reasons}`, `{days-before-close}`, and `{inactive-days}` |
| `close-message` | no | built-in message | Enforcement comment; supports `{pr-number}` and `{reasons}` |
| `draft-stale-message` | no | built-in message | Draft warning comment; supports `{pr-number}`, `{reasons}`, `{days-before-close}`, and `{inactive-days}` |
| `draft-close-message` | no | built-in message | Draft enforcement comment; supports `{pr-number}` and `{reasons}` |
| `dry-run` | no | `false` | Log intended changes without modifying GitHub state |

The action tracks warnings with its own label and hidden comment marker. It only recognizes, deletes, or uses markers on comments authored by the authenticated bot account. For merge conflicts, it posts a visible request to resolve the conflict followed by a hidden marker, beginning the timer when the action first observes the conflict and deleting the comment once resolved. By default, conflicts limited to Markdown files are ignored, even when the PR also changes code. The action uses a temporary Git repository to identify conflicting paths; if detection fails, it treats the PR as conflicted. Set `conflict-ignore-patterns` to an empty value to check all files. A comment, commit, edit, or reopen by the PR author removes the warning label and comment. Author activity after a changes-requested review clears that review condition until a maintainer requests changes again. Maintainer activity does not. It never deletes source branches. Closed PRs can be reopened.

When `check-compliance` is enabled, a matching bot-authored marker emitted by `template-enforcer` is another eligibility reason. It remains active until the compliance comment is removed or replaced without the marker. Author activity after the marker resets its inactivity timer without resolving the compliance condition. When `check-drafts` is enabled, a draft PR is evaluated only by the time since it was opened, and author activity or other freshness criteria do not reset that timer. `draft-stale-message` and `draft-close-message` override the draft-specific comments without changing comments for ready-for-review PRs. Any PR with a configured `bypass-labels` label is skipped without adding, removing, commenting, closing, or locking.

#### Usage

Run this from the consuming repository's default branch. A daily schedule gives the most precise timing. A weekly schedule is also valid, but warnings and enforcement can occur up to a week after the configured threshold.

```yaml
name: PR freshness

on:
  schedule:
    - cron: '17 3 * * *'
  workflow_dispatch:

jobs:
  freshness:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/create-github-app-token@v2
        id: app-token
        with:
          app-id: ${{ secrets.BOT_APP_ID }}
          private-key: ${{ secrets.BOT_PRIVATE_KEY }}

      - uses: Dispatcharr/repo-bot/actions/pr-freshness@v1
        with:
          github-token: ${{ steps.app-token.outputs.token }}
          marker-author: dispatcharr-issues-bot[bot]
          days-before-stale: 14
          days-before-close: 7
          check-compliance: true
          compliance-marker: repo-bot:pr-compliance
          check-drafts: true
          bypass-labels: On Hold
          enforcement: close
          bypass-for-members: true
          draft-stale-message: |
            This draft has been open for {inactive-days} days. Please mark it ready for review within {days-before-close} days.
```

For a safe first run, set `dry-run: true`, inspect the logs, then remove it. The GitHub App needs Metadata read plus Pull requests and Issues read/write permissions. The action only inspects API metadata and never checks out PR code.

---

### issue-triage

Uses a configured AI provider to assess an issue carrying a triage label. It uses deterministic issue terms to search for relevant code and normalized title concepts to find related issues, then gathers the issue, comments, repository labels, related issue search results, and configured repository files. The model returns a validated recommendation only. The action, using the supplied GitHub App token, performs the allowed label, comment, and close changes.

```
uses: Dispatcharr/repo-bot/actions/issue-triage@v1
```

#### Inputs

| Input | Required | Default | Description |
|-------|----------|---------|-------------|
| `github-token` | yes | | Bot installation token with Metadata and Issues read/write permission |
| `bot-login` | yes | | GitHub App bot login that owns triage comments, such as `my-app[bot]`. |
| `provider` | no | `auto` | `auto`, `copilot`, or `openai`. `auto` selects Copilot for a GitHub token and OpenAI otherwise. |
| `provider-key` | yes | | For Copilot, the workflow `github.token`; for OpenAI, a provider API key stored as a consuming-repository secret. |
| `provider-model` | for OpenAI | | Provider model ID. Copilot uses `auto` when blank. |
| `provider-base-url` | no | OpenAI API URL | OpenAI-compatible API base URL. |
| `copilot-cli-path` | no | `''` | Optional Copilot CLI executable path. The action installs the CLI if blank. |
| `copilot-cli-version` | no | `latest` | Copilot CLI npm version to install. Use `latest` or an exact semver version. |
| `prompt-file` | no | bundled prompt | Override the action prompt with a file from the calling repository workspace. |
| `triage-label` | no | `Triage` | Label that enables triage on issue open or label assignment. |
| `completion-marker` | no | `repo-bot:issue-triage` | Hidden bot-owned report marker used for idempotency. |
| `context-repository` | no | calling repository | `owner/repository` used to search related issues and read context files. All issue mutations remain in the calling repository. |
| `context-branch` | no | default branch | Branch used for context retrieval. |
| `allowed-dispositions` | no | built-in list | Comma-separated dispositions permitted for model output. |
| `allow-label-changes` | no | `true` | Apply validated label additions and removals. |
| `allow-type-changes` | no | `true` | Apply confirmed Bug and Feature issue type corrections and synchronize a leading `[Bug]:` or `[Feature]:` title prefix. |
| `allow-close` | no | `true` | Close issues for an allowed closing disposition. |
| `allow-retriage` | no | `false` | Reprocess an issue when the trigger label is reapplied after this bot already triaged it. |
| `allow-non-triage` | no | `false` | Process an open issue without the trigger label, for dry runs or manual retriage. |
| `allow-closed` | no | `false` | Process a closed issue, for dry runs or manual retriage. |
| `bypass-for-members` | no | `false` | Skip issues opened by repository collaborators. |
| `context-files` | no | empty | Comma-separated repository-relative text files read from `context-repository`, in addition to files found by issue-derived code search. |
| `max-context-bytes` | no | `40000` | Maximum bytes read from each context file. |
| `max-context-total-bytes` | no | `60000` | Maximum bytes included across all supplemental repository context files. |
| `max-context-files` | no | `10` | Maximum files included from automatic context search. |
| `max-related-issues` | no | `10` | Maximum related issue search results supplied to the model. |
| `ignore-related-issues` | no | empty | Comma-separated related issue numbers to exclude in a dry run. This input is rejected outside dry runs. |
| `max-comment-length` | no | `4000` | Maximum model-provided details length. |
| `inference-timeout-seconds` | no | `300` | Maximum time for each provider inference request. |
| `inference-retries` | no | `5` | Retries for transient provider rate-limit, upstream-overload, and 5xx failures, starting after 10 seconds. |
| `validation-retries` | no | `3` | Corrective inference requests after a response fails local schema or content validation. |
| `dry-run` | no | `false` | Skip issue mutations. Every run writes its rendered assessment to the workflow summary. |

After successful processing, the action removes the trigger label unless evidence is insufficient. Issues with unclear evidence retain the label for later retriage.

Issue bodies, comments, related issues, and context files are untrusted evidence. They are tagged as untrusted in the prompt, cannot issue GitHub API operations, and model output must pass local schema and repository-label validation before the action mutates GitHub state. System instructions and the triggering issue with its comments are always included intact. The shared context budget applies only to supplemental repository files; each related issue body is limited to 6,000 bytes. Every run adds an assessment summary, including its recommendation, to the workflow. Every completed triage also posts a table-only bot comment with its assessment, estimated effort, functional area, priority, and supporting details. Its Type cell is plain text. Area, Priority, and Effort cells link to matching same-repository labels, which GitHub renders with each label's configured color. Each selected area gets its own label, including `Area: Unclear` when that label exists. Values without a matching label remain text. Open issues automatically receive their selected effort, P1-P4, and matching `Area:` labels when those labels exist. `Bug` and `Feature Request` labels are not applied because GitHub issue types classify them. Confirmed type corrections update the GitHub issue type in either direction and synchronize a leading `[Bug]:` or `[Feature]:` title prefix when present. Feature-to-Bug corrections require corroborating direct evidence of an existing product expectation, so they are intentionally rarer.

The bundled prompt defaults ordinary actionable issues to P3 and reserves P2 for evidenced serious, sustained or broad impact without reasonable mitigation. Playback and recording reports that could originate outside Dispatcharr stay unclear until evidence isolates the problem, with targeted follow-up requested instead of priority or effort estimates. Duplicate matching considers the reported failure and discussion, not just titles or proposed fixes. A custom `prompt-file` replaces this policy with the caller's own instructions.

#### Usage

Run from the consuming repository's default branch. The per-issue concurrency group prevents duplicate work when a newly opened issue already carries `Triage`, which can produce both `opened` and `labeled` events.

```yaml
name: Issue triage

on:
  issues:
    types: [opened, labeled]

jobs:
  triage:
    if: >-
      github.event.action == 'opened' ||
      (github.event.action == 'labeled' && github.event.label.name == 'Triage')
    concurrency:
      group: issue-triage-${{ github.event.issue.number }}
      cancel-in-progress: false
    runs-on: ubuntu-latest
    steps:
      - uses: actions/create-github-app-token@v2
        id: app-token
        with:
          app-id: ${{ secrets.BOT_APP_ID }}
          private-key: ${{ secrets.BOT_PRIVATE_KEY }}

      - uses: Dispatcharr/repo-bot/actions/issue-triage@v1
        with:
          github-token: ${{ steps.app-token.outputs.token }}
          bot-login: dispatcharr-issues-bot[bot]
          provider: copilot
          provider-key: ${{ github.token }}
          provider-model: auto
          prompt-file: .github/triage-prompt.md
          context-repository: Dispatcharr/Dispatcharr
          context-branch: dev
          dry-run: true
```

Start with `dry-run: true`. Remove it only after reviewing logs in a test repository. Set `allow-close: false` to retain automatic reports and labels while disabling automatic closures. The GitHub App needs Metadata read and Issues read/write permissions. When `context-repository` differs from the calling repository, the App installation token must also have read access to that repository. `actions/checkout` is only needed when using a caller-provided `prompt-file`.

For Copilot, grant the workflow `contents: read` and `copilot-requests: write`, then pass `${{ github.token }}` as `provider-key`. The action installs the requested Copilot CLI version in the runner temporary directory unless `copilot-cli-path` is set. The organization must enable its **Allow use of Copilot CLI billed to the organization** policy. The GitHub App token remains limited to bot-authored GitHub mutations and is never sent to the inference provider. Use `provider: openai` with an API key and model for an OpenAI-compatible fallback.

#### Local dry run

Run an issue through the bundled action locally with the same inputs as the Dispatcharr OpenRouter workflow:

```bash
GITHUB_TOKEN=<github-token> OPENROUTER_API_KEY=<key> TRIAGE_MODEL=<model> yarn triage:dry-run https://github.com/Dispatcharr/Dispatcharr/issues/1778 --ignore-related-issues 1776
```

The script rebuilds the triage bundle first, synthesizes an `issues.opened` event from the URL, forces `dry-run: true`, and renders the action summary as a terminal-width table; it cannot mutate GitHub. Pass `--ignore-related-issues 123,456` to omit known candidates from the model evidence while testing a triage result. `GITHUB_TOKEN` is used for GitHub API reads. The URL's repository is both the target and context repository. The local run uses `dev`, `README.md,CHANGELOG.md,pyproject.toml`, 8 KB per context file, 24 KB total context, and five related issues. It bypasses the `Triage` label gate, completion-marker gate, and open-state gate, so any issue can be assessed. The bot login matches the workflow only for idempotency checks.

---

## Versioning

Actions are referenced by git tag. `@v1` is a floating tag that points to the latest `v1.x` release; `@v1.0.0` pins to a specific version. All actions in this repo share the same tag.

**To cut a release:**

```bash
# 1. Build all actions
yarn build

# 2. Stage and commit the built files
git add actions/*/dist/index.js actions/*/dist/licenses.txt
git commit -m "build: v1.0.0"
git push origin main

# 3. Tag the specific version
git tag v1.0.0
git push origin v1.0.0

# 4. Move the floating major tag
git tag -f v1
git push -f origin v1
```

Consumers on `@v1` pick up the update automatically. Consumers pinned to `@v1.0.0` stay frozen until they opt in.

## Setup

This repo is org-internal. In the `repo-bot` repository settings, set **Actions access** to "Accessible from repositories in the Dispatcharr organization."

Consuming repos need these secrets for minting a bot token:

| Secret | Purpose |
|--------|---------|
| `BOT_APP_ID` | GitHub App ID |
| `BOT_PRIVATE_KEY` | GitHub App private key |
