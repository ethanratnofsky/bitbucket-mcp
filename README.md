# bitbucket-mcp

A Bitbucket Cloud MCP server you run yourself. It gives Claude Code and Claude Desktop a set of **read** tools (pull requests, diffs, repositories, branches, files, PR templates, workspace members, comment threads) plus a small, audited set of **pull-request write** tools: comment (general, inline, **multi-line**, **@-mention**, or **reply**), **edit your own comments**, **resolve / reopen comment threads**, take a review action (approve / request changes / withdraw), create a pull request, and **update a pull request** (title, description, reviewers, draft ↔ ready, destination branch). It can also **upload a screenshot** to the repository's Downloads so you can embed it in a PR description without committing it.

Since 2.4.0 it also covers every Bitbucket tool of the Atlassian MCP server except merge and decline: PR **tasks**, **mergeability** checks, **create a branch**, **create a commit** from text files, **commits**, code-insights **reports**, **default reviewers**, workspace-wide and "my" PR searches, **Pipelines** (list, inspect, logs, test reports, **run**), and **environments / deployments**. See [Tools](#tools) and the [Atlassian name map](#atlassian-mcp-name-map). Each new write is limited to the exact body its tool sends. **Merge and decline are deliberately not included:** an agent can open, update and review a PR, but a human merges or declines it. Writes that create a branch, commit or pipeline run also refuse env, release and protected branch names (see [Branch guard](#branch-guard)).

## Why this exists / capability boundary

This is the "build it yourself" option, so the capability boundary lives in code rather than only in a token scope. Verify each claim by reading `server.js` (no build step):

- **Reads are GET-only and single-egress.** Every read goes through `bbGet()`, which is hard-coded to `GET` and refuses any origin other than `https://api.bitbucket.org`. The diff endpoints 302 to a repository-level URL; `bbGet` follows redirects **manually and re-checks the origin on every hop**, so the `Authorization` header can never be sent off-host — the allowlist is what enforces this, not the HTTP client's redirect behavior. Credentials are never logged.
- **Writes are restricted to an allowlist.** Every write goes through `bbWrite()`, which (a) accepts only `POST`, `PUT`, or `DELETE`, (b) checks the request path — and, for every write that carries a body, the request body's fields — against `WRITE_ALLOWLIST`, a short, explicit list of endpoints, *before* making a request, and (c) like reads, uses `redirect: "manual"` and **refuses to follow any 3xx**, so a write can never be transparently redirected to a different endpoint with credentials attached. The permitted writes are exactly:

  | Method | Path | Action |
  | --- | --- | --- |
  | `POST` | `.../pullrequests` | create a pull request |
  | `PUT` | `.../pullrequests/{id}` | update a PR — body may contain **only** `title`, `description`, `reviewers`, `draft`, and `destination: { branch: { name } }` |
  | `POST` | `.../pullrequests/{id}/comments` | comment — general, inline, multi-line, @-mention, or reply (all one endpoint) |
  | `PUT` | `.../pullrequests/{id}/comments/{cid}` | edit a comment — body may contain **only** `content: { raw }` |
  | `POST` | `.../pullrequests/{id}/comments/{cid}/resolve` | resolve a comment thread |
  | `DELETE` | `.../pullrequests/{id}/comments/{cid}/resolve` | reopen a comment thread |
  | `POST` | `.../pullrequests/{id}/approve` | approve |
  | `DELETE` | `.../pullrequests/{id}/approve` | un-approve |
  | `POST` | `.../pullrequests/{id}/request-changes` | request changes |
  | `DELETE` | `.../pullrequests/{id}/request-changes` | withdraw request-changes |
  | `POST` | `.../downloads` | upload **one** image (PNG, JPEG, GIF, or WebP; at most 10 MiB, multipart field `files`) whose name carries a UTC timestamp and random prefix — see [`upload_pull_request_image`](#upload_pull_request_image--screenshots-in-a-pr-description) |
  | `POST` | `.../pullrequests/{id}/tasks` | create a task — body is `content: { raw }` and optionally `comment: { id }` |
  | `PUT` | `.../pullrequests/{id}/tasks/{tid}` | resolve / reopen a task — body is exactly `{ state: "RESOLVED" \| "UNRESOLVED" }` |
  | `POST` | `.../refs/branches` | create a branch — body is exactly `{ name, target: { hash } }`, and `name` is not an env, release or protected branch |
  | `POST` | `.../src` | create **one** commit — multipart with `message`, `branch`, an optional single `parents` hash, and 1–100 text fields named by repo path (at most 5 MiB in total). Never a `files` field (deletes), an `author` override, a file part, or a duplicate field, and `branch` is never an env, release or protected branch |
  | `POST` | `.../pipelines` | run a pipeline — body is a `pipeline_ref_target` (branch or tag, optional commit and selector) plus at most 50 variables; a branch target is never an env, release or protected branch |

  Inline, multi-line, @-mention, reply, and pending comments all use that single comments `POST` — they add request-body fields, not new endpoints — so the write boundary stays exactly these sixteen. A multipart body matches only the two multipart entries (`.../downloads`, `.../src`), and each of those matches only its own form shape, so a form can't ride on a JSON endpoint or on the other form's endpoint.

- **PUT bodies are field- and type-allowlisted too.** Bitbucket's update-PR endpoint accepts the whole pull-request document, so the path alone isn't a tight enough boundary. `bbWrite()` refuses an update whose body carries any other field — `state`, `source`, `close_source_branch`, `merge_commit`, … — or an allowed field of the wrong type:
  - `title` and `description` must be strings and `draft` a boolean.
  - `reviewers` must be a list of `{ uuid }` or `{ account_id }` references.
  - `destination` must be exactly `{ branch: { name } }`, never a different repository or commit.

  A comment edit may carry only `{ content: { raw: <string> } }`, so it can't re-anchor or re-parent a comment.
- **What it deliberately cannot do.** There is **no** path that can **merge or decline a PR, delete a PR, a comment, a branch, a file, a task, or a download; change a PR's source branch or state through the update endpoint; replace a download; stop a pipeline; delete a repository; or change repository, workspace, or pipeline settings**. Those endpoints and fields are not in the allowlist, so `bbWrite()` rejects them even if a future code change or a malicious prompt tries to construct the request. The allowlist patterns are anchored and the PR and comment id segments are constrained to digits. The workspace/repo segments can't escape their place in the path:
  - **A slash, a `%` escape (single- or double-encoded), or any character outside `[A-Za-z0-9._-]`** (other than the braces of a `{uuid}`, which both layers accept) is refused at **two** layers:
    - the `slug` input schema;
    - the allowlist's own segment pattern, which admits only those characters or a UUID percent-encoded in braces (`%7B…%7D`).

    A slash or backslash also hits a third layer. Percent-encoding turns it into `%2F` / `%5C`, which `bbWrite()`'s encoded-separator check (`%2F`, `%5C`, `%2E`) refuses. That check does *not* catch other escapes (`%252F`, `%3B`, `%20`, …), so it isn't a backstop for the whole class. Note that a `%2F` typed *into* a workspace or repo name could never reach it as `%2F`. `slug` refuses the `%` first, and even past `slug`, percent-encoding would escape the `%` so it arrived as `%252F`. If the segment pattern were ever loosened, only `slug` would still guard them.

    Percent-encoding at each call site is not itself a layer. It only makes `%2F` the one form a slash can take in a path, and Bitbucket may decode `%2F` when routing, which is why these layers refuse it.
  - **A `.` / `..` dot segment** is blocked at two layers. The `slug` input schema rejects it, and `bbWrite()` refuses any path the URL parser would rewrite (collapsed `.`/`..` segments, their `%2e` forms, backslashes) or that contains an encoded `/`, `\`, or `.`. Percent-encoding and the segment pattern do *not* stop dot segments: `encodeURIComponent("..")` is `..`, and dots are legal slug characters.
  - **`slug` and the allowlist accept the same characters,** the ones Bitbucket issues: letters, digits, `.`, `_`, `-`, or a brace-wrapped UUID. So no backslash, space, `;`, `@`, or query character reaches a path. The only `%` escapes that can are the `%7B` / `%7D` around an encoded UUID. The allowlist enforces this itself instead of trusting the input check.

  So the path that was checked is exactly the path that is sent, and it can't be redirected to a sub-resource that isn't on the list or to another endpoint entirely. The body that was checked is likewise exactly the JSON that is sent, because `bbWrite()` serializes first and validates the parsed result. It also requires the path to be a primitive string, so it can't stringify differently when the URL is built.
- **No emoji reactions.** Bitbucket Cloud's public REST API has no endpoint for reacting to comments (only Bitbucket Data Center has one), so this server can't add reactions. It deliberately doesn't use the undocumented endpoint the Bitbucket web UI calls: that's unsupported, can change without notice, and would sit outside the allowlist design.
- **The boundary is tested.** `npm test` runs three suites, none of which touch the network:
  - `test.mjs` asserts the allowlist permits the sixteen writes above, each only with its exact body shape (merge and decline are refused outright, with or without a body; task, branch, commit, and pipeline bodies with an extra or mistyped field are refused, as are branch, commit and pipeline bodies that name an env, release or protected branch, as are commit forms with a `files` or `author` field, a binary part, a bad path, or too much content). It refuses delete, wrong-method, traversal, dot-segment, and encoded-separator attempts, plus `PUT` bodies with an extra field or a field of the wrong type, and uploads that aren't one uniquely-named image (wrong name, type, size, field, or file count; a form sent to a JSON endpoint). It also checks that what's validated is exactly what's sent (`prepareWrite`). It tests `isCanonicalPath` on its own, so its job stays covered even if the allowlist pattern changes. That job is dot segments, backslashes, `%2F` / `%5C` / `%2E`, a query or fragment, and any raw character the URL parser would rewrite (a space, brace, double quote, tab, non-ASCII). It does *not* refuse what the parser leaves alone: other percent-escapes (`%252F`, `%3B`) and raw characters like `'` `!` `*` `(` `)` `~` `;` `@`. Percent-encoding leaves `' ! * ( ) ~` as they are, so only `slug` and the segment pattern stop those. And it tests `findFieldWithoutRule`, the helper behind the startup check that every sendable PR field has a type rule.
  - `test-tools.mjs` confirms every tool registers with a valid schema, that only the write tools drop the `readOnlyHint` annotation, and that every tool's `workspace`/`repo` input enforces the slug rule.
  - `test-handlers.mjs` calls the PR-update, comment-thread, image-upload, and every Atlassian-parity tool through an MCP client against a fake Bitbucket. It asserts the exact requests each one sends, and that refused and no-op calls send no write at all.
- **Pinned dependencies.** Only `@modelcontextprotocol/sdk` and `zod`, both pinned to exact versions. Install once and run your reviewed copy.
- **Credentials stay local.** Read from the environment, used only for the `Authorization` header, never logged or sent elsewhere.
- **Robust by default.** Every request has a timeout (`BITBUCKET_TIMEOUT_MS`, default 30s) so a stalled connection can't hang the server. Reads (`GET`) retry with backoff on `429`/`502`/`503`/`504`, honoring `Retry-After`; writes are **never** auto-retried (a retried `POST` could double-post a comment or PR). List/comment reads auto-paginate up to a bounded number of pages and report `has_more`.

The token's `pullrequest` write scope (required by Bitbucket to review, create, update, merge, or decline a PR) permits more than this server sends: it exposes only the sixteen writes above, and neither merge nor decline, never a delete, even when prompted to. The same holds for the optional `write:repository:bitbucket` scope that the image upload, `create_branch`, and `create_commit` need. Bitbucket lets that scope delete branches, push arbitrary code, and delete downloads, but this server only uploads new, uniquely-named images, creates a branch from a commit, and makes one text-file commit at a time. And `write:pipeline:bitbucket` (for `run_pipeline`) can also stop pipelines and edit pipeline settings, which this server never does.

**`create_commit` and `run_pipeline` change shared state and cannot be undone from here.** Both carry `destructiveHint`, so MCP clients that honour it will ask first; `run_pipeline` can run a deployment. Neither may target an env, release or protected branch (see [Branch guard](#branch-guard)). Leave the matching scopes off the token if you don't want an agent to be able to do them.

## Prerequisites

- Node.js 18+ (`node -v`).
- A Bitbucket Cloud **scoped API token** (app passwords are being retired — fully deprecated 28 Jul 2026). Create one at <https://id.atlassian.com/manage-profile/security/api-tokens> → **"Create API token with scopes"** → product **Bitbucket**. Grant it access only to the repositories you need, set an expiry, and note the owning account's email. The token starts with `ATATT`.

### Token scopes (exact)

Pick the set for what you want the server to do. **Select every scope in the set — Bitbucket's scoped API tokens do _not_ imply one scope from another** (e.g. `read:pullrequest:bitbucket` does *not* grant repository read), so a partial set causes confusing 403s.

**Read + comment** — every read tool works, and so do posting, editing, and resolving comments (Atlassian's `read:pullrequest` scope includes commenting); `review_pull_request`, `create_pull_request`, and `update_pull_request` return 403. Note that this is *not* a read-only token: it can comment as you.

```
read:repository:bitbucket
read:pullrequest:bitbucket
read:workspace:bitbucket
```

**Read + write** — the read + comment set **plus** the write scope, enabling every tool: comment, review, create, and update:

```
read:repository:bitbucket
read:pullrequest:bitbucket
read:workspace:bitbucket
write:pullrequest:bitbucket
```

**Optional: image upload, branches, and commits.** Add this scope only if you want `upload_pull_request_image`, `create_branch`, or `create_commit`. Without it, those tools return 403 and everything else still works:

```
write:repository:bitbucket
```

**Optional: Pipelines, deployments, and "my" searches.** Each is its own scope; add what you use:

```
read:pipeline:bitbucket     # list_pipelines, get_pipeline*, list_pipeline_steps, step log / test reports, environments, deployments
write:pipeline:bitbucket    # run_pipeline
read:account:bitbucket      # list_workspaces, list_my_pull_requests, list_my_review_requests, get_default_reviewers (exclude_current_user)
```

What each scope covers in this server:

| Scope | Tools / calls it enables |
| --- | --- |
| `read:pullrequest:bitbucket` | `list_pull_requests`, `get_pull_request`, `get_pull_request_comments`, the PR `diff`/`diffstat` endpoints, and — per Atlassian's scope list — `create_pull_request_comment`, `update_pull_request_comment`, and `resolve_pull_request_comment` |
| `read:repository:bitbucket` | `get_file`, `list_directory`, `get_pull_request_template`, `list_repositories`, `list_branches`, repo lookups, **and the diff/diffstat 302 redirect target** — the diff tool 403s on the redirect without it, *even with* the PR scope |
| `read:workspace:bitbucket` | `list_workspace_members` (look up account_ids to @-mention or add as reviewers) |
| `write:pullrequest:bitbucket` | `review_pull_request` (approve / request-changes / withdraw), `create_pull_request`, `update_pull_request`, `create_pull_request_task`, and `set_pull_request_task_state` |
| `write:repository:bitbucket` | `upload_pull_request_image` (the Downloads `POST`), `create_branch`, and `create_commit`. Their lookups (name-is-free check, repo and branch reads) use `read:repository:bitbucket` |
| `read:repository:bitbucket` (also) | `get_repository`, `get_branch`, `list_commits`, `get_commit`, `list_commit_reports`, `get_commit_report`, `list_commit_report_annotations` |
| `read:pullrequest:bitbucket` (also) | `list_pull_request_tasks`, `get_pull_request_mergeability`, `get_default_reviewers`, `list_commit_pull_requests`, `list_workspace_pull_requests`, `list_my_pull_requests`, `list_my_review_requests` |
| `read:pipeline:bitbucket` | `list_pipelines`, `get_pipeline`, `list_pipeline_steps`, `get_pipeline_step`, `get_pipeline_step_log`, `get_pipeline_step_test_report`, `list_pipeline_step_test_cases`, `list_environments`, `get_environment`, `list_deployments`, `get_deployment` |
| `write:pipeline:bitbucket` | `run_pipeline` |
| `read:account:bitbucket` | `list_workspaces`, `list_my_pull_requests`, `list_my_review_requests`, and `get_default_reviewers` with `exclude_current_user` (they call `GET /user` or `GET /user/workspaces`) |

The scope names for the new tools come from Bitbucket's published OpenAPI spec (tasks and mergeability are listed under the pull-request scope; deployments and environments under the pipeline scope). They have not been exercised against a live token yet, so if a call 403s, compare the error with Atlassian's scope list.

Notes:

- **Use the granular `:bitbucket` scope names**, not the bare OAuth names (`pullrequest`, `repository`, …). Atlassian's docs show both vocabularies; scoped API tokens use the `:bitbucket` form.
- Per Atlassian's scope descriptions, **posting, editing, and resolving comments** (`create_pull_request_comment`, including inline / multi-line / @-mention / reply; `update_pull_request_comment`; `resolve_pull_request_comment`) is covered by `read:pullrequest:bitbucket` ("plus the ability to comment"). Approving, requesting changes, creating PRs, and updating PRs require `write:pullrequest:bitbucket`. The read+write set above enables all of them; if a comment action ever 403s on a read + comment token, add `write:pullrequest:bitbucket`.

## Install (once)

Put these files in a folder, then from inside it:

```bash
npm install
npm test   # optional: verifies the write allowlist and that all tools register
```

Note the absolute path to `server.js` — you'll point your client at it.

## Configure Claude Code

```bash
claude mcp add \
  --env ATLASSIAN_USER_EMAIL=you@company.com \
  --env ATLASSIAN_API_TOKEN=ATATT_your_scoped_token \
  --transport stdio --scope user bitbucket \
  -- node /absolute/path/to/bitbucket-mcp/server.js
```

Then run `/mcp` inside Claude Code to confirm it connected.

## Configure Claude Desktop

Edit `claude_desktop_config.json`:
- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "Bitbucket": {
      "command": "node",
      "args": ["/absolute/path/to/bitbucket-mcp/server.js"],
      "env": {
        "ATLASSIAN_USER_EMAIL": "you@company.com",
        "ATLASSIAN_API_TOKEN": "ATATT_your_scoped_token"
      }
    }
  }
}
```

Fully quit and relaunch Claude Desktop (config changes load only on a full restart). If `node` isn't on the app's PATH, use the absolute path from `which node` as `command`.

## Tools

| Tool | Access | What it does |
| --- | --- | --- |
| `list_pull_requests` | read | List PRs for a repo (defaults to OPEN); optional BBQL `q` filter |
| `get_pull_request` | read | Details for one PR — description, reviewers (`display_name`, `account_id`, `uuid`), per-reviewer approval state |
| `get_pull_request_comments` | read | Comments on a PR (general + inline), flat or grouped into threads (`threaded: true`), oldest or newest first (`newest_first: true`) |
| `get_pull_request_diff` | read | Comprehensive diff: per-file summary + raw unified diff (scopable, truncating) |
| `get_pull_request_template` | read | Find and return a repo's PR template, if any |
| `list_repositories` | read | Repos in a workspace, optional name filter |
| `list_branches` | read | Branches in a repo, optional name filter |
| `list_workspace_members` | read | Find users (account_id + ready-to-paste `@{…}` mention) to tag or add as reviewers |
| `get_file` | read | Read a file at a branch/tag/commit (defaults to main branch) |
| `list_directory` | read | List files/subdirectories at a path (defaults to root) so you can discover real paths instead of guessing; `max_depth` recurses a few levels |
| `create_pull_request_comment` | **write** | Comment on a PR — general, inline, multi-line, @-mention, or reply; optionally as a pending (draft) comment |
| `update_pull_request_comment` | **write** | Edit the text of a comment you wrote |
| `resolve_pull_request_comment` | **write** | Resolve a comment thread, or reopen a resolved one |
| `review_pull_request` | **write** | Approve, request changes, or withdraw either |
| `create_pull_request` | **write** | Open a PR (auto-applies a repo PR template when no description is given) |
| `update_pull_request` | **write** | Edit an open PR: title, description, add/remove reviewers, draft ↔ ready, destination branch |
| `upload_pull_request_image` | **write** | Upload a local screenshot to the repo's Downloads under a new unique name; returns its URL and a `![alt](url)` snippet for a PR description |
| `get_repository` | read | Details for one repository: project, main branch, size, clone URLs |
| `get_workspace` | read | Details for one workspace |
| `list_workspaces` | read | Workspaces you belong to |
| `get_branch` | read | One branch: head commit, merge strategies |
| `list_commits` | read | Commits in a repo, optionally from a branch/tag/commit with an exclude |
| `get_commit` | read | One commit by hash or ref |
| `list_commit_pull_requests` | read | PRs that contain a commit |
| `list_commit_reports` | read | Code-insights reports on a commit |
| `get_commit_report` | read | One code-insights report |
| `list_commit_report_annotations` | read | Annotations on a report |
| `get_default_reviewers` | read | A repo's default reviewers (optionally without you) |
| `get_pull_request_mergeability` | read | What a merge would be blocked on (approvals, builds, tasks, conflicts) — **checks only, never merges** |
| `list_pull_request_tasks` | read | Tasks on a PR |
| `list_workspace_pull_requests` | read | PRs across a workspace, with filters |
| `list_my_pull_requests` | read | PRs you authored |
| `list_my_review_requests` | read | PRs waiting for your review |
| `list_pipelines` | read | Pipeline runs, newest first, with filters |
| `get_pipeline` | read | One pipeline run |
| `list_pipeline_steps` | read | Steps of a run |
| `get_pipeline_step` | read | One step |
| `get_pipeline_step_log` | read | The end of a step's log (bounded) |
| `get_pipeline_step_test_report` | read | A step's test summary |
| `list_pipeline_step_test_cases` | read | A step's individual test cases |
| `list_environments` | read | Deployment environments |
| `get_environment` | read | One environment |
| `list_deployments` | read | Deployments to an environment |
| `get_deployment` | read | One deployment |
| `create_pull_request_task` | **write** | Add a task to a PR, optionally on a comment |
| `set_pull_request_task_state` | **write** | Resolve or reopen a PR task |
| `create_branch` | **write** | Create a branch from a commit hash, branch, or tag. Refuses env, release and protected names |
| `create_commit` | **write** | Create **one** commit on a branch from text files (no deletes, no binaries, no author override). Refuses env, release and protected branches |
| `run_pipeline` | **write** | Start a pipeline on a branch or tag. Refuses env, release and protected branches |

There are 49 tools. There is deliberately no merge or decline tool.

Every tool carries MCP [tool annotations](https://modelcontextprotocol.io/specification/2025-06-18/server/tools#tool-annotations): read tools are marked `readOnlyHint: true`; write tools state `destructiveHint` (true only for the four that overwrite content or run code: `update_pull_request`, `update_pull_request_comment`, `create_commit`, and `run_pipeline`) and `idempotentHint`, so a client can decide how carefully to confirm each call.

### Atlassian MCP name map

Every Bitbucket tool of the Atlassian MCP server (48) maps to a tool here, except merge and decline.

| Atlassian tool | Here |
| --- | --- |
| `addBitbucketRepoPullRequestComment` | `create_pull_request_comment` (optional `pending`) |
| `updateBitbucketRepoPullRequestComment` | `update_pull_request_comment` |
| `resolveBitbucketRepoPullRequestComment`, `reopenBitbucketRepoPullRequestComment` | `resolve_pull_request_comment` (`action`) |
| `approveBitbucketRepoPullRequest`, `requestChangesOnBitbucketRepoPullRequest` | `review_pull_request` (`action`, including the withdrawals) |
| `createBitbucketRepoPullRequest` | `create_pull_request` |
| `updateBitbucketRepoPullRequest` | `update_pull_request` (not `closeSourceBranch`: the update guard refuses it on purpose) |
| `getBitbucketRepoPullRequest` | `get_pull_request` |
| `getBitbucketRepoPullRequestDiff` | `get_pull_request_diff` |
| `listBitbucketRepoPullRequestComments` | `get_pull_request_comments` |
| `listBitbucketRepoPullRequests` | `list_pull_requests` (optional `q`) |
| `listBitbucketRepositories` | `list_repositories` |
| `getBitbucketRepoFileContent` | `get_file`, `list_directory` |
| `getBitbucketRepository` | `get_repository` |
| `getBitbucketWorkspace`, `listBitbucketWorkspaces` | `get_workspace`, `list_workspaces` |
| `getBitbucketRepoBranch` | `get_branch` |
| `createBitbucketRepoBranch` | `create_branch` |
| `listBitbucketRepoCommits`, `getBitbucketRepoCommit` | `list_commits`, `get_commit` |
| `createBitbucketRepoCommit` | `create_commit` (`branch` is required, unlike Atlassian's default) |
| `listBitbucketRepoCommitPullRequests` | `list_commit_pull_requests` |
| `listBitbucketRepoCommitReports`, `getBitbucketRepoCommitReport`, `getBitbucketRepoCommitReportAnnotations` | `list_commit_reports`, `get_commit_report`, `list_commit_report_annotations` |
| `getBitbucketRepoDefaultReviewers` | `get_default_reviewers` |
| `getBitbucketRepoPullRequestMergeability` | `get_pull_request_mergeability` |
| `listBitbucketRepoPullRequestTasks`, `createBitbucketRepoPullRequestTask`, `setBitbucketRepoPullRequestTaskState` | `list_pull_request_tasks`, `create_pull_request_task`, `set_pull_request_task_state` |
| `listBitbucketWorkspacePullRequests`, `listMyBitbucketPullRequests`, `listMyBitbucketReviewRequests` | `list_workspace_pull_requests`, `list_my_pull_requests`, `list_my_review_requests` |
| `listBitbucketRepoPipelines`, `getBitbucketRepoPipeline`, `runBitbucketRepoPipeline` | `list_pipelines`, `get_pipeline`, `run_pipeline` |
| `listBitbucketRepoPipelineSteps`, `getBitbucketRepoPipelineStep`, `getBitbucketRepoPipelineStepLog` | `list_pipeline_steps`, `get_pipeline_step`, `get_pipeline_step_log` |
| `getBitbucketRepoPipelineStepTestReport`, `listBitbucketRepoPipelineStepTestCases` | `get_pipeline_step_test_report`, `list_pipeline_step_test_cases` |
| `listBitbucketRepoEnvironments`, `getBitbucketRepoEnvironment`, `listBitbucketRepoDeployments`, `getBitbucketRepoDeployment` | `list_environments`, `get_environment`, `list_deployments`, `get_deployment` |
| `mergeBitbucketRepoPullRequest` | **not added, on purpose.** A human merges. `bbWrite` refuses `POST .../merge` |
| `declineBitbucketRepoPullRequest` | **not added, on purpose.** A human declines. `bbWrite` refuses `POST .../decline` |

Local tools with no Atlassian counterpart: `list_branches`, `list_workspace_members`, `get_pull_request_template`, `upload_pull_request_image`.

### Branch guard

Agents may not write to env, release or protected branches. Those branches change only by pull request. `create_branch`, `create_commit` and `run_pipeline` check the branch name in the tool **before any request is made** (not even a lookup), and again inside `bbWrite()`'s body rules, so the refusal holds even if a call site is wrong. The message says so and points at the pull-request route.

A name is refused when the **whole** name matches, ignoring case, after any leading `refs/heads/` is removed:

```
main  master  mainline  dev  develop  stage  staging  prod
release/<anything>                e.g. release/1.2.0
```

Add your team's own names with `BITBUCKET_PROTECTED_BRANCHES`, separated by commas. A `*` stands for one or more letters or digits, so `preview-*` covers `preview-7` but not `preview-7-fix`:

```
BITBUCKET_PROTECTED_BRANCHES=qa,preview-*
```

Set it in the `.env` file beside `server.js`, in your MCP client's `env`, or in both. The server reads this one line from `.env` however it was started, so the names hold for every client, also one that passes the credentials itself. The lists add up: neither can take a name off. An entry that can't be a branch name stops the server at startup, rather than leaving a branch open.

- `create_commit`: refused when `branch` is one of these.
- `run_pipeline`: refused when `ref_type` is `branch` and `ref_name` is one of these. The target accepts no other branch field, so none can slip past.
- `create_branch`: refused when `name` is one of these (this matches the git push guard, which blocks creating `release/*` by push).
- Look-alikes are allowed, because only whole names match: `feature/dev-tools`, `PROJ-123-release-notes`, `hotfix/main`, and `release` (no slash).
- A **tag** target of `run_pipeline` is judged as a tag, not as a branch.

This guard is the server's own rule. It does not replace Bitbucket's branch permissions; turn those on too.

### `get_pull_request_diff` — reviewing a PR

Returns a structured per-file summary (from Bitbucket's diffstat: status + lines added/removed) plus, by default, the raw unified diff text.

- `path` — limit to one file or a list of files (string or array).
- `context` — lines of context around each change (Bitbucket default 3).
- `ignore_whitespace` — hide whitespace-only changes.
- `include_diff` — set `false` for just the per-file summary (no raw diff).
- `max_diff_chars` — large diffs are truncated to this many characters (default 200000) with a note; narrow with `path` or raise the cap.

### `create_pull_request_comment` — comments, inline, multi-line, mentions, replies

One tool, several modes (it always uses the single comments `POST`):

- **General comment** — just `content`. This is the equivalent of a GitHub "comment-only review": feedback with no approval change.
- **Inline comment** — add `file_path` and `line`. `line_side` picks which side of the diff `line` refers to: `new` (added side, the default) or `old` (removed side).
- **Multi-line inline comment** — also pass `start_line` (the first line of the range; `line` is the last). Bitbucket anchors the range on the chosen side (`start_to`/`to` for new, `start_from`/`from` for old).
- **Reply** — pass `parent_id` (a comment `id` from `get_pull_request_comments`). A reply inherits its parent's location, so don't also pass `file_path`/`line`.
- **@-mention / tag** — put the literal mention token `@{account_id}` anywhere in `content`. Get the token from `list_workspace_members` (its `mention` field is exactly this string). Bitbucket renders it as a clickable mention and notifies the user. `@username`/`@nickname` are *not* reliable via the API post-GDPR — use `@{account_id}`.

### Working with comment threads

- **See threads** — `get_pull_request_comments` with `threaded: true` returns each top-level comment with its replies nested under `replies`, plus `resolved` / `resolved_by` on resolved threads. If `has_more` is true, some replies fell outside `limit`; a reply whose parent wasn't fetched is shown as its own root with `parent_not_fetched: true`. In both the flat and threaded views, a comment that pagination returns twice is shown and counted once. Comments come oldest first, and one call returns at most 100, so on a long PR pass `newest_first: true` to see the latest.
- **Reply in a thread** — `create_pull_request_comment` with `parent_id` (any comment in the thread).
- **Edit a comment** — `update_pull_request_comment` with `comment_id` and the new `content`. The text is replaced entirely; the comment keeps its file/line anchor and its place in the thread. Bitbucket only lets you edit your own comments (anyone else's returns 403).
- **Resolve / reopen** — `resolve_pull_request_comment` with `comment_id` and `action: "resolve" | "reopen"`. Bitbucket resolves whole threads through the **top-level** comment; pass a reply's id and the tool refuses before writing and tells you the top-level comment's id. Resolving an already-resolved thread (or reopening an open one) reports that and changes nothing.
- **Reactions** — not available; see [the capability boundary](#why-this-exists--capability-boundary).

### `list_workspace_members` — tagging users and finding reviewers

Returns each member's `account_id`, `uuid`, `nickname`, `display_name`, and a ready-to-paste `mention` (`@{account_id}`). Filter by name with `query` (matched case-insensitively against display name / nickname). Two uses:

- **To tag someone in a comment**, copy their `mention` value straight into `create_pull_request_comment`'s `content`.
- **To add a reviewer**, pass their `account_id` in `create_pull_request`'s `reviewers`, or in `update_pull_request`'s `add_reviewers` for an existing PR.

Requires the token's `read:workspace:bitbucket` scope.

### `review_pull_request` — review actions

`action` is one of `approve`, `request-changes`, `unapprove`, `unrequest-changes`. It records *your* verdict as the authenticated user. `approve` and `request-changes` are mutually exclusive states — setting one replaces the other; the `un...` actions return you to the neutral state (withdrawing a verdict you don't hold is treated as a no-op, not an error). This does **not** merge, decline, or comment — use `create_pull_request_comment` to leave review notes alongside your verdict. (Bitbucket Cloud has no separate "comment-only review" verb and no API for batched/pending review comments — each comment posts immediately; a comment-only review is simply a comment with no verdict.)

### `create_pull_request` — opening a PR with a good description

Requires `title` and `source_branch`; `destination_branch` defaults to the repo's main branch. Optional: `description`, `reviewers` (account_ids or UUIDs — the author can't be a reviewer), `close_source_branch`, `draft`.

PR templates: Bitbucket Cloud natively reads `.bitbucket/pull_request_template.md` from the **source branch**; this server also checks common GitHub-style fallbacks (`.github/`, root, `docs/`). The recommended flow is to call `get_pull_request_template` first, write a filled-in `description` that follows it, then call `create_pull_request`. If you omit `description` and a template exists, its raw content is applied automatically (set `use_template: false` to opt out), and the response reports `template_applied`. (Template lookup resolves the source branch to its head commit; if that can't be resolved for a branch name containing a slash, the template is skipped and the response says so via `template_skipped` — pass `description` explicitly in that case.)

### `update_pull_request` — editing an open PR

Pass only what you want to change; everything else stays as it is. Bitbucket only allows editing **open** PRs (the tool says so up front for a merged/declined one).

- `title` — new title.
- `description` — new description in Bitbucket Markdown. It **replaces** the whole description (`""` clears it), so to change part of it, read it with `get_pull_request` first and send the full edited text.
- `add_reviewers` / `remove_reviewers` — account_ids or UUIDs. `get_pull_request` lists current reviewers' `account_id` and `uuid` (either works); `list_workspace_members` finds new ones. Adding someone already reviewing is a no-op; removing someone who isn't a reviewer fails before anything is written.
- `draft` — `false` marks a draft PR ready for review; `true` converts it back to a draft.
- `destination_branch` — retarget the PR to merge into a different branch.

The tool reads the PR first, then always sends its current title, description, and reviewer list (with your additions/removals applied) along with your changes. Bitbucket doesn't document whether a partial update keeps fields it leaves out, so this makes sure editing the title, say, can never drop the reviewers or wipe the description. As a tripwire, it also compares the PR before and after. If any field you didn't ask to change comes back different (title, description, reviewers, draft, destination, or close-source-branch), the response lists it under `unexpected_changes` with its previous value and how to restore it. That's another `update_pull_request` call, except for close-source-branch, which only the Bitbucket UI can change. It can't merge, decline, change the source branch, or change `close_source_branch`, and `bbWrite()` would refuse a body that tried. If Bitbucket rejects the reviewer list (`Malformed reviewers list`), the error explains the usual causes: the author added as a reviewer, a user without repo access, or a current reviewer who has since been deactivated (remove them with `remove_reviewers`).

One limit: Bitbucket documents no way to make an update conditional on the PR not having changed, so the read and the write are separate requests. If someone else edits the description, or adds or removes a reviewer, in the moment between them, this update overwrites their change. The tripwire can't catch this, because its "before" is the PR as it was read. Re-read the PR with `get_pull_request` afterwards if others are actively editing it.

### `upload_pull_request_image` — screenshots in a PR description

Uploads one local image to the repository's [Downloads](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-downloads/) (`POST /2.0/repositories/{workspace}/{repo}/downloads`, multipart). This lets you embed a screenshot without committing it to a branch.

- Inputs: `workspace`, `repo`, `file_path` (absolute), and an optional `filename`.
- The file must be a regular, non-empty file of at most 10 MiB, and its **contents** must be PNG, JPEG, GIF, or WebP. The extension doesn't decide this. SVG is refused. Symlinks are followed.
- The upload name is `<UTC YYYYMMDDTHHMMSSZ>-<8 random hex>-<your name>.<ext>`. Your name is cut down to letters, digits, `.`, `_`, `-`, and at most 80 characters. The extension comes from the contents. A filename whose image extension disagrees with the contents (`shot.jpg` for a PNG) is refused.
- **It never replaces an existing file.** Bitbucket replaces a download that has the same name. So the tool first checks that the name is free, and tries a new random suffix if it's taken (three tries at most). The allowlist also refuses any upload name without the timestamp-and-random prefix.
- Returns `url` (`https://bitbucket.org/{workspace}/{repo}/downloads/{name}`) and `markdown` (`![alt](url)`). Paste the snippet into `update_pull_request`'s or `create_pull_request`'s `description`.
- Anyone who can read the repository can see the image. This server cannot delete it. A repo admin can, under **Repository settings → Downloads**.
- Needs `write:repository:bitbucket` (see [Token scopes](#token-scopes-exact)).

## Verify

Read path:

> list open pull requests in `acme/frontend-app`

Diff path:

> show me the diff for PR 123 in `acme/frontend-app`, summary plus the changes to `src/api/client.ts`

Comment path (inline, multi-line, mention, reply):

> on PR 123, add an inline comment on line 42 of `src/api/client.ts` saying "Consider extracting this into a helper."
>
> on PR 123, comment on lines 38–42 of `src/api/client.ts`: "This whole block can be one map()."
>
> on PR 123, leave a comment tagging Jane: "@Jane can you take a look?" (resolve "Jane" with `list_workspace_members`, then tag her account_id)
>
> reply to comment 98765 on PR 123 with "Good call — fixed."

Thread path:

> show the comment threads on PR 123 and resolve the ones I've addressed
>
> fix the typo in my comment 98766 on PR 123

Update path:

> on PR 123, rename it to "Add X (behind flag)", add Jane as a reviewer, and mark it ready for review

Image path:

> upload `/Users/me/Desktop/login-after.png` to `acme/frontend-app` and add it under "Screenshots" in PR 123's description

Review path:

> approve PR 123 in `acme/frontend-app`
>
> request changes on PR 123

Create path:

> read the PR template for `acme/frontend-app`, then open a PR from `feature/x` into `main` titled "Add X", filling in the template

## Operating notes

- The token grants exactly what you can already see/do in Bitbucket — nothing more. Review actions are taken **as you**; approving via this server is the same as clicking Approve. Set an expiry and rotate periodically. A fitting token name: `claude-bitbucket-mcp`.
- Do not commit `.env` or your real token; credentials live in your client config.
- To preserve the capability boundary if you extend this: keep `bbGet` GET-only, route **every** write through `bbWrite`, and add a new endpoint to `WRITE_ALLOWLIST` only after deciding it belongs there. Give any endpoint whose body decides what changes (like the PR `PUT`) a `body` rule that names the allowed fields. Deliberately omitted endpoints and fields (merge, decline, delete, a PR's state or source branch) are the boundary — adding them widens it. Keep the branch guard (`isProtectedBranch`) on every write that names a branch. Update `test.mjs` whenever you change the allowlist or the guard.
- Merge and decline are left to humans on purpose. To protect more branches, set `BITBUCKET_PROTECTED_BRANCHES` (see [Branch guard](#branch-guard)). To change the names that are always protected, edit `DEFAULT_PROTECTED_BRANCHES` in `server.js` and the tests in `test.mjs`.

## License

No license is granted — all rights reserved. The source is published so you can read, audit, and run your own copy; it is not licensed for redistribution or modification. If you'd like it under an open-source license (e.g. MIT), open an issue.
