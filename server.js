#!/usr/bin/env node
/**
 * Bitbucket Cloud MCP server: READ tools + a fixed, audited set of PR WRITE tools.
 *
 * Capability boundary (by design — verify by reading this file):
 *   - Reads go through bbGet(), hard-coded to GET. It only ever contacts
 *     https://api.bitbucket.org: redirects (the diff/diffstat endpoints 302 to a
 *     repository-level URL) are followed MANUALLY and each hop's origin is
 *     re-checked, so the Authorization header can never be sent off-host — the
 *     allowlist is authoritative, not undici's redirect behavior. Never logs creds.
 *   - Writes go through bbWrite(), which (a) only accepts POST, PUT, or DELETE,
 *     (b) validates the request path — and, for every write that carries a body,
 *     the body's fields and their types — against WRITE_ALLOWLIST, a small,
 *     explicit set of endpoints, before a request is made (checking the exact path
 *     string and the exact JSON that will be sent), and (c) like bbGet uses
 *     redirect:"manual" and REFUSES to follow any 3xx, so a write can never be
 *     transparently redirected to a different endpoint with creds attached.
 *     The permitted writes are:
 *         POST   .../pullrequests                       create a pull request
 *         PUT    .../pullrequests/{id}                  update a PR — body limited to
 *                                                        title, description, reviewers,
 *                                                        draft, destination branch
 *         POST   .../pullrequests/{id}/comments         comment (general, inline,
 *                                                        multi-line, @-mention, or
 *                                                        reply — all the same POST)
 *         PUT    .../pullrequests/{id}/comments/{cid}   edit a comment — body limited
 *                                                        to its text
 *         POST   .../pullrequests/{id}/comments/{cid}/resolve  resolve a thread
 *         DELETE .../pullrequests/{id}/comments/{cid}/resolve  reopen a thread
 *         POST   .../pullrequests/{id}/approve          approve
 *         DELETE .../pullrequests/{id}/approve          un-approve
 *         POST   .../pullrequests/{id}/request-changes  request changes
 *         DELETE .../pullrequests/{id}/request-changes  withdraw request-changes
 *         POST   .../downloads                          upload ONE image (PNG/JPEG/GIF/
 *                                                        WebP, <= 10 MiB) under a name
 *                                                        DOWNLOAD_NAME_RE accepts — a
 *                                                        timestamp + random prefix, so it
 *                                                        can't replace an existing file
 *         POST   .../pullrequests/{id}/tasks            create a task — body limited to
 *                                                        content.raw and a comment id
 *         PUT    .../pullrequests/{id}/tasks/{tid}      resolve / reopen a task — body is
 *                                                        exactly { state }
 *         POST   .../refs/branches                      create a branch — body is exactly
 *                                                        { name, target: { hash } }, and
 *                                                        the name is not an env, release
 *                                                        or protected branch
 *         POST   .../src                                create ONE commit (multipart:
 *                                                        message, branch, optional single
 *                                                        parent, and file contents; no
 *                                                        deletions, no author override;
 *                                                        never onto an env, release or
 *                                                        protected branch)
 *         POST   .../pipelines                          run a pipeline — body limited to a
 *                                                        ref target, selector and variables;
 *                                                        a branch target is never an env,
 *                                                        release or protected branch
 *   - There is deliberately NO path that can merge, decline, delete a PR, a
 *     comment, a branch, a file, or a download, change a PR's source branch /
 *     state, replace a download, stop a pipeline, or change
 *     repository/workspace/pipeline settings. Those endpoints (and body fields)
 *     are not in the allowlist, so bbWrite refuses them even if a future code
 *     change or a malicious prompt tries to build the request. Branch creation,
 *     commits and pipeline runs were added for parity with the Atlassian MCP
 *     server's Bitbucket tools; each is limited to the exact body shape its tool
 *     builds, and none may name a protected branch (isProtectedBranch). The ids
 *     in each allowlisted path are constrained to digits. The workspace/repo
 *     segments can't escape their place in the path:
 *       - a slash, a "%" escape (single- or double-encoded), or any character
 *         outside [A-Za-z0-9._-] (other than the braces of a {uuid}, which both
 *         layers accept) is refused at TWO layers: the `slug` input
 *         schema, and the allowlist's own segment pattern (PATH_SEGMENT), which
 *         admits only those characters or an encoded {uuid} (%7B…%7D). A slash or
 *         backslash also hits a third: enc() turns it into %2F / %5C, which
 *         isCanonicalPath()'s encoded-separator check (%2F, %5C, %2E) refuses.
 *         That check does NOT catch other escapes (%252F, %3B, %20, …), so it is
 *         no backstop for the whole class — loosening PATH_SEGMENT would leave
 *         only `slug` guarding them. enc() itself is not a layer: it only makes
 *         %2F the one form a slash can take, and Bitbucket may decode %2F when
 *         routing — which is why these layers refuse it;
 *       - a "." / ".." dot segment is blocked at two: the `slug` input schema, and
 *         isCanonicalPath() in bbWrite, which refuses any path the URL parser would
 *         rewrite (collapsed dot segments, their %2e forms, backslashes) or that
 *         contains an encoded "/", "\", or "." (enc() and PATH_SEGMENT do NOT stop
 *         dot segments: enc("..") is "..", and dots are legal slug characters).
 *     So the path cannot be redirected to a sub-resource like /merge or /decline,
 *     or to another endpoint.
 *   - Inline/multi-line/mention/reply comments (and pending comments) all ride on
 *     the SAME comments POST, so they do not widen the write boundary — it stays
 *     exactly the endpoints above (sixteen).
 *   - Emoji reactions on comments are NOT supported: Bitbucket Cloud's public REST
 *     API has no reactions endpoint (only Bitbucket Data Center does).
 *
 * Robustness: every request has a timeout (BITBUCKET_TIMEOUT_MS, default 30s) so a
 * stalled connection can't hang the server; reads (GET) retry with backoff on
 * 429/502/503/504, honoring Retry-After. Writes are NOT auto-retried (a retried
 * POST could double-post a comment or PR), so a 429 on a write surfaces directly.
 * List/comment reads auto-paginate up to a bounded number of pages.
 *
 * Auth: Bitbucket Cloud scoped API token (starts with ATATT). Basic auth =
 *       base64("<email>:<token>"). Scoped tokens do NOT imply one scope from
 *       another, so select each one explicitly. Exact scopes:
 *         read:repository:bitbucket   files, branches, repo info, AND the diff/
 *                                     diffstat 302 redirect target (without it the
 *                                     diff tool 403s even with the PR scope)
 *         read:pullrequest:bitbucket  list/get PRs, comments, PR diff endpoints,
 *                                     and posting, editing, and resolving comments
 *         read:workspace:bitbucket    list_workspace_members (and list repos)
 *         write:pullrequest:bitbucket review actions (approve/request-changes),
 *                                     create PR, and update PR — omit to keep the
 *                                     token from changing PRs themselves
 *         write:repository:bitbucket  upload_pull_request_image (Downloads POST),
 *                                     create_branch, and create_commit — optional.
 *                                     Bitbucket lets it do more (delete branches and
 *                                     downloads, push anything); this server exposes
 *                                     none of that
 *         read:pipeline:bitbucket     pipelines, steps, logs, test reports, deployments
 *                                     and environments — optional
 *         write:pipeline:bitbucket    run_pipeline — optional
 *         read:account:bitbucket      list_workspaces, list_my_pull_requests,
 *                                     list_my_review_requests, and get_default_reviewers'
 *                                     exclude_current_user (they call GET /user) — optional
 *       Read + comment set = the three read:* scopes (reads, plus posting, editing,
 *       and resolving comments). Read + write = add write:pullrequest (which also
 *       covers PR tasks).
 *
 * Required environment variables:
 *   ATLASSIAN_USER_EMAIL   your Atlassian account email
 *   ATLASSIAN_API_TOKEN    a scoped API token (starts with ATATT...)
 * Optional:
 *   BITBUCKET_TIMEOUT_MS   per-request timeout in ms (default 30000)
 *   BITBUCKET_PROTECTED_BRANCHES
 *                          more branch names agents may never write to, separated
 *                          by commas. Also read from the .env file beside this
 *                          one, however the server was started
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { readFileSync, realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { basename, extname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const EMAIL = process.env.ATLASSIAN_USER_EMAIL;
const TOKEN = process.env.ATLASSIAN_API_TOKEN;

if (!EMAIL || !TOKEN) {
  process.stderr.write(
    "[bitbucket-mcp] Missing ATLASSIAN_USER_EMAIL and/or ATLASSIAN_API_TOKEN.\n"
  );
  process.exit(1);
}

const API_ORIGIN = "https://api.bitbucket.org";
const BASE = API_ORIGIN + "/2.0";
const AUTH = "Basic " + Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64");
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100; // ceiling for a single list call (server auto-paginates to reach it)
const MAX_PAGELEN = 50; // Bitbucket's per-request page size for these list endpoints
const LIST_MAX_PAGES = 5; // bound auto-pagination of list endpoints (safety)
const DIFFSTAT_PAGELEN = 500; // Bitbucket default; max 5000
const MAX_DIFFSTAT_PAGES = 10; // safety cap when following `next` links
const DEFAULT_MAX_DIFF_CHARS = 200_000;
const MAX_FILE_CHARS = 50_000; // cap one get_file result so it stays under the agent's tool-output budget
const DEFAULT_LINE_COUNT = 400; // window size when get_file is given start_line without line_count
const MAX_DIR_DEPTH = 5; // ceiling for list_directory recursion — a bounded shallow tree, never the whole repo
const MAX_REDIRECTS = 5; // diff/diffstat 302 once; this is headroom + a loop guard
const MAX_THREAD_HOPS = 20; // bound the parent walk when pointing a reply at its thread's top-level comment
const PR_STATE_OPEN = "OPEN"; // the only state Bitbucket lets a PR be edited in
const THREAD_ACTION = Object.freeze({ RESOLVE: "resolve", REOPEN: "reopen" });
const TIMEOUT_MS = Number(process.env.BITBUCKET_TIMEOUT_MS) || 30_000;
const MAX_RETRIES = 3; // GET only; writes are never auto-retried
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // upload_pull_request_image cap: plenty for a screenshot
const MAX_NAME_STEM = 80; // characters kept from the caller's filename in an uploaded image's name
const MAX_COMMIT_FILES = 100; // create_commit: files per commit
const MAX_COMMIT_BYTES = 5 * 1024 * 1024; // create_commit: total UTF-8 bytes of all file contents
const MAX_COMMIT_PATH_CHARS = 1024; // create_commit: one file path
const MAX_MESSAGE_BYTES = 128 * 1024; // Bitbucket's limit on a commit message
const MAX_PIPELINE_VARIABLES = 50; // run_pipeline: variables per run
const MAX_SCAN_REPOS = 40; // workspace-wide PR searches look at this many repos (most recently updated first)
const SCAN_CONCURRENCY = 5; // …and query them this many at a time
const MAX_LOG_CHARS = 50_000; // get_pipeline_step_log: characters returned (the END of the log)

// Regex source for a bare UUID (no braces), shared by toReviewer, the `slug`
// input schema, and the write allowlist's path segments.
const UUID_SOURCE = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const backoffMs = (attempt) => Math.min(500 * 2 ** attempt, 8_000);

/** Error carrying the HTTP status, so callers can react to specific codes (e.g.
 *  review_pull_request treating a 404 on withdraw as "already neutral"). */
class BitbucketError extends Error {
  constructor(status, statusText, where, body) {
    super(`Bitbucket API ${status} ${statusText} for ${where}${body ? ` — ${String(body).slice(0, 300)}` : ""}`);
    this.name = "BitbucketError";
    this.status = status;
    this.body = body ? String(body) : ""; // the response body alone, for matching without the request path
  }
}

/**
 * Single fetch with a hard timeout and (for reads) bounded retry on transient
 * failures. Never follows redirects itself — callers pass redirect:"manual" and
 * handle 3xx — so this can't move a request off-origin. Honors Retry-After on
 * 429. Writes pass { retry:false } so a POST is never silently repeated.
 */
async function doFetch(url, init, { retry = false } = {}) {
  const target = typeof url === "string" ? url : url.href;
  let lastErr;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    let res;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      lastErr = e;
      const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
      if (retry && attempt < MAX_RETRIES) {
        await sleep(backoffMs(attempt));
        continue;
      }
      throw new Error(
        timedOut
          ? `Request to ${target} timed out after ${TIMEOUT_MS}ms (raise BITBUCKET_TIMEOUT_MS if needed).`
          : `Network error contacting ${target}: ${e?.message || e}`
      );
    }
    if (retry && RETRYABLE_STATUS.has(res.status) && attempt < MAX_RETRIES) {
      const ra = Number(res.headers.get("retry-after"));
      await res.body?.cancel?.().catch(() => {}); // release the discarded error body before retrying
      await sleep(Number.isFinite(ra) && ra >= 0 ? Math.min(ra * 1000, 30_000) : backoffMs(attempt));
      continue;
    }
    return res;
  }
  throw lastErr ?? new Error(`Request to ${target} failed after ${MAX_RETRIES + 1} attempts.`);
}

/**
 * Read primitive. Hard-coded to GET. `pathOrUrl` is either a path beginning with
 * "/" (joined to BASE) or an absolute api.bitbucket.org URL (used to follow the
 * `next` pagination links, which come back fully-qualified). `raw` returns text
 * (file contents / unified diffs); otherwise JSON. Array-valued params are
 * appended once per element so repeatable params (e.g. `path`) work.
 *
 * Redirects are followed MANUALLY so the origin allowlist — not undici's implicit
 * cross-origin header stripping — is what guarantees the Authorization header
 * never leaves api.bitbucket.org. The diff/diffstat endpoints 302 to a
 * same-origin repository URL; a Location pointing off-host is refused here.
 */
async function bbGet(pathOrUrl, { params, raw = false } = {}) {
  let url = new URL(pathOrUrl.startsWith("http") ? pathOrUrl : BASE + pathOrUrl);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === "") continue;
      if (Array.isArray(v)) {
        for (const item of v) {
          if (item !== undefined && item !== null && item !== "") url.searchParams.append(k, String(item));
        }
      } else {
        url.searchParams.set(k, String(v));
      }
    }
  }
  for (let hop = 0; ; hop++) {
    if (url.origin !== API_ORIGIN) {
      throw new Error(`Refusing to GET non-Bitbucket origin: ${url.origin}`);
    }
    const res = await doFetch(
      url,
      {
        method: "GET", // never anything else
        headers: { Authorization: AUTH, Accept: raw ? "*/*" : "application/json" },
        redirect: "manual", // we re-validate each hop's origin ourselves (below)
      },
      { retry: true }
    );
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (location) {
      if (hop >= MAX_REDIRECTS) throw new Error(`Too many redirects (>${MAX_REDIRECTS}) starting from ${pathOrUrl}`);
      url = new URL(location, url); // resolve relative Location; origin re-checked next loop
      continue;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new BitbucketError(res.status, res.statusText, pathOrUrl, body);
    }
    return raw ? res.text() : res.json();
  }
}

/**
 * Auto-paginating GET for list endpoints. Follows Bitbucket's `next` link,
 * accumulating up to `limit` items, bounded by `maxPages`. Returns the collected
 * values plus has_more (true if more exist beyond what was returned, or the page
 * cap was hit). This replaces the old single-page behavior, which silently
 * truncated at one pagelen with no way to page past it.
 */
async function bbGetAll(path, { params = {}, limit = DEFAULT_LIMIT, maxPages = LIST_MAX_PAGES } = {}) {
  const items = [];
  let url = path;
  let p = { ...params, pagelen: Math.min(limit, MAX_PAGELEN) };
  let more = false;
  for (let page = 0; url; page++) {
    if (page >= maxPages) {
      more = true;
      break;
    }
    const data = await bbGet(url, p ? { params: p } : undefined);
    for (const v of data.values || []) {
      if (items.length >= limit) {
        more = true;
        break;
      }
      items.push(v);
    }
    if (items.length >= limit) {
      if (data.next) more = true;
      break;
    }
    url = data.next || null;
    p = undefined; // `next` already carries the query string
  }
  return { values: items, has_more: more };
}

const WRITE_METHODS = new Set(["POST", "PUT", "DELETE"]);
const API_PATH_PREFIX = new URL(BASE).pathname; // "/2.0"

// The PR fields update_pull_request may send, shared by the body allowlist, the
// body builder, and the before/after tripwire so the three can't drift apart.
// Everything else in the PR schema — source, state, close_source_branch,
// merge_commit, … — is refused.
const PR_FIELD = Object.freeze({
  TITLE: "title",
  DESCRIPTION: "description",
  REVIEWERS: "reviewers",
  DRAFT: "draft",
  DESTINATION: "destination",
});
const PR_UPDATE_FIELDS = Object.values(PR_FIELD);
// Watched by the tripwire, but deliberately NOT sendable — this server can't change it.
const CLOSE_SOURCE_BRANCH = "close_source_branch";

// A percent-encoded "/", "\", or "." inside a path segment. No legitimate write
// path contains one (slugs are limited to [A-Za-z0-9._-] or a brace-wrapped UUID,
// ids to digits), and a server that decoded it could route to a path other than
// the one that was checked.
const ENCODED_SEPARATOR = /%(2f|5c|2e)/i;

/**
 * Whether `path` reaches Bitbucket exactly as written. The URL parser collapses
 * "." and ".." segments (including their %2e forms) and turns "\" into "/", so a
 * string like `/repositories/../snippets/pullrequests/1/comments/2` can match an
 * allowlist pattern yet hit a different endpoint. Any path the parser would
 * rewrite — or that hides an encoded separator a server might decode — is refused.
 * Exported so this layer can be tested on its own, independent of the
 * allowlist's segment pattern (which currently also refuses these escapes). It
 * catches dot segments, backslashes, %2F / %5C / %2E, a query or fragment, a
 * non-string, and any raw character the URL parser would rewrite (a space, a
 * brace, a double quote, a tab, non-ASCII, …). It does NOT refuse anything the
 * parser leaves alone: other percent-escapes like %252F or %3B, and raw
 * characters such as ' ! * ( ) ~ ; @ — and enc() leaves ' ! * ( ) ~ unencoded,
 * so those can reach this layer from a real call site. Only `slug` and
 * PATH_SEGMENT refuse them.
 * @param {unknown} path - Request path relative to /2.0, already percent-encoded.
 * @returns {boolean} true only for a string whose parsed URL keeps the API origin and exactly this path,
 *   with no query, fragment, or encoded "/", "\", or ".".
 */
export const isCanonicalPath = (path) => {
  if (typeof path !== "string" || ENCODED_SEPARATOR.test(path)) return false;
  try {
    const url = new URL(BASE + path);
    return url.origin === API_ORIGIN && url.pathname === API_PATH_PREFIX + path && !url.search && !url.hash;
  } catch {
    return false;
  }
};

/**
 * Whether `obj` is a non-empty plain object whose own keys all appear in `allowed`.
 * @param {unknown} obj - The value to check (a request body or a nested piece of one).
 * @param {string[]} allowed - The only keys permitted.
 * @returns {boolean} false for null, arrays, primitives, `{}`, or any key outside `allowed`.
 */
const hasOnlyKeys = (obj, allowed) =>
  obj !== null &&
  typeof obj === "object" &&
  !Array.isArray(obj) &&
  Object.keys(obj).length > 0 &&
  Object.keys(obj).every((k) => allowed.includes(k));

/**
 * Whether `v` is a string.
 * @param {unknown} v - Any value.
 * @returns {boolean} true for a primitive string (including "").
 */
const isString = (v) => typeof v === "string";

// Branches agents may never write to: environment branches, release branches and
// the default branches. Changes reach them only through a pull request that a
// human merges. Matched against the WHOLE name, case-insensitively, after any
// leading "refs/heads/" is removed, so "feature/dev-tools" and
// "PROJ-123-release-notes" are NOT protected. These are the common names, always
// protected together with release/<anything>; a team adds its own through
// BITBUCKET_PROTECTED_BRANCHES, which keeps them out of this repository.
const DEFAULT_PROTECTED_BRANCHES = Object.freeze(["main", "master", "mainline", "dev", "develop", "stage", "staging", "prod"]);
const PROTECTED_BRANCHES_VAR = "BITBUCKET_PROTECTED_BRANCHES";
const BRANCH_PATTERN_RE = /^[a-z0-9._/*-]+$/i; // one entry: a branch name in which * may stand for letters and digits

/**
 * The branch names listed in one BITBUCKET_PROTECTED_BRANCHES value.
 * @param {string | undefined} value - Names separated by commas. `*` stands for one or more letters or digits.
 * @returns {string[]} the names, without blanks; [] when the value is missing or empty.
 * @throws {Error} on an entry that can't be a branch name, so a typo stops the server instead of leaving a branch open.
 */
export const parseProtectedBranches = (value) => {
  const names = (value ?? "").split(",").map((n) => n.trim()).filter(Boolean);
  const bad = names.find((n) => !BRANCH_PATTERN_RE.test(n));
  if (bad) throw new Error(`${PROTECTED_BRANCHES_VAR} has an entry that is not a branch name: "${bad}". Separate names with commas.`);
  return names;
};

/**
 * The BITBUCKET_PROTECTED_BRANCHES value in the text of a .env file. Nothing else in the file is looked at.
 * @param {string} text - The file's contents.
 * @returns {string | undefined} the last such line's value, without quotes or a trailing comment; undefined when there is none.
 */
export const protectedBranchesInEnvFile = (text) => {
  const lines = [...text.matchAll(new RegExp(`^[ \\t]*(?:export[ \\t]+)?${PROTECTED_BRANCHES_VAR}[ \\t]*=(.*)$`, "gm"))];
  if (!lines.length) return undefined;
  const value = lines.at(-1)[1].trim();
  return value.match(/^(["'])(.*?)\1/)?.[2] ?? value.replace(/(?:^|\s+)#.*$/, "");
};

/**
 * The text of the .env file beside this one. An MCP client that passes the
 * credentials itself doesn't load that file, and must not lose the names in it.
 * @returns {string} the contents, or "" when there is no such file.
 * @throws {Error} when the file exists but can't be read.
 */
const readEnvFile = () => {
  try {
    return readFileSync(new URL(".env", import.meta.url), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return "";
    throw err;
  }
};

/**
 * Build the test for a protected branch name.
 * @param {readonly string[]} names - Names as parseProtectedBranches returns them.
 * @returns {RegExp} matches a whole name, ignoring case; release/<anything> is always included.
 */
export const buildProtectedBranchRe = (names) => {
  const sources = names.map((n) => n.replace(/[.]/g, "\\.").replace(/\*/g, "[a-z0-9]+"));
  return new RegExp(`^(?:${[...sources, "release\\/[\\s\\S]*"].join("|")})$`, "i");
};

/**
 * Every protected name: the common ones, then those from the environment and from the .env file. The two add up, so
 * neither can take a name off the other's list. Exits when a list can't be read, since a guard with gaps is worse.
 * @returns {string[]} the names, each once.
 */
const loadProtectedBranches = () => {
  try {
    const own = [process.env[PROTECTED_BRANCHES_VAR], protectedBranchesInEnvFile(readEnvFile())].flatMap(parseProtectedBranches);
    return [...new Set([...DEFAULT_PROTECTED_BRANCHES, ...own])];
  } catch (err) {
    process.stderr.write(`[bitbucket-mcp] ${err.message}\n`);
    process.exit(1);
  }
};

const PROTECTED_BRANCHES = loadProtectedBranches();
const PROTECTED_BRANCH_RE = buildProtectedBranchRe(PROTECTED_BRANCHES);
const PROTECTED_BRANCHES_TEXT = [...PROTECTED_BRANCHES, "release/*"].join(", "); // for the tool descriptions

/**
 * Whether `name` is an env, release or protected branch: one of PROTECTED_BRANCHES or
 * release/<anything>. The whole name must match (case-insensitive) once leading
 * "refs/heads/" prefixes and surrounding whitespace are removed.
 * @param {unknown} name - A branch name as the caller wrote it.
 * @returns {boolean} true for a protected name; false for anything else, including non-strings
 *   (callers reject non-strings with their own schema/body rules).
 */
export const isProtectedBranch = (name) => {
  if (typeof name !== "string") return false;
  let n = name.trim();
  while (/^refs\/heads\//i.test(n)) n = n.replace(/^refs\/heads\//i, "");
  return PROTECTED_BRANCH_RE.test(n);
};

/**
 * The refusal text for a write aimed at a protected branch.
 * @param {string} name - The branch name the caller asked for.
 * @returns {string} an error message naming the branch and the pull-request route.
 */
export const protectedBranchMessage = (name) =>
  `Refused: "${name}" is an env, release or protected branch. Agents may not write to env, release or protected branches; changes reach them only by pull request (create_branch from a feature name, create_commit there, then create_pull_request).`;

// --- Bitbucket's nested request shapes: each builder sits next to the check that
// accepts exactly what it builds, so the two can't drift apart. ---

/**
 * Build a branch reference, as used for a PR's source and destination.
 * @param {string} name - Branch name (may contain slashes).
 * @returns {{ branch: { name: string } }} the reference.
 */
const branchRef = (name) => ({ branch: { name } });

/**
 * Whether `v` is exactly a branch reference as branchRef builds it — never one
 * naming a repository or commit.
 * @param {unknown} v - A candidate `destination` value.
 * @returns {boolean} true only for `{ branch: { name: <non-empty string> } }`.
 */
const isBranchRef = (v) => hasOnlyKeys(v, ["branch"]) && hasOnlyKeys(v.branch, ["name"]) && isString(v.branch.name) && v.branch.name.length > 0;

/**
 * Build a comment's text payload.
 * @param {string} raw - Comment text (Bitbucket Markdown).
 * @returns {{ content: { raw: string } }} the payload.
 */
const commentText = (raw) => ({ content: { raw } });

/**
 * Whether `v` is exactly a comment-text payload as commentText builds it.
 * @param {unknown} v - A candidate request body.
 * @returns {boolean} true only for `{ content: { raw: <string> } }`.
 */
const isCommentText = (v) => hasOnlyKeys(v, ["content"]) && hasOnlyKeys(v.content, ["raw"]) && isString(v.content.raw);

// The two ways a reviewer can be named, as toReviewer builds them.
const REVIEWER_REF_KEYS = ["uuid", "account_id"];

/**
 * Whether `v` is a reviewer reference as toReviewer builds it.
 * @param {unknown} v - One entry of a `reviewers` array.
 * @returns {boolean} true only for `{ uuid: <string> }` or `{ account_id: <string> }`.
 */
const isReviewerRef = (v) => hasOnlyKeys(v, REVIEWER_REF_KEYS) && Object.keys(v).length === 1 && Object.values(v).every(isString);

/**
 * Whether `v` is a list of reviewer references.
 * @param {unknown} v - A candidate `reviewers` value.
 * @returns {boolean} true for an array (possibly empty) whose every entry passes isReviewerRef.
 */
const isReviewerList = (v) => Array.isArray(v) && v.every(isReviewerRef);

/**
 * Whether `v` is a boolean.
 * @param {unknown} v - Any value.
 * @returns {boolean} true only for `true` or `false`.
 */
const isBoolean = (v) => typeof v === "boolean";

// The type each sendable PR field must have, keyed by PR_FIELD.
const PR_FIELD_RULES = Object.freeze({
  [PR_FIELD.TITLE]: isString,
  [PR_FIELD.DESCRIPTION]: isString,
  [PR_FIELD.REVIEWERS]: isReviewerList,
  [PR_FIELD.DRAFT]: isBoolean,
  [PR_FIELD.DESTINATION]: isBranchRef,
});
/**
 * Find a field that has no type rule of its own. Only OWN properties count, so a
 * field named like an inherited Object method ("constructor", "toString", …)
 * can't pass by borrowing the prototype's function. Exported for tests (pure).
 * @param {string[]} fields - Field names that must each have a rule.
 * @param {object} rules - Map of field name → predicate.
 * @returns {string|undefined} the first field without an own function rule, or undefined when all have one.
 * @throws {TypeError} when `rules` is null or undefined (from Object.hasOwn) and `fields` is non-empty.
 */
export const findFieldWithoutRule = (fields, rules) =>
  fields.find((f) => !(Object.hasOwn(rules, f) && typeof rules[f] === "function"));

// Fail at startup — not on the first update — if a sendable field is ever added
// to PR_FIELD without a type rule here.
const fieldWithoutRule = findFieldWithoutRule(PR_UPDATE_FIELDS, PR_FIELD_RULES);
if (fieldWithoutRule) throw new Error(`[bitbucket-mcp] PR_FIELD_RULES has no type rule for "${fieldWithoutRule}".`);

/**
 * Body rule for `PUT .../pullrequests/{id}`: only PR_UPDATE_FIELDS, each of the
 * type PR_FIELD_RULES gives it — so a `destination` may name nothing but a branch
 * (never a different repository or commit), and `reviewers` only uuid/account_id refs.
 * @param {unknown} body - The parsed JSON body bbWrite is about to send.
 * @returns {boolean} true when the body stays inside the update boundary; false for
 *   a missing/empty body, any other field, or a field of the wrong type.
 */
const isAllowedPullRequestUpdate = (body) =>
  hasOnlyKeys(body, PR_UPDATE_FIELDS) && Object.entries(body).every(([field, value]) => PR_FIELD_RULES[field](value) === true);

/**
 * Body rule for `PUT .../comments/{cid}`: only the comment's text, so an edit
 * can't re-anchor or re-parent a comment.
 * @param {unknown} body - The parsed JSON body bbWrite is about to send.
 * @returns {boolean} true only for exactly `{ content: { raw: <string> } }`.
 */
const isAllowedCommentUpdate = isCommentText;

// One workspace or repo segment as it may appear in a write path: a slug made of
// the characters `slug` allows, or a brace-wrapped UUID as enc() encodes it
// (%7B…%7D). Nothing else — no other "%" escape (so no %2F, no double-encoded
// %252F), no ";", "@", or non-ASCII — can match, so the allowlist enforces the
// same character set as the input schema rather than trusting it.
const PATH_SEGMENT = `(?:[A-Za-z0-9._-]+|%7[Bb]${UUID_SOURCE}%7[Dd])`;

/**
 * Build an anchored allowlist pattern for a path under one repository.
 * @param {string} suffix - Regex source for what follows the repo segment, e.g. "/downloads".
 * @returns {RegExp} `^/repositories/<segment>/<segment><suffix>$`.
 */
const repoRoute = (suffix) => new RegExp(`^/repositories/${PATH_SEGMENT}/${PATH_SEGMENT}${suffix}$`);

/**
 * Build an anchored allowlist pattern for a path under one repository's
 * pullrequests collection.
 * @param {string} [suffix] - Regex source for what follows `/pullrequests`, e.g. String.raw`/\d+/approve`; "" for the collection itself.
 * @returns {RegExp} `^/repositories/<segment>/<segment>/pullrequests<suffix>$`.
 */
const pullRequestRoute = (suffix = "") => repoRoute(`/pullrequests${suffix}`);

// --- Images for upload_pull_request_image (repository Downloads). ---

// The image types the upload accepts, recognized by their leading bytes (never
// by the file's extension). `ext` is the one extension an uploaded name gets;
// `aliases` are the extensions a caller's filename may already carry.
const IMAGE_TYPES = Object.freeze({
  png: { mime: "image/png", ext: "png", aliases: ["png"] },
  jpeg: { mime: "image/jpeg", ext: "jpg", aliases: ["jpg", "jpeg"] },
  gif: { mime: "image/gif", ext: "gif", aliases: ["gif"] },
  webp: { mime: "image/webp", ext: "webp", aliases: ["webp"] },
});
const IMAGE_EXTENSIONS = new Set(Object.values(IMAGE_TYPES).flatMap((t) => t.aliases));

// The only names an upload may carry: a UTC timestamp and 8 random hex digits in
// front of the caller's (sanitized) name, as buildDownloadName makes them.
// Bitbucket REPLACES a download that has the same name, so the allowlist itself
// refuses any other name — an upload can't target an existing file by name.
export const DOWNLOAD_NAME_RE = new RegExp(`^\\d{8}T\\d{6}Z-[0-9a-f]{8}-[A-Za-z0-9._-]{1,${MAX_NAME_STEM}}\\.(?:png|jpg|gif|webp)$`);

/**
 * Identify an image by its leading bytes.
 * @param {Uint8Array} buf - File contents (at least the first 12 bytes).
 * @returns {{ mime: string, ext: string, aliases: string[] }|null} the IMAGE_TYPES entry, or null for anything else.
 */
export const detectImageType = (buf) => {
  const b = (i) => buf[i];
  const ascii = (start, s) => [...s].every((c, i) => b(start + i) === c.charCodeAt(0));
  if (buf.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => b(i) === v)) return IMAGE_TYPES.png;
  if (buf.length >= 3 && b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff) return IMAGE_TYPES.jpeg;
  if (buf.length >= 6 && (ascii(0, "GIF87a") || ascii(0, "GIF89a"))) return IMAGE_TYPES.gif;
  if (buf.length >= 12 && ascii(0, "RIFF") && ascii(8, "WEBP")) return IMAGE_TYPES.webp;
  return null;
};

/**
 * Build the unique name an image is uploaded under:
 * `<YYYYMMDDTHHMMSSZ>-<8 hex>-<sanitized stem>.<ext>`. The stem keeps only
 * [A-Za-z0-9._-] (other runs become "-") and at most MAX_NAME_STEM characters.
 * The extension always matches the detected type.
 * @param {string} requested - The caller's filename, or the local file's name.
 * @param {{ ext: string, aliases: string[] }} type - The detected IMAGE_TYPES entry.
 * @param {Date} [now] - Clock, for tests.
 * @param {string} [rand] - 8 hex digits, for tests; random by default.
 * @returns {string} a name that matches DOWNLOAD_NAME_RE.
 * @throws {Error} when the requested name has an image extension that disagrees with the contents.
 */
export const buildDownloadName = (requested, type, now = new Date(), rand = randomBytes(4).toString("hex")) => {
  const base = basename(String(requested));
  const ext = extname(base).slice(1).toLowerCase();
  const isImageExt = IMAGE_EXTENSIONS.has(ext);
  if (isImageExt && !type.aliases.includes(ext)) {
    throw new Error(`The filename ends in .${ext}, but the file's contents are ${type.mime}. Rename it (or omit the extension).`);
  }
  const stem =
    (isImageExt ? base.slice(0, -(ext.length + 1)) : base)
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .slice(0, MAX_NAME_STEM)
      .replace(/^[-.]+|[-.]+$/g, "") || "image";
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${stamp}-${rand}-${stem}.${type.ext}`;
};

/**
 * Form rule for `POST .../downloads`: exactly one `files` entry, an image of an
 * accepted type and size, under a name DOWNLOAD_NAME_RE accepts whose extension
 * matches its type.
 * @param {unknown} form - The FormData bbWrite is about to send.
 * @returns {boolean} true only for a single uniquely-named image upload.
 */
export const isAllowedDownloadUpload = (form) => {
  if (!(form instanceof FormData)) return false;
  const entries = [...form.entries()];
  if (entries.length !== 1) return false;
  const [key, file] = entries[0];
  if (key !== "files" || !(file instanceof Blob) || typeof file.name !== "string") return false;
  const type = Object.values(IMAGE_TYPES).find((t) => t.mime === file.type);
  return Boolean(type) && DOWNLOAD_NAME_RE.test(file.name) && file.name.endsWith(`.${type.ext}`) && file.size > 0 && file.size <= MAX_IMAGE_BYTES;
};

// --- Bodies for the writes added for parity with the Atlassian MCP server's
// Bitbucket tools (tasks, branches, commits, pipelines). Each
// rule accepts exactly what the matching tool builds and nothing else. ---

const TASK_STATES = Object.freeze(["RESOLVED", "UNRESOLVED"]);
const PIPELINE_REF_TYPES = Object.freeze(["branch", "tag"]);
const PIPELINE_SELECTOR_TYPES = Object.freeze(["default", "custom", "branches", "tags", "bookmarks", "pull-requests"]);
// Top-level multipart field names the Source API treats as commit metadata
// rather than as a file path. `files` would DELETE paths and `author` would
// override the commit author; neither is ever sent.
const COMMIT_FIELD = Object.freeze({ MESSAGE: "message", BRANCH: "branch", PARENTS: "parents" });
const COMMIT_RESERVED_NAMES = Object.freeze(["message", "branch", "parents", "author", "files"]);
const COMMIT_HASH_PATTERN = /^[0-9a-fA-F]{4,64}$/;

/**
 * Whether `v` is a non-empty string.
 * @param {unknown} v - Any value.
 * @returns {boolean} true only for a string with at least one character.
 */
const isNonEmptyString = (v) => isString(v) && v.length > 0;

/**
 * Whether `v` is a string within the 128 KiB message limit.
 * @param {unknown} v - Any value.
 * @returns {boolean} true for a string of at most MAX_MESSAGE_BYTES UTF-8 bytes.
 */
const isMessage = (v) => isString(v) && Buffer.byteLength(v) <= MAX_MESSAGE_BYTES;

/**
 * Body rule for `POST .../pullrequests/{id}/tasks`: the task text, optionally
 * anchored to a comment id.
 * @param {unknown} body - The parsed JSON body bbWrite is about to send.
 * @returns {boolean} true for `{ content: { raw: <non-empty string> }, comment?: { id: <positive integer> } }`.
 */
const isAllowedTaskCreate = (body) =>
  hasOnlyKeys(body, ["content", "comment"]) &&
  hasOnlyKeys(body.content, ["raw"]) &&
  isNonEmptyString(body.content.raw) &&
  (body.comment === undefined || (hasOnlyKeys(body.comment, ["id"]) && Number.isInteger(body.comment.id) && body.comment.id > 0));

/**
 * Body rule for `PUT .../pullrequests/{id}/tasks/{tid}`: the state and nothing
 * else, so a task's text can't be rewritten through this tool.
 * @param {unknown} body - The parsed JSON body bbWrite is about to send.
 * @returns {boolean} true only for `{ state: "RESOLVED" | "UNRESOLVED" }`.
 */
const isAllowedTaskState = (body) => hasOnlyKeys(body, ["state"]) && TASK_STATES.includes(body.state);

/**
 * Body rule for `POST .../refs/branches`: a name and the commit to start from.
 * @param {unknown} body - The parsed JSON body bbWrite is about to send.
 * @returns {boolean} true only for `{ name: <non-empty string, not a protected branch>, target: { hash: <hex> } }`.
 */
const isAllowedBranchCreate = (body) =>
  hasOnlyKeys(body, ["name", "target"]) &&
  isNonEmptyString(body.name) &&
  body.name.length <= 255 &&
  !isProtectedBranch(body.name) &&
  hasOnlyKeys(body.target, ["hash"]) &&
  isString(body.target.hash) &&
  COMMIT_HASH_PATTERN.test(body.target.hash);

/**
 * Whether `p` is a file path the commit upload may write: relative, no empty,
 * "." or ".." segment, no backslash or control character, not one of the Source
 * API's metadata field names at the top level.
 * @param {unknown} p - A candidate repo-relative path.
 * @returns {boolean} true for a safe, plain repo path.
 */
export const isSafeCommitPath = (p) =>
  isString(p) &&
  p.length > 0 &&
  p.length <= MAX_COMMIT_PATH_CHARS &&
  !COMMIT_RESERVED_NAMES.includes(p) &&
  // eslint-disable-next-line no-control-regex
  !/[\\\u0000-\u001f\u007f]/.test(p) &&
  p.split("/").every((s) => s !== "" && s !== "." && s !== "..");

/**
 * Form rule for `POST .../src`: ONE commit made of a message, a branch, an
 * optional single parent, and 1..MAX_COMMIT_FILES files given as plain text
 * fields named by their path. There is no `files` field (which deletes paths)
 * and no `author` override, no file part (binary upload), no duplicate field,
 * and the contents total at most MAX_COMMIT_BYTES.
 * @param {unknown} form - The FormData bbWrite is about to send.
 * @returns {boolean} true only for a well-formed single-commit upload.
 */
export const isAllowedCommitUpload = (form) => {
  if (!(form instanceof FormData)) return false;
  const entries = [...form.entries()];
  if (entries.some(([, v]) => typeof v !== "string")) return false;
  const keys = entries.map(([k]) => k);
  if (new Set(keys).size !== keys.length) return false;
  const get = (k) => entries.find(([key]) => key === k)?.[1];
  const files = entries.filter(([k]) => !COMMIT_RESERVED_NAMES.includes(k));
  if (keys.some((k) => COMMIT_RESERVED_NAMES.includes(k) && !Object.values(COMMIT_FIELD).includes(k))) return false; // no author, no files
  const message = get(COMMIT_FIELD.MESSAGE);
  const branch = get(COMMIT_FIELD.BRANCH);
  const parents = get(COMMIT_FIELD.PARENTS);
  if (!isNonEmptyString(message) || !isMessage(message) || !isNonEmptyString(branch) || branch.length > 255) return false;
  if (isProtectedBranch(branch)) return false;
  if (parents !== undefined && !COMMIT_HASH_PATTERN.test(parents)) return false;
  if (files.length < 1 || files.length > MAX_COMMIT_FILES || !files.every(([k]) => isSafeCommitPath(k))) return false;
  return files.reduce((sum, [, v]) => sum + Buffer.byteLength(v), 0) <= MAX_COMMIT_BYTES;
};

/**
 * Whether `t` is the `target` of a pipeline run: a branch or tag, optionally
 * pinned to a commit and/or a named pipeline definition.
 * @param {unknown} t - A candidate `target` value.
 * @returns {boolean} true only for the shape run_pipeline builds.
 */
const isPipelineTarget = (t) =>
  hasOnlyKeys(t, ["type", "ref_type", "ref_name", "commit", "selector"]) &&
  t.type === "pipeline_ref_target" &&
  PIPELINE_REF_TYPES.includes(t.ref_type) &&
  isNonEmptyString(t.ref_name) &&
  !(t.ref_type === "branch" && isProtectedBranch(t.ref_name)) &&
  (t.commit === undefined || (hasOnlyKeys(t.commit, ["type", "hash"]) && t.commit.type === "commit" && isString(t.commit.hash) && COMMIT_HASH_PATTERN.test(t.commit.hash))) &&
  (t.selector === undefined ||
    (hasOnlyKeys(t.selector, ["type", "pattern"]) && PIPELINE_SELECTOR_TYPES.includes(t.selector.type) && (t.selector.pattern === undefined || isString(t.selector.pattern))));

/**
 * Whether `v` is one pipeline variable as run_pipeline builds it.
 * @param {unknown} v - One entry of `variables`.
 * @returns {boolean} true only for `{ key: <non-empty>, value: <string>, secured?: <boolean> }`.
 */
const isPipelineVariable = (v) => hasOnlyKeys(v, ["key", "value", "secured"]) && isNonEmptyString(v.key) && isString(v.value) && (v.secured === undefined || isBoolean(v.secured));

/**
 * Body rule for `POST .../pipelines`: a ref target and up to MAX_PIPELINE_VARIABLES variables.
 * @param {unknown} body - The parsed JSON body bbWrite is about to send.
 * @returns {boolean} true only for the run shape; nothing else (no `variables` outside the list, no extra fields).
 */
const isAllowedPipelineRun = (body) =>
  hasOnlyKeys(body, ["target", "variables"]) &&
  isPipelineTarget(body.target) &&
  (body.variables === undefined || (Array.isArray(body.variables) && body.variables.length <= MAX_PIPELINE_VARIABLES && body.variables.every(isPipelineVariable)));

/**
 * The set of write endpoints this server may touch. Each entry is a (method,
 * path-pattern) pair, plus — for the PUTs, whose body decides what changes — a
 * `body` rule. bbWrite rejects anything that doesn't match exactly, so
 * delete and arbitrary targets are unreachable. The patterns are
 * anchored; a workspace/repo segment (PATH_SEGMENT) cannot contain a slash or any
 * "%" escape other than an encoded UUID's braces, and the PR and comment ids are
 * constrained to digits. A "." or ".." segment WOULD still match PATH_SEGMENT
 * (dots are legal in slugs), which is why isWriteAllowed also requires isCanonicalPath.
 */
const WRITE_ALLOWLIST = [
  { method: "POST", re: pullRequestRoute(), what: "create pull request" },
  { method: "PUT", re: pullRequestRoute(String.raw`/\d+`), body: isAllowedPullRequestUpdate, what: "update PR title/description/reviewers/draft/destination" },
  { method: "POST", re: pullRequestRoute(String.raw`/\d+/comments`), what: "comment on PR" },
  { method: "PUT", re: pullRequestRoute(String.raw`/\d+/comments/\d+`), body: isAllowedCommentUpdate, what: "edit a PR comment's text" },
  { method: "POST", re: pullRequestRoute(String.raw`/\d+/comments/\d+/resolve`), what: "resolve a comment thread" },
  { method: "DELETE", re: pullRequestRoute(String.raw`/\d+/comments/\d+/resolve`), what: "reopen a comment thread" },
  { method: "POST", re: pullRequestRoute(String.raw`/\d+/approve`), what: "approve PR" },
  { method: "DELETE", re: pullRequestRoute(String.raw`/\d+/approve`), what: "un-approve PR" },
  { method: "POST", re: pullRequestRoute(String.raw`/\d+/request-changes`), what: "request changes on PR" },
  { method: "DELETE", re: pullRequestRoute(String.raw`/\d+/request-changes`), what: "withdraw request-changes on PR" },
  { method: "POST", re: repoRoute("/downloads"), multipart: true, body: isAllowedDownloadUpload, what: "upload a uniquely-named image to repository Downloads" },
  { method: "POST", re: pullRequestRoute(String.raw`/\d+/tasks`), body: isAllowedTaskCreate, what: "create a PR task" },
  { method: "PUT", re: pullRequestRoute(String.raw`/\d+/tasks/\d+`), body: isAllowedTaskState, what: "resolve or reopen a PR task (state only)" },
  { method: "POST", re: repoRoute("/refs/branches"), body: isAllowedBranchCreate, what: "create a branch from a commit" },
  { method: "POST", re: repoRoute("/src"), multipart: true, body: isAllowedCommitUpload, what: "create one commit from text files (no deletions, no author override)" },
  { method: "POST", re: repoRoute("/pipelines"), body: isAllowedPipelineRun, what: "run a pipeline on a branch or tag" },
];

/**
 * Pure predicate behind the write boundary: the method and path — and, for
 * entries with a body rule, the request body — must all match one allowlist
 * entry, and the path must be a string that survives URL parsing unchanged
 * (isCanonicalPath). A FormData body matches only a `multipart` entry, and a
 * `multipart` entry matches only a FormData body, so a form can't ride on a
 * JSON endpoint whose entry has no body rule. Exported so the boundary can be
 * exercised by tests without making any network call.
 * @param {string} method - HTTP method; only POST, PUT, and DELETE can ever pass.
 * @param {string} path - Request path relative to /2.0, already percent-encoded.
 * @param {unknown} [body] - The parsed JSON body, or the FormData, to send; checked only by entries with a body rule.
 * @returns {boolean} whether bbWrite may send this request.
 */
export function isWriteAllowed(method, path, body) {
  if (!WRITE_METHODS.has(method) || !isCanonicalPath(path)) return false;
  const multipart = body instanceof FormData;
  return WRITE_ALLOWLIST.some((e) => e.method === method && e.re.test(path) && Boolean(e.multipart) === multipart && (!e.body || e.body(body)));
}

/**
 * Copy a FormData entry by entry, so the copy that is checked is the one that is
 * sent and later changes to the caller's object can't reach the wire.
 * @param {FormData} form - The caller's form.
 * @returns {FormData} a new form with the same entries (files keep their names).
 */
const copyForm = (form) => {
  const out = new FormData();
  for (const [k, v] of form.entries()) {
    if (typeof v === "string") out.append(k, v);
    else out.append(k, v, v.name);
  }
  return out;
};

/**
 * Validate a write and produce exactly what will be sent. A JSON body is
 * serialized FIRST and the parsed result is what gets checked, so a toJSON() or
 * getter can't make the checked object differ from the bytes on the wire; a
 * FormData body is copied first and the copy is checked and sent. `path` must be
 * a primitive string, so it can't stringify differently when the URL is built.
 * Exported for tests (pure — no network).
 * @param {string} method - HTTP method.
 * @param {string} path - Request path relative to /2.0.
 * @param {unknown} [body] - The request body (JSON-able object or FormData); omitted for bodiless writes.
 * @returns {{ url: string, json: string|undefined, form: FormData|undefined }} the full URL and the exact
 *   JSON text or form to send.
 * @throws {Error} when the request is outside the write allowlist.
 */
export const prepareWrite = (method, path, body) => {
  const form = body instanceof FormData ? copyForm(body) : undefined;
  const json = body === undefined || form ? undefined : JSON.stringify(body);
  const checked = form ?? (json === undefined ? undefined : JSON.parse(json));
  if (!isWriteAllowed(method, path, checked)) {
    const shown = typeof path === "string" ? path : "(a non-string path)"; // never stringify a refused non-string
    throw new Error(
      `bbWrite refuses ${method} ${shown}: not in the write allowlist (or the body has a field it may not send). This server cannot delete PRs, comments, branches, files, or downloads; a PR update may change only title, description, reviewers, draft, and destination branch; this server cannot merge or decline PRs; task, branch, commit, and pipeline-run bodies are limited to the fields their tools send, and may not name an env, release, or protected branch; and an image upload must be one uniquely-named image.`
    );
  }
  return { url: BASE + path, json, form };
};

/**
 * The ONLY write primitive. It refuses any method other than POST/PUT/DELETE and
 * any request not in WRITE_ALLOWLIST (path, and body fields for every entry with a body rule) — see
 * prepareWrite. Callers build the request from validated arguments; the allowlist
 * is defense-in-depth so the boundary holds even if a call site is wrong. Like
 * bbGet it uses redirect:"manual" and refuses to follow a 3xx, so a write can
 * never be transparently redirected with creds attached. Writes are never retried.
 * @param {"POST"|"PUT"|"DELETE"} method - HTTP method.
 * @param {string} path - Request path relative to /2.0, built from enc()-encoded segments.
 * @param {{ body?: object|FormData }} [options] - `body` is sent as JSON, or as multipart/form-data when it is a FormData.
 * @returns {Promise<object|string|null>} the parsed JSON response; the raw text if it isn't JSON;
 *   null for a 204 / empty response (DELETE).
 * @throws {Error} when the request is outside the allowlist or Bitbucket answers with a redirect;
 *   {BitbucketError} for any other non-2xx status.
 */
async function bbWrite(method, path, { body } = {}) {
  const { url, json, form } = prepareWrite(method, path, body);
  const init = { method, headers: { Authorization: AUTH, Accept: "application/json" }, redirect: "manual" };
  if (form) {
    init.body = form; // fetch sets the multipart Content-Type and boundary itself
  } else if (json !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = json;
  }
  const res = await doFetch(url, init, { retry: false });
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get("location");
    throw new Error(`Refusing to follow a redirect on write ${method} ${path}${loc ? ` → ${loc}` : ""}. Writes must hit the endpoint directly.`);
  }
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new BitbucketError(res.status, res.statusText, path, t);
  }
  if (res.status === 204) return null; // No Content (DELETE)
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const clampLimit = (n) => {
  const v = Math.trunc(Number(n));
  if (!Number.isFinite(v) || v < 1) return DEFAULT_LIMIT;
  return Math.min(v, MAX_LIMIT);
};

/**
 * Percent-encode a repo-relative file path one segment at a time, preserving the
 * slashes (which the Bitbucket Source API needs literal) while encoding spaces,
 * '#', '?', and non-ASCII. Rejects '..' segments — a path-traversal smell, and
 * never legitimate against the Source API. Exported for tests.
 */
export function encodeRepoPath(path) {
  const segments = String(path)
    .split("/")
    .filter((s) => s.length > 0);
  if (segments.some((s) => s === "..")) throw new Error("path must not contain '..' segments");
  return segments.map(enc).join("/");
}

/**
 * Normalize Bitbucket Source directory entries into the shape list_directory
 * returns. Each raw value becomes `{ path, type }` where type is "directory" for
 * a `commit_directory` and "file" for anything else (`commit_file`) — an unknown
 * type falls back to "file" so the agent can still get_file it. A file's byte
 * `size` is carried through when Bitbucket reports it as a number; directories
 * carry no size. Null/undefined input yields []. Exported for tests (pure — no
 * network).
 */
export function mapDirEntries(values) {
  return (values ?? []).map((v) => {
    const type = v?.type === "commit_directory" ? "directory" : "file";
    const entry = { path: v?.path, type };
    if (type === "file" && typeof v?.size === "number") entry.size = v.size;
    return entry;
  });
}

/**
 * Bound a file's text for a single `get_file` read so it never exceeds the agent's
 * tool-output budget (an over-large result gets silently truncated by the client,
 * which the model reads as "file too large" and skips). When `startLine` (1-based)
 * or `lineCount` is given, return just that window; otherwise return the whole file.
 * Either way the result is hard-capped at MAX_FILE_CHARS, cut at a line boundary,
 * and — whenever anything was withheld — a trailing note states the shown range,
 * the total line count, and how to page (start_line + line_count). A small file
 * read in full is returned verbatim with no note. Exported for tests.
 */
export function sliceFile(text, startLine, lineCount) {
  const lines = String(text).split("\n");
  const total = lines.length;
  const ranged = startLine !== undefined || lineCount !== undefined;
  const from = Math.max(1, startLine ?? 1);
  if (from > total) {
    return `[bitbucket-mcp] start_line ${from} is past the end of the file (${total} line${total === 1 ? "" : "s"}).`;
  }
  const count = lineCount ?? (ranged ? DEFAULT_LINE_COUNT : total);
  const start0 = from - 1;
  let body = lines.slice(start0, start0 + count).join("\n");
  let truncated = false;
  if (body.length > MAX_FILE_CHARS) {
    body = body.slice(0, MAX_FILE_CHARS);
    const lastNl = body.lastIndexOf("\n");
    if (lastNl > 0) body = body.slice(0, lastNl); // don't cut mid-line
    truncated = true;
  }
  const to = start0 + body.split("\n").length;
  if (!ranged && !truncated && to >= total) return body; // whole small file — verbatim
  const note =
    `\n\n[bitbucket-mcp] Showing lines ${from}-${to} of ${total}.` +
    (truncated ? " Output was capped to fit the read budget." : "") +
    " Pass start_line and line_count to read another range.";
  return body + note;
}

/**
 * Build the `inline` object for a PR comment from friendly inputs. Bitbucket's
 * model: `from` anchors to the OLD/removed side, `to` to the NEW/added side; for
 * a multi-line range the start line goes in `start_from`/`start_to` and the end
 * line in `from`/`to`. We expose it as line + optional start_line + line_side.
 *   - single line on new side:  { path, to: line }
 *   - single line on old side:  { path, from: line }
 *   - range on new side:        { path, start_to: start_line, to: line }
 *   - range on old side:        { path, start_from: start_line, from: line }
 *   - file-level (no line):     { path }
 * Exported for tests.
 */
export function buildInline({ file_path, line, start_line, line_side = "new" }) {
  if (!file_path) throw new Error("file_path is required for an inline comment");
  if (line_side !== "new" && line_side !== "old") throw new Error("line_side must be 'new' or 'old'");
  const inline = { path: file_path };
  if (line === undefined) {
    if (start_line !== undefined) throw new Error("start_line requires 'line' (the last line of the range)");
    return inline; // file-level inline comment, not anchored to a specific line
  }
  if (!Number.isInteger(line) || line < 1) throw new Error("line must be a positive integer");
  let start;
  if (start_line !== undefined) {
    if (!Number.isInteger(start_line) || start_line < 1) throw new Error("start_line must be a positive integer");
    if (start_line > line) throw new Error("start_line must be <= line (start_line is the first line of the range, line the last)");
    if (start_line !== line) start = start_line; // equal → treat as single line
  }
  if (line_side === "old") {
    inline.from = line;
    if (start !== undefined) inline.start_from = start;
  } else {
    inline.to = line;
    if (start !== undefined) inline.start_to = start;
  }
  return inline;
}

/**
 * Walk a reply's parent chain up to its thread's top-level comment, so a resolve
 * aimed at a reply can name the comment Bitbucket will actually accept.
 * @param {string} commentsPath - `/repositories/{ws}/{repo}/pullrequests/{id}/comments`, already encoded.
 * @param {object} comment - A comment as Bitbucket returns it (`parent` is set on replies).
 * @returns {Promise<number|null>} the top-level comment's id, or null if the chain is longer than MAX_THREAD_HOPS.
 */
const findThreadRootId = async (commentsPath, comment) => {
  let c = comment;
  for (let hop = 0; c.parent?.id !== undefined; hop++) {
    if (hop >= MAX_THREAD_HOPS) return null;
    c = await bbGet(`${commentsPath}/${c.parent.id}`);
  }
  return c.id;
};
/**
 * Read a local image for upload_pull_request_image, refusing anything that
 * isn't a regular, non-empty file of at most MAX_IMAGE_BYTES whose contents are
 * PNG, JPEG, GIF, or WebP. Symlinks are followed (the target is what's checked
 * and read). The contents check means only images can leave the machine.
 * @param {string} filePath - Absolute local path.
 * @returns {Promise<{ buf: Buffer, type: { mime: string, ext: string, aliases: string[] } }>} the bytes and detected type.
 * @throws {Error} with a plain explanation for every refusal.
 */
export async function readImageFile(filePath) {
  if (typeof filePath !== "string" || !isAbsolute(filePath)) throw new Error(`file_path must be an absolute path (got ${JSON.stringify(filePath)}).`);
  let real;
  try {
    real = await realpath(filePath);
  } catch (e) {
    throw new Error(e?.code === "ENOENT" ? `No file at ${filePath}.` : `Cannot open ${filePath}: ${e?.code || e?.message || e}`);
  }
  const st = await stat(real);
  if (!st.isFile()) throw new Error(`${filePath} is not a regular file.`);
  if (st.size === 0) throw new Error(`${filePath} is empty.`);
  if (st.size > MAX_IMAGE_BYTES) throw new Error(`${filePath} is ${st.size} bytes; the limit is ${MAX_IMAGE_BYTES} (10 MiB).`);
  const buf = await readFile(real);
  if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) throw new Error(`${filePath} changed size while being read; try again.`);
  const type = detectImageType(buf);
  if (!type) throw new Error(`${filePath} is not a PNG, JPEG, GIF, or WebP image (checked by its contents, not its extension).`);
  return { buf, type };
}

/**
 * Whether the repository already has a download with this name. A GET to the
 * API origin only: Bitbucket answers 302 (to the file's storage URL) when it
 * exists and 404 when it doesn't. The redirect is NOT followed, so the
 * Authorization header never leaves api.bitbucket.org.
 * @param {string} workspace - Workspace slug.
 * @param {string} repo - Repository slug.
 * @param {string} name - Download filename.
 * @returns {Promise<boolean>} true when it exists.
 * @throws {BitbucketError} for any status other than 2xx, 3xx, or 404.
 */
async function downloadExists(workspace, repo, name) {
  const path = `/repositories/${enc(workspace)}/${enc(repo)}/downloads/${enc(name)}`;
  const res = await doFetch(BASE + path, { method: "GET", headers: { Authorization: AUTH }, redirect: "manual" }, { retry: true });
  if (res.status === 404 || (res.status >= 200 && res.status < 400)) {
    await res.body?.cancel?.().catch(() => {});
    return res.status !== 404;
  }
  const body = await res.text().catch(() => "");
  throw new BitbucketError(res.status, res.statusText, path, body);
}


/** Resolve a branch name to its head commit hash (so paths with slashes in the
 *  branch name don't break the Source API). Returns null if it can't resolve. */
async function resolveBranchHash(workspace, repo, branch) {
  try {
    const b = await bbGet(`/repositories/${enc(workspace)}/${enc(repo)}/refs/branches/${enc(branch)}`);
    return b?.target?.hash || null;
  } catch {
    return null;
  }
}

// Candidate PR-template locations, in priority order. Only the first is honored
// natively by Bitbucket Cloud; the rest are GitHub-style conventions some teams
// keep and that tooling can still read.
const TEMPLATE_PATHS = [
  ".bitbucket/pull_request_template.md", // native to Bitbucket Cloud (source branch)
  ".bitbucket/PULL_REQUEST_TEMPLATE.md",
  ".github/pull_request_template.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "PULL_REQUEST_TEMPLATE.md",
  "pull_request_template.md",
  "docs/pull_request_template.md",
  "docs/PULL_REQUEST_TEMPLATE.md",
];

/** Look for a PR template at `ref` (ideally a commit hash). Returns
 *  { path, content } for the first match, or null. */
async function findPullRequestTemplate(workspace, repo, ref) {
  for (const tpath of TEMPLATE_PATHS) {
    try {
      const text = await bbGet(`/repositories/${enc(workspace)}/${enc(repo)}/src/${enc(ref)}/${encodeRepoPath(tpath)}`, { raw: true });
      if (text != null && String(text).length > 0) return { path: tpath, content: text };
    } catch {
      // 404 / not present → try the next candidate
    }
  }
  return null;
}

// A reviewer given as a UUID: bare, brace-wrapped, or with a stray brace on one
// side (all normalised to {uuid}); anchored at both ends, so "<uuid>x" is NOT a
// UUID. Group 1 is the bare UUID.
const REVIEWER_UUID_PATTERN = new RegExp(`^\\{?(${UUID_SOURCE})\\}?$`);

/**
 * Map a reviewer string to Bitbucket's reviewer object. A UUID (see
 * REVIEWER_UUID_PATTERN) becomes `{ uuid: "{…}" }`; anything else becomes
 * `{ account_id }`. Values that obviously aren't an identifier (an email, or a
 * display name with a space) fail fast with a clear message instead of an opaque
 * create-PR error. Exported for tests.
 * @param {string} s - An account_id or UUID; surrounding whitespace is trimmed.
 * @returns {{ uuid: string } | { account_id: string }} the reviewer reference.
 * @throws {Error} when the value is empty (or only whitespace), or contains whitespace or '@' — each with
 *   a message naming the actual problem.
 */
export function toReviewer(s) {
  const v = String(s).trim();
  const m = v.match(REVIEWER_UUID_PATTERN);
  if (m) return { uuid: `{${m[1]}}` };
  if (v === "") {
    throw new Error(
      `A reviewer can't be empty. Reviewers must be an account_id (e.g. "557058:...") or a UUID. Use list_workspace_members to look up a user's account_id.`
    );
  }
  if (/\s/.test(v) || v.includes("@")) {
    throw new Error(
      `"${s}" doesn't look like a Bitbucket account_id or UUID (it contains whitespace or an '@'). Reviewers must be an account_id (e.g. "557058:...") or a UUID — not a name or email. Use list_workspace_members to look up a user's account_id.`
    );
  }
  return { account_id: v };
}

/**
 * Whether a Bitbucket user is the person a reviewer reference names.
 * @param {{ uuid?: string, account_id?: string }} user - A user as Bitbucket returns it (e.g. an entry of a PR's `reviewers`).
 * @param {{ uuid?: string, account_id?: string }} ref - A `{ uuid }` or `{ account_id }` from toReviewer.
 * @returns {boolean} true when the uuid (case-insensitively) or the account_id matches; false when `ref` carries neither.
 */
const isSameUser = (user, ref) =>
  (ref.uuid !== undefined && user?.uuid?.toLowerCase() === ref.uuid.toLowerCase()) ||
  (ref.account_id !== undefined && user?.account_id === ref.account_id);

/**
 * Build the PUT body for update_pull_request from the PR as it is now plus the
 * requested changes. Guards against Bitbucket's under-documented PUT semantics:
 * the title, the description, and the reviewer list (with any additions/removals
 * applied) are ALWAYS sent — the current values when unchanged — so editing one
 * field can never silently wipe another. `draft` and `destination` are sent only
 * when requested. Exported for tests (pure — no network).
 * @param {object} current - The PR as returned by `GET .../pullrequests/{id}`.
 * @param {object} changes - The requested edits; omit a field to leave it alone.
 * @param {string} [changes.title] - New title.
 * @param {string} [changes.description] - New description (Bitbucket Markdown); "" clears it.
 * @param {string[]} [changes.add_reviewers] - account_ids/UUIDs to add; people already reviewing are skipped.
 * @param {string[]} [changes.remove_reviewers] - account_ids/UUIDs to remove; each must currently be a reviewer.
 * @param {boolean} [changes.draft] - true converts to draft; false marks it ready for review.
 * @param {string} [changes.destination_branch] - Branch to retarget the PR to.
 * @returns {{ body: object, updated: string[] }} the request body, and the PR_FIELD names the caller asked to change.
 * @throws {Error} when nothing was requested, a reviewer id is malformed (see toReviewer), someone in
 *   remove_reviewers isn't a current reviewer, or the same person is both added and removed (by either id form).
 */
export const buildPullRequestUpdate = (
  current,
  { title, description, add_reviewers = [], remove_reviewers = [], draft, destination_branch }
) => {
  const updated = [];
  const body = { [PR_FIELD.TITLE]: title ?? current.title };
  if (title !== undefined) updated.push(PR_FIELD.TITLE);
  const nextDescription = description ?? current.summary?.raw ?? current.description;
  if (typeof nextDescription === "string") body[PR_FIELD.DESCRIPTION] = nextDescription;
  if (description !== undefined) updated.push(PR_FIELD.DESCRIPTION);

  const adds = add_reviewers.map(toReviewer);
  const removes = remove_reviewers.map(toReviewer);
  const currentReviewers = current.reviewers ?? [];
  const notReviewing = removes.find((r) => !currentReviewers.some((u) => isSameUser(u, r)));
  if (notReviewing) {
    const names = currentReviewers.map((u) => `${u.display_name} (${u.account_id ?? u.uuid})`).join(", ") || "none";
    throw new Error(`${notReviewing.account_id ?? notReviewing.uuid} is not a reviewer on this PR, so it can't be removed. Current reviewers: ${names}.`);
  }
  // Resolve removals to the full current users, which carry both uuid and
  // account_id, so someone added by one id form and removed by the other is caught.
  const removedUsers = currentReviewers.filter((u) => removes.some((r) => isSameUser(u, r)));
  const both = adds.find((a) => removedUsers.some((u) => isSameUser(u, a)));
  if (both) throw new Error(`${both.account_id ?? both.uuid} is in both add_reviewers and remove_reviewers.`);
  const kept = currentReviewers
    .filter((u) => !removedUsers.includes(u))
    .map((u) => (u.uuid ? { uuid: u.uuid } : u.account_id ? { account_id: u.account_id } : null))
    .filter(Boolean);
  // Skip anyone already reviewing (matched on the full user) and duplicates
  // within add_reviewers itself.
  const added = adds.filter((a, i) => !currentReviewers.some((u) => isSameUser(u, a)) && adds.findIndex((b) => isSameUser(b, a)) === i);
  body[PR_FIELD.REVIEWERS] = [...kept, ...added];
  if (adds.length || removes.length) updated.push(PR_FIELD.REVIEWERS);

  if (draft !== undefined) {
    body[PR_FIELD.DRAFT] = draft;
    updated.push(PR_FIELD.DRAFT);
  }
  if (destination_branch !== undefined) {
    body[PR_FIELD.DESTINATION] = branchRef(destination_branch);
    updated.push(PR_FIELD.DESTINATION);
  }
  if (!updated.length) {
    throw new Error("Nothing to update: pass at least one of title, description, add_reviewers, remove_reviewers, draft, destination_branch.");
  }
  return { body, updated };
};

/**
 * How to read each PR field the update tripwire watches. Each reader takes a PR
 * as Bitbucket returns it and returns a JSON-comparable value (reviewers as a
 * sorted list of account_ids, so order doesn't count as a change).
 * @type {Record<string, (pr: object) => unknown>}
 */
const WATCHED_PR_FIELDS = {
  [PR_FIELD.TITLE]: (pr) => pr?.title,
  [PR_FIELD.DESCRIPTION]: (pr) => pr?.summary?.raw ?? pr?.description ?? "",
  [PR_FIELD.REVIEWERS]: (pr) => (pr?.reviewers ?? []).map((u) => u.account_id ?? u.uuid).sort(),
  [PR_FIELD.DRAFT]: (pr) => Boolean(pr?.draft),
  [PR_FIELD.DESTINATION]: (pr) => pr?.destination?.branch?.name,
  [CLOSE_SOURCE_BRANCH]: (pr) => Boolean(pr?.close_source_branch),
};

/**
 * List PR fields that differ between `before` and `after` although the caller
 * didn't ask to change them — a tripwire for Bitbucket's under-documented PUT
 * semantics (e.g. a partial update resetting a field it left out). Each entry
 * says how it can be restored: fields update_pull_request can send are restorable
 * with another call; close_source_branch only in the Bitbucket UI. Exported for
 * tests (pure — no network).
 * @param {object} before - The PR as read just before the update.
 * @param {object} after - The PR Bitbucket returned from the update.
 * @param {string[]} updated - The fields the caller asked to change (from buildPullRequestUpdate).
 * @returns {Array<{ field: string, before: unknown, after: unknown, restore: string }>} one entry per
 *   unexpected change; empty when only the requested fields moved.
 */
export const findUnexpectedChanges = (before, after, updated) =>
  Object.entries(WATCHED_PR_FIELDS)
    .filter(([field]) => !updated.includes(field))
    .map(([field, read]) => ({ field, before: read(before), after: read(after) }))
    .filter((c) => JSON.stringify(c.before) !== JSON.stringify(c.after))
    .map((c) => ({
      ...c,
      restore: PR_UPDATE_FIELDS.includes(c.field)
        ? "with update_pull_request, using the 'before' value"
        : "only in the Bitbucket UI — this server can't change it",
    }));

/**
 * Drop items whose `id` was already seen, keeping each one's first occurrence in
 * order. A paginated listing can repeat an item when a page boundary shifts while
 * new items are added. Exported for tests (pure — no network).
 * @param {Array<{ id: unknown }>} items - e.g. raw comments from bbGetAll.
 * @returns {Array<{ id: unknown }>} the items with unique ids, in first-seen order. Items are not copied.
 */
export const uniqueById = (items) => {
  const seen = new Set();
  return items.filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
};

/**
 * Group flat comment summaries (from commentSummary) into threads: each root gets
 * a nested `replies` array, in the order the comments were given. A reply whose
 * parent wasn't in the fetched set (e.g. cut off by `limit`) becomes a root marked
 * `parent_not_fetched: true` rather than being dropped. A comment id that appears
 * more than once (e.g. a page boundary shifting while new comments arrive) is kept
 * once, at its first position. Empty `replies` arrays are omitted to keep the
 * output compact. Exported for tests (pure — no network).
 * @param {Array<{ id: number, parent_id?: number }>} comments - Comment summaries, oldest first.
 * @returns {Array<object>} the thread roots, each a comment summary with optional nested `replies`.
 */
export const buildCommentThreads = (comments) => {
  const nodes = new Map(uniqueById(comments).map((c) => [c.id, { ...c, replies: [] }]));
  const roots = [];
  for (const node of nodes.values()) {
    const parent = node.parent_id !== undefined ? nodes.get(node.parent_id) : undefined;
    if (parent && parent !== node) {
      parent.replies.push(node);
    } else {
      if (node.parent_id !== undefined) node.parent_not_fetched = true;
      roots.push(node);
    }
  }
  /**
   * Drop empty `replies` arrays, depth-first, so leaf comments stay compact.
   * @param {object} node - A thread node; mutated in place.
   * @returns {void}
   */
  const prune = (node) => {
    if (node.replies.length) node.replies.forEach(prune);
    else delete node.replies;
  };
  roots.forEach(prune);
  return roots;
};

// --- compactors: trim Bitbucket's verbose JSON to the useful fields ---
const prSummary = (pr) => ({
  id: pr.id,
  title: pr.title,
  state: pr.state,
  draft: pr.draft,
  author: pr.author?.display_name,
  source: pr.source?.branch?.name,
  destination: pr.destination?.branch?.name,
  created_on: pr.created_on,
  updated_on: pr.updated_on,
  url: pr.links?.html?.href,
});

const repoSummary = (r) => ({
  full_name: r.full_name,
  is_private: r.is_private,
  description: r.description,
  mainbranch: r.mainbranch?.name,
  language: r.language,
  updated_on: r.updated_on,
  url: r.links?.html?.href,
});

const branchSummary = (b) => ({
  name: b.name,
  target_hash: b.target?.hash,
  target_date: b.target?.date,
});

/**
 * Compact a PR comment to the fields an agent reads, replies to, edits, or resolves by.
 * @param {object} c - A comment as Bitbucket returns it.
 * @returns {object} id, author, timestamps, `parent_id` (replies only), `deleted`,
 *   `resolved`/`resolved_by` (resolved threads only), the inline anchor (if any), and the raw text.
 *   Fields Bitbucket omits come back undefined and drop out of the JSON.
 */
const commentSummary = (c) => ({
  id: c.id,
  author: c.user?.display_name,
  created_on: c.created_on,
  updated_on: c.updated_on,
  parent_id: c.parent?.id, // present on replies — shows thread structure
  deleted: c.deleted || undefined,
  resolved: c.resolution ? true : undefined,
  resolved_by: c.resolution?.user?.display_name,
  inline: c.inline ? { path: c.inline.path, from: c.inline.from, to: c.inline.to, start_from: c.inline.start_from, start_to: c.inline.start_to } : undefined,
  content: c.content?.raw,
});

const participantSummary = (p) => ({
  user: p?.user?.display_name,
  role: p?.role,
  approved: p?.approved,
  state: p?.state,
  participated_on: p?.participated_on,
});

/**
 * Compact a PR reviewer to what an agent needs to name them and to pass them to
 * update_pull_request's add/remove_reviewers (either id works there; uuid covers
 * a user Bitbucket returns without an account_id).
 * @param {object} [u] - A user object from a PR's `reviewers`.
 * @returns {{ display_name?: string, account_id?: string, uuid?: string }} fields are undefined when Bitbucket omits them.
 */
const reviewerSummary = (u) => ({ display_name: u?.display_name, account_id: u?.account_id, uuid: u?.uuid });

const userSummary = (u) => ({
  account_id: u?.account_id,
  uuid: u?.uuid,
  nickname: u?.nickname,
  display_name: u?.display_name,
  // Ready to paste into a comment's content to @-mention this person.
  mention: u?.account_id ? `@{${u.account_id}}` : undefined,
});

// --- helpers for the tools added for parity with the Atlassian MCP server ---

/**
 * `/repositories/{workspace}/{repo}` with both segments percent-encoded.
 * @param {string} workspace - Workspace slug or {uuid}.
 * @param {string} repo - Repository slug or {uuid}.
 * @returns {string} the repository's API path, relative to /2.0.
 */
const repoPath = (workspace, repo) => `/repositories/${enc(workspace)}/${enc(repo)}`;

/**
 * Normalise a UUID given with or without braces to the brace-wrapped form Bitbucket uses.
 * @param {string} s - A UUID that matched REVIEWER_UUID_PATTERN.
 * @returns {string} `{uuid}`.
 */
export const braceUuid = (s) => {
  const m = String(s).match(REVIEWER_UUID_PATTERN);
  if (!m) throw new Error(`"${s}" is not a UUID.`);
  return `{${m[1]}}`;
};

/**
 * Normalise a pipeline reference: a build number stays as it is, a UUID gets braces.
 * @param {string} s - A string that matched PIPELINE_REF_PATTERN.
 * @returns {string} a build number or `{uuid}`.
 */
export const pipelineRefPath = (s) => (/^\d+$/.test(s) ? s : braceUuid(s));

/**
 * Escape a value for use inside a double-quoted BBQL string.
 * @param {string} s - Raw text.
 * @returns {string} the text with `\` and `"` escaped.
 */
const bbql = (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"');

/**
 * Build the BBQL filter for a pull-request search; every supplied filter must match.
 * @param {{ author_uuid?: string, reviewer_uuid?: string, title_contains?: string, source_branch?: string,
 *   destination_branch?: string, draft?: boolean }} filters - The optional filters.
 * @returns {string} the clauses joined with AND, or "" when none were given. Exported for tests (pure).
 */
export const buildPullRequestQuery = ({ author_uuid, reviewer_uuid, title_contains, source_branch, destination_branch, draft } = {}) =>
  [
    author_uuid && `author.uuid="${braceUuid(author_uuid)}"`,
    reviewer_uuid && `reviewers.uuid="${braceUuid(reviewer_uuid)}"`,
    title_contains && `title ~ "${bbql(title_contains)}"`,
    source_branch && `source.branch.name="${bbql(source_branch)}"`,
    destination_branch && `destination.branch.name="${bbql(destination_branch)}"`,
    draft !== undefined && `draft=${draft ? "true" : "false"}`,
  ]
    .filter(Boolean)
    .join(" AND ");

/**
 * Drop the noisy parts of a Bitbucket object (`links` and `avatar`, at any depth)
 * so a pass-through result stays readable.
 * @param {unknown} v - A Bitbucket JSON value.
 * @returns {unknown} a copy without `links` or `avatar` keys.
 */
export const compact = (v) => {
  if (Array.isArray(v)) return v.map(compact);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v)
        .filter(([k]) => k !== "links" && k !== "avatar")
        .map(([k, x]) => [k, compact(x)])
    );
  }
  return v;
};

/**
 * Keep the END of a long log (where a failure usually is), cut at a line boundary.
 * @param {string} text - The full log.
 * @param {number} maxChars - Most characters to return.
 * @returns {{ text: string, truncated: boolean, total_chars: number }} the tail, whether anything was dropped, and the full length.
 */
export const tailText = (text, maxChars = MAX_LOG_CHARS) => {
  const s = String(text);
  if (s.length <= maxChars) return { text: s, truncated: false, total_chars: s.length };
  let cut = s.slice(s.length - maxChars);
  const nl = cut.indexOf("\n");
  if (nl >= 0 && nl < cut.length - 1) cut = cut.slice(nl + 1); // start on a whole line
  return { text: cut, truncated: true, total_chars: s.length };
};

/**
 * The authenticated user (GET /user), for tools that filter by "me". Needs the
 * token's account read scope.
 * @returns {Promise<{ uuid: string, account_id?: string, display_name?: string }>} the user.
 * @throws {Error} when Bitbucket returns no uuid.
 */
async function getCurrentUser() {
  const me = await bbGet("/user");
  if (!me?.uuid) throw new Error("Bitbucket did not return the current user's uuid (GET /user).");
  return me;
}

/**
 * Turn a branch, tag, or commit reference into a full commit hash for create_branch.
 * A 40/64-digit hash is used as given; otherwise a branch and then a tag of that
 * name is looked up; a shorter hex string that is neither is passed on as a hash.
 * @param {string} workspace - Workspace slug.
 * @param {string} repo - Repository slug.
 * @param {string} target - Branch, tag, or commit hash.
 * @returns {Promise<string>} the commit hash.
 * @throws {Error} when the target is none of those; {BitbucketError} for a non-404 failure.
 */
async function resolveCommitish(workspace, repo, target) {
  if (/^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/.test(target)) return target.toLowerCase();
  for (const kind of ["branches", "tags"]) {
    try {
      const ref = await bbGet(`${repoPath(workspace, repo)}/refs/${kind}/${enc(target)}`);
      if (ref?.target?.hash) return ref.target.hash;
    } catch (e) {
      if (e?.status !== 404) throw e;
    }
  }
  if (COMMIT_HASH_PATTERN.test(target)) return target;
  throw new Error(`"${target}" is not a branch, tag, or commit hash in ${workspace}/${repo}.`);
}

/**
 * Run `fn` over `items` a few at a time, keeping the results in order.
 * @template T, R
 * @param {T[]} items - The inputs.
 * @param {number} size - How many to run at once.
 * @param {(item: T) => Promise<R>} fn - The async worker.
 * @returns {Promise<R[]>} the results, in input order.
 */
const mapInBatches = async (items, size, fn) => {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
};

/**
 * Search pull requests across a workspace. Bitbucket has no single endpoint for
 * "all PRs in a workspace", so this lists the most recently updated repositories
 * (at most MAX_SCAN_REPOS), asks each for its PRs with the same BBQL filter, and
 * merges the answers newest-first. A repo the token can't read PRs from is skipped
 * and counted.
 * @param {string} workspace - Workspace slug.
 * @param {{ q?: string, states: string[], limit: number }} options - BBQL filter, states to include, and max results.
 * @returns {Promise<{ pull_requests: object[], has_more: boolean, repos_scanned: number, repos_skipped: number }>} the merged result.
 */
async function scanWorkspacePullRequests(workspace, { q, states, limit }) {
  const { values: repos, has_more: moreRepos } = await bbGetAll(`/repositories/${enc(workspace)}`, {
    params: { sort: "-updated_on" },
    limit: MAX_SCAN_REPOS,
  });
  let more = moreRepos;
  let skipped = 0;
  const found = [];
  const perRepo = await mapInBatches(repos, SCAN_CONCURRENCY, async (r) => {
    const name = r.slug ?? r.full_name?.split("/")[1];
    if (!name) return null;
    try {
      return await bbGetAll(`${repoPath(workspace, name)}/pullrequests`, { params: { state: states, ...(q ? { q } : {}), sort: "-updated_on" }, limit });
    } catch (e) {
      if (e?.status === 403 || e?.status === 404) return null;
      throw e;
    }
  });
  for (const res of perRepo) {
    if (!res) {
      skipped++;
      continue;
    }
    if (res.has_more) more = true;
    found.push(...res.values);
  }
  found.sort((a, b) => String(b.updated_on).localeCompare(String(a.updated_on)));
  if (found.length > limit) more = true;
  return {
    pull_requests: found.slice(0, limit).map((p) => ({ repository: p.destination?.repository?.full_name, ...prSummary(p) })),
    has_more: more,
    repos_scanned: repos.length - skipped,
    repos_skipped: skipped,
  };
}

/**
 * Compact a pull-request task.
 * @param {object} t - A task as Bitbucket returns it.
 * @returns {object} id, state, text, anchor comment id, creator, timestamps, and who resolved it (resolved tasks only).
 */
const taskSummary = (t) => ({
  id: t.id,
  state: t.state,
  content: t.content?.raw,
  comment_id: t.comment?.id,
  pending: t.pending || undefined,
  creator: t.creator?.display_name,
  created_on: t.created_on,
  updated_on: t.updated_on,
  resolved_on: t.resolved_on,
  resolved_by: t.resolved_by?.display_name,
});

/**
 * Compact a commit.
 * @param {object} c - A commit as Bitbucket returns it.
 * @param {boolean} [full] - Keep the whole message instead of its first line.
 * @returns {object} hash, message, author, date, parent hashes, and web URL.
 */
const commitSummary = (c, full = false) => ({
  hash: c.hash,
  message: full ? c.message : String(c.message ?? "").split("\n")[0],
  author: c.author?.user?.display_name ?? c.author?.raw,
  date: c.date,
  parents: (c.parents || []).map((p) => p.hash),
  url: c.links?.html?.href,
});

/**
 * Compact a pipeline run.
 * @param {object} p - A pipeline as Bitbucket returns it.
 * @returns {object} uuid, build number, state/result, target ref and commit, trigger, creator, timestamps, and build time.
 */
const pipelineSummary = (p) => ({
  uuid: p.uuid,
  build_number: p.build_number,
  state: p.state?.name,
  result: p.state?.result?.name,
  stage: p.state?.stage?.name,
  ref_type: p.target?.ref_type,
  ref_name: p.target?.ref_name,
  commit: p.target?.commit?.hash,
  selector: p.target?.selector ? { type: p.target.selector.type, pattern: p.target.selector.pattern } : undefined,
  trigger: p.trigger?.name,
  creator: p.creator?.display_name,
  created_on: p.created_on,
  completed_on: p.completed_on,
  build_seconds_used: p.build_seconds_used,
});

/**
 * Compact a pipeline step.
 * @param {object} s - A step as Bitbucket returns it.
 * @returns {object} uuid, name, state/result, timestamps, duration, and image name.
 */
const stepSummary = (s) => ({
  uuid: s.uuid,
  name: s.name,
  state: s.state?.name,
  result: s.state?.result?.name,
  started_on: s.started_on,
  completed_on: s.completed_on,
  duration_in_seconds: s.duration_in_seconds,
  image: s.image?.name,
});

/**
 * Compact a repository to the fields get_repository returns.
 * @param {object} r - A repository as Bitbucket returns it.
 * @returns {object} repoSummary plus identifiers, project, size, settings, parent, and clone URLs.
 */
const repoDetail = (r) => ({
  ...repoSummary(r),
  slug: r.slug,
  uuid: r.uuid,
  name: r.name,
  workspace: r.workspace?.slug,
  project: r.project ? { key: r.project.key, name: r.project.name } : undefined,
  scm: r.scm,
  size: r.size,
  created_on: r.created_on,
  has_issues: r.has_issues,
  has_wiki: r.has_wiki,
  fork_policy: r.fork_policy,
  parent: r.parent?.full_name,
  clone_urls: (r.links?.clone || []).map((c) => ({ name: c.name, href: c.href })),
});

// MCP tool annotations: hints a client may use to decide how to present or
// confirm a call. Every read tool shares this; each write tool states its own.
const READ_ONLY_TOOL = Object.freeze({ readOnlyHint: true, openWorldHint: true });

const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const okText = (text) => ({ content: [{ type: "text", text }] });
const fail = (msg) => ({ content: [{ type: "text", text: msg }], isError: true });
const wrap = (fn) => async (args) => {
  try {
    return await fn(args);
  } catch (e) {
    return fail(`[bitbucket-mcp] ${e?.message || String(e)}`);
  }
};

// Workspace and repo identifiers, limited to what Bitbucket actually issues:
// slugs of letters, digits, '.', '_', '-' (never just "." or "..", which the URL
// parser would collapse — e.g. workspace ".." turns a comment PUT into a snippet
// endpoint), or a brace-wrapped UUID. So no slash, backslash, '%', or other
// character that could change which endpoint a path reaches. This enforces the
// write allowlist's invariant at the input boundary; the allowlist's PATH_SEGMENT
// then enforces the same character set again rather than trusting it (enc() is
// not a guard — it only encodes). Do NOT apply this to ref/branch/path, which may
// contain slashes and rely on enc() to encode them.
const SLUG_PATTERN = new RegExp(`^(?:\\{${UUID_SOURCE}\\}|(?!\\.\\.?$)[A-Za-z0-9._-]+)$`);
export const slug = z.string().regex(SLUG_PATTERN, "must be a Bitbucket slug (letters, digits, '.', '_', '-'; not '.' or '..') or a {uuid}");

// Input shapes for the tools added for parity with the Atlassian MCP server.
// These ids go into paths, so each is limited to what Bitbucket issues (a hash is
// hex, a UUID is hex groups, a build number is digits); a free-form name is
// encoded by enc() and may not be "." or "..", which the URL parser would collapse.
const PIPELINE_REF_PATTERN = new RegExp(`^(?:\\d+|\\{?${UUID_SOURCE}\\}?)$`);
export const commitHash = z.string().regex(COMMIT_HASH_PATTERN, "must be a commit hash (4-64 hex digits)");
export const uuidArg = z.string().regex(REVIEWER_UUID_PATTERN, "must be a UUID, with or without braces");
export const pipelineRef = z.string().regex(PIPELINE_REF_PATTERN, "must be a pipeline UUID (with or without braces) or a build number");
const nameArg = z.string().min(1).max(255).refine((s) => s !== "." && s !== "..", "must not be '.' or '..'");
const limitArg = z.number().int().optional().describe(`Max results (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}); the server auto-paginates to reach it`);

export const server = new McpServer({ name: "Bitbucket", version: "2.4.0" });

// ============================ READ TOOLS ============================

server.registerTool(
  "list_pull_requests",
  {
    title: "List pull requests",
    description: "List pull requests for a Bitbucket repository. Defaults to OPEN PRs.",
    inputSchema: {
      workspace: slug.describe("Workspace slug, e.g. 'acme'"),
      repo: slug.describe("Repository slug, e.g. 'frontend-app'"),
      state: z.enum(["OPEN", "MERGED", "DECLINED", "SUPERSEDED"]).optional().describe("PR state filter (default OPEN)"),
      q: z.string().optional().describe('Optional BBQL filter, e.g. \'author.uuid="{…}" AND title ~ "login"\' or \'source.branch.name="feature/x"\'. Combined with the state filter.'),
      limit: z.number().int().optional().describe(`Max results (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}); the server auto-paginates to reach it`),
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, state, q, limit }) => {
    const { values, has_more } = await bbGetAll(`/repositories/${enc(workspace)}/${enc(repo)}/pullrequests`, {
      params: { state: state || "OPEN", ...(q ? { q } : {}) },
      limit: clampLimit(limit),
    });
    return ok({ count: values.length, has_more, pull_requests: values.map(prSummary) });
  })
);

server.registerTool(
  "get_pull_request",
  {
    title: "Get pull request",
    description:
      "Fetch details for a single pull request, including description, reviewers (each with account_id and uuid — either can be passed to update_pull_request's remove_reviewers), and per-reviewer approval state.",
    inputSchema: {
      workspace: slug,
      repo: slug,
      pull_request_id: z.number().int().describe("Numeric PR id"),
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, pull_request_id }) => {
    const pr = await bbGet(`/repositories/${enc(workspace)}/${enc(repo)}/pullrequests/${pull_request_id}`);
    return ok({
      ...prSummary(pr),
      description: pr.summary?.raw ?? pr.description,
      reviewers: (pr.reviewers || []).map(reviewerSummary),
      participants: (pr.participants || []).map((p) => ({ name: p.user?.display_name, role: p.role, approved: p.approved, state: p.state })),
    });
  })
);

server.registerTool(
  "get_pull_request_comments",
  {
    title: "Get pull request comments",
    description:
      "List comments on a pull request (general and inline). Each comment includes its 'id' (use it as 'parent_id' on create_pull_request_comment to reply, or as 'comment_id' to edit or resolve) and, for replies, 'parent_id'. " +
      "Set 'threaded' true to get them grouped into threads instead: each top-level comment with its replies nested under 'replies' — the top-level comment's id is the one resolve_pull_request_comment takes. " +
      "'resolved' marks a resolved thread. " +
      `Comments come oldest first, so on a PR with more than ${MAX_LIMIT} the latest are cut off: set 'newest_first' true to get those instead.`,
    inputSchema: {
      workspace: slug,
      repo: slug,
      pull_request_id: z.number().int(),
      limit: z.number().int().optional().describe(`Max comments to fetch (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}); the server auto-paginates to reach it`),
      newest_first: z.boolean().optional().describe("Fetch and list the newest comments first, so 'limit' cuts off the oldest. With 'threaded', the threads are listed newest first and the replies in each stay in reading order. Default false: oldest first."),
      threaded: z.boolean().optional().describe("Group comments into threads (replies nested under their top-level comment). Default false: a flat list."),
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, pull_request_id, limit, threaded, newest_first }) => {
    const { values, has_more } = await bbGetAll(`/repositories/${enc(workspace)}/${enc(repo)}/pullrequests/${pull_request_id}/comments`, {
      params: newest_first ? { sort: "-created_on" } : {},
      limit: clampLimit(limit),
    });
    // Dedupe once, before counting, so `count` and both views agree.
    const comments = uniqueById(values).map(commentSummary);
    if (!threaded) return ok({ count: comments.length, has_more, comments });
    // buildCommentThreads wants oldest first, so replies read top to bottom either way.
    const threads = newest_first ? buildCommentThreads([...comments].reverse()).reverse() : buildCommentThreads(comments);
    return ok({
      count: comments.length,
      thread_count: threads.length,
      has_more,
      ...(has_more ? { note: `Only the ${newest_first ? "newest" : "first"} ${comments.length} comments were fetched, so some threads may be missing replies. Raise 'limit' (max ${MAX_LIMIT}) to see more.` } : {}),
      threads,
    });
  })
);

server.registerTool(
  "get_pull_request_diff",
  {
    title: "Get pull request diff",
    description:
      "Comprehensive diff for reviewing a pull request. Returns a per-file summary (status + lines added/removed, from diffstat) and, by default, the raw unified diff text. Scope to specific files with 'path', tune surrounding lines with 'context', and use 'ignore_whitespace' to hide whitespace-only changes. Large diffs are truncated (with a note) — narrow with 'path' or set 'include_diff' false for just the summary.",
    inputSchema: {
      workspace: slug,
      repo: slug,
      pull_request_id: z.number().int(),
      path: z.union([z.string(), z.array(z.string())]).optional().describe("Limit the diff to one file/path or a list of them"),
      context: z.number().int().optional().describe("Lines of context around each change (Bitbucket default is 3)"),
      ignore_whitespace: z.boolean().optional().describe("Ignore whitespace-only changes"),
      include_diff: z.boolean().optional().describe("Include the raw unified diff text (default true). Set false for only the per-file summary."),
      max_diff_chars: z.number().int().optional().describe(`Truncate the raw diff beyond this many characters (default ${DEFAULT_MAX_DIFF_CHARS})`),
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, pull_request_id, path, context, ignore_whitespace, include_diff, max_diff_chars }) => {
    const ws = enc(workspace);
    const rp = enc(repo);
    const out = { pull_request_id };

    // Light PR context (best-effort — never fail the diff over this).
    try {
      const pr = await bbGet(`/repositories/${ws}/${rp}/pullrequests/${pull_request_id}`);
      out.title = pr.title;
      out.state = pr.state;
      out.source = pr.source?.branch?.name;
      out.destination = pr.destination?.branch?.name;
    } catch {
      /* ignore */
    }

    // Per-file summary from diffstat (paginated; follow `next`, bounded).
    const files = [];
    let totalAdded = 0;
    let totalRemoved = 0;
    let dsUrl = `/repositories/${ws}/${rp}/pullrequests/${pull_request_id}/diffstat`;
    let dsParams = { pagelen: DIFFSTAT_PAGELEN, path, ignore_whitespace: ignore_whitespace ? true : undefined };
    let truncatedFiles = false;
    for (let page = 0; dsUrl; page++) {
      if (page >= MAX_DIFFSTAT_PAGES) {
        truncatedFiles = true;
        break;
      }
      const data = await bbGet(dsUrl, dsParams ? { params: dsParams } : undefined);
      for (const d of data.values || []) {
        const added = d.lines_added ?? 0;
        const removed = d.lines_removed ?? 0;
        totalAdded += added;
        totalRemoved += removed;
        files.push({
          path: d.new?.path || d.old?.path,
          status: d.status,
          lines_added: added,
          lines_removed: removed,
          ...(d.status === "renamed" && d.old?.path ? { old_path: d.old.path } : {}),
        });
      }
      dsUrl = data.next || null;
      dsParams = undefined; // `next` already carries the query string
    }
    out.summary = { files_changed: files.length, lines_added: totalAdded, lines_removed: totalRemoved };
    if (truncatedFiles) {
      out.summary.truncated = true;
      out.summary.note = `Counts are a LOWER BOUND: stopped after ${MAX_DIFFSTAT_PAGES} diffstat pages and more files exist. Narrow with 'path'.`;
    }
    out.files = files;

    // Raw unified diff (best-effort: a 555 means Bitbucket couldn't generate it).
    if (include_diff !== false) {
      try {
        let text = await bbGet(`/repositories/${ws}/${rp}/pullrequests/${pull_request_id}/diff`, {
          params: { path, context, ignore_whitespace: ignore_whitespace ? true : undefined },
          raw: true,
        });
        const cap = max_diff_chars && max_diff_chars > 0 ? max_diff_chars : DEFAULT_MAX_DIFF_CHARS;
        if (text.length > cap) {
          // Trim back to the last newline so the returned diff ends on a complete
          // line (no split surrogate pair, no misleading half-hunk).
          let cut = text.slice(0, cap);
          const nl = cut.lastIndexOf("\n");
          if (nl > 0) cut = cut.slice(0, nl);
          out.diff_truncated = `Diff was ${text.length} chars; truncated to ${cut.length} (trimmed to a line boundary). Narrow with 'path' or raise 'max_diff_chars'.`;
          text = cut;
        }
        out.diff = text;
      } catch (e) {
        out.diff_omitted = `Could not fetch the raw diff (${e?.message || e}). The per-file summary above is still accurate; try scoping with 'path'.`;
      }
    }

    return ok(out);
  })
);

server.registerTool(
  "get_pull_request_template",
  {
    title: "Get pull request template",
    description:
      "Find and return a repository's pull request template, if one exists. Checks the Bitbucket-native location (.bitbucket/pull_request_template.md) first, then common GitHub-style fallbacks. Looks on the given branch (resolved to its head commit) or the repo's main branch. Use this before create_pull_request to draft a description that follows the team's template.",
    inputSchema: {
      workspace: slug,
      repo: slug,
      branch: z.string().optional().describe("Branch to read the template from (defaults to the repo's main branch). Use the PR's source branch to match what Bitbucket would apply."),
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, branch }) => {
    let ref = branch;
    if (!ref) {
      const info = await bbGet(`/repositories/${enc(workspace)}/${enc(repo)}`);
      ref = info.mainbranch?.name;
      if (!ref) return fail("Could not determine the repository's main branch; pass 'branch' explicitly.");
    }
    // Prefer the head commit hash: the Source API can't read a {ref} that
    // contains a slash, so a slashed branch name only works once resolved.
    const hash = await resolveBranchHash(workspace, repo, ref);
    if (!hash && ref.includes("/")) {
      return ok({
        found: false,
        branch: ref,
        note: "Could not resolve the branch's head commit, and a branch name containing '/' can't be read directly via the Source API. Pass a commit hash, or a slashless branch, as 'branch'.",
      });
    }
    const tpl = await findPullRequestTemplate(workspace, repo, hash || ref);
    if (!tpl) {
      return ok({ found: false, checked_paths: TEMPLATE_PATHS, branch: ref, note: "No PR template found at any known location on this branch." });
    }
    return ok({ found: true, path: tpl.path, branch: ref, native: tpl.path === TEMPLATE_PATHS[0], content: tpl.content });
  })
);

server.registerTool(
  "list_repositories",
  {
    title: "List repositories",
    description: "List repositories in a workspace, optionally filtered by a name substring.",
    inputSchema: {
      workspace: slug,
      query: z.string().optional().describe("Case-insensitive substring to match in the repo name"),
      limit: z.number().int().optional().describe(`Max results (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}); the server auto-paginates to reach it`),
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, query, limit }) => {
    const params = { sort: "-updated_on" };
    if (query) params.q = `name ~ "${query.replace(/"/g, '\\"')}"`;
    const { values, has_more } = await bbGetAll(`/repositories/${enc(workspace)}`, { params, limit: clampLimit(limit) });
    return ok({ count: values.length, has_more, repositories: values.map(repoSummary) });
  })
);

server.registerTool(
  "list_branches",
  {
    title: "List branches",
    description: "List branches in a repository, optionally filtered by name substring.",
    inputSchema: {
      workspace: slug,
      repo: slug,
      query: z.string().optional().describe("Case-insensitive substring to match in the branch name"),
      limit: z.number().int().optional().describe(`Max results (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}); the server auto-paginates to reach it`),
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, query, limit }) => {
    const params = {};
    if (query) params.q = `name ~ "${query.replace(/"/g, '\\"')}"`;
    const { values, has_more } = await bbGetAll(`/repositories/${enc(workspace)}/${enc(repo)}/refs/branches`, { params, limit: clampLimit(limit) });
    return ok({ count: values.length, has_more, branches: values.map(branchSummary) });
  })
);

server.registerTool(
  "list_workspace_members",
  {
    title: "List workspace members",
    description:
      "List members of a Bitbucket workspace so you can @-mention them in comments or add them as reviewers. Returns each member's account_id, uuid, nickname, display_name, and a ready-to-use 'mention' string ('@{account_id}'). Filter by name with 'query'. To tag someone, copy their 'mention' value into a comment's 'content'. To add a reviewer, pass their 'account_id' in create_pull_request's 'reviewers' or update_pull_request's 'add_reviewers'. (Requires the token's workspace read scope.)",
    inputSchema: {
      workspace: slug,
      query: z.string().optional().describe("Case-insensitive substring matched against display_name or nickname"),
      limit: z.number().int().optional().describe(`Max results (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT})`),
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, query, limit }) => {
    const want = clampLimit(limit);
    // The members endpoint has no server-side name filter, so when filtering we
    // scan a wider set of pages and narrow client-side.
    const { values, has_more } = await bbGetAll(`/workspaces/${enc(workspace)}/members`, {
      limit: query ? MAX_LIMIT : want,
      maxPages: query ? LIST_MAX_PAGES : Math.max(1, Math.ceil(want / MAX_PAGELEN)),
    });
    let members = values.map((m) => userSummary(m.user || m)).filter((u) => u.account_id || u.display_name);
    let more = has_more;
    if (query) {
      const q = query.toLowerCase();
      members = members.filter((u) => (u.display_name || "").toLowerCase().includes(q) || (u.nickname || "").toLowerCase().includes(q));
      more = members.length > want;
    }
    const limited = members.slice(0, want);
    return ok({ count: limited.length, has_more: more, members: limited });
  })
);

server.registerTool(
  "get_file",
  {
    title: "Get file contents",
    description:
      "Read the contents of a file from a repository. If 'ref' is omitted, the repo's main branch is used. " +
      `Large files are capped at ~${MAX_FILE_CHARS.toLocaleString()} chars; to read past the cap (or to focus on one area), ` +
      "pass 'start_line' (1-based) and 'line_count' — the PR diff already tells you which lines changed. The result " +
      "notes the shown range and total line count when anything is withheld.",
    inputSchema: {
      workspace: slug,
      repo: slug,
      path: z.string().describe("File path within the repo, e.g. 'src/index.ts'"),
      ref: z.string().optional().describe("Branch name, tag, or commit hash (defaults to the main branch)"),
      start_line: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("1-based first line to return (for large files). Omit to start at the top."),
      line_count: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(`How many lines to return from start_line (default ${DEFAULT_LINE_COUNT} when start_line is set).`),
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, path, ref, start_line, line_count }) => {
    let commit = ref;
    if (!commit) {
      const repoInfo = await bbGet(`/repositories/${enc(workspace)}/${enc(repo)}`);
      commit = repoInfo.mainbranch?.name;
      if (!commit) return fail("Could not determine the repository's main branch; pass 'ref' explicitly.");
    }
    const cleanPath = encodeRepoPath(path);
    const text = await bbGet(`/repositories/${enc(workspace)}/${enc(repo)}/src/${enc(commit)}/${cleanPath}`, { raw: true });
    return okText(sliceFile(text, start_line, line_count));
  })
);

server.registerTool(
  "list_directory",
  {
    title: "List directory contents",
    description:
      "List the files and subdirectories at a path in a repository, so you can discover REAL file paths instead of guessing them. " +
      "When a get_file read comes back not-found, do NOT keep trying speculative paths — call this on the parent directory (or the repo root, then narrow) to see what actually exists, then get_file the right entry. " +
      "It works for any language or layout, and for targets that are not imports at all (a CSS custom property's stylesheet, a config file, a generated artifact). " +
      "'path' defaults to the repo root; omit it to list the top level. Set 'max_depth' > 1 to recurse a few levels when you need to locate something under a subtree. " +
      "If 'ref' is omitted the repo's main branch is used. Returns each entry's 'path' and 'type' ('file' | 'directory') — names only; use get_file to read a file's contents.",
    inputSchema: {
      workspace: slug,
      repo: slug,
      path: z.string().optional().describe("Directory path within the repo, e.g. 'src/components'. Omit for the repo root."),
      ref: z.string().optional().describe("Branch name, tag, or commit hash (defaults to the main branch)"),
      max_depth: z
        .number()
        .int()
        .min(1)
        .max(MAX_DIR_DEPTH)
        .optional()
        .describe(`Recurse this many levels (1-${MAX_DIR_DEPTH}, default 1 = just this directory).`),
      limit: z
        .number()
        .int()
        .optional()
        .describe(`Max entries (1-${MAX_LIMIT}, default ${DEFAULT_LIMIT}); the server auto-paginates to reach it`),
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, path, ref, max_depth, limit }) => {
    let commit = ref;
    if (!commit) {
      const repoInfo = await bbGet(`/repositories/${enc(workspace)}/${enc(repo)}`);
      commit = repoInfo.mainbranch?.name;
      if (!commit) return fail("Could not determine the repository's main branch; pass 'ref' explicitly.");
    }
    // The Source API lists a directory when the path ends in "/" (the repo root is
    // just the commit + "/"). A trailing slash is the documented, redirect-free way
    // to get a listing; a file path with it 404s (caught by wrap) — use get_file.
    const cleanPath = encodeRepoPath(path ?? "");
    const dirUrl = `/repositories/${enc(workspace)}/${enc(repo)}/src/${enc(commit)}/${cleanPath ? `${cleanPath}/` : ""}`;
    const params = {};
    if (max_depth && max_depth > 1) params.max_depth = Math.min(max_depth, MAX_DIR_DEPTH);
    const { values, has_more } = await bbGetAll(dirUrl, { params, limit: clampLimit(limit) });
    const entries = mapDirEntries(values);
    return ok({ path: path ?? "", ref: commit, count: entries.length, has_more, entries });
  })
);

// ====================== MORE READ TOOLS (Atlassian MCP parity) ======================

server.registerTool(
  "get_repository",
  {
    title: "Get repository",
    description: "Details for one repository: identifiers, main branch, project, size, settings, parent (for a fork), and clone URLs. list_repositories gives only a short summary per repo.",
    inputSchema: { workspace: slug, repo: slug },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo }) => ok(repoDetail(await bbGet(repoPath(workspace, repo)))))
);

server.registerTool(
  "get_workspace",
  {
    title: "Get workspace",
    description: "Details for one workspace: slug, uuid, name, visibility, creation date, and URL. (Requires the token's workspace read scope.)",
    inputSchema: { workspace: slug },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace }) => {
    const w = await bbGet(`/workspaces/${enc(workspace)}`);
    return ok({ slug: w.slug, uuid: w.uuid, name: w.name, is_private: w.is_private, created_on: w.created_on, url: w.links?.html?.href });
  })
);

server.registerTool(
  "list_workspaces",
  {
    title: "List my workspaces",
    description: "List the Bitbucket workspaces you belong to, with whether you administer each. Use a workspace's 'slug' as the 'workspace' argument of the other tools. (Needs the token's account read scope.)",
    inputSchema: {
      administrator: z.boolean().optional().describe("true: only workspaces you administer"),
      sort: z.string().optional().describe("Sort field, e.g. 'workspace.name'"),
      limit: limitArg,
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ administrator, sort, limit }) => {
    const params = { ...(administrator ? { q: "administrator=true" } : {}), ...(sort ? { sort } : {}) };
    const { values, has_more } = await bbGetAll("/user/workspaces", { params, limit: clampLimit(limit) });
    return ok({
      count: values.length,
      has_more,
      workspaces: values.map((a) => ({ slug: a.workspace?.slug, name: a.workspace?.name, uuid: a.workspace?.uuid, administrator: a.administrator })),
    });
  })
);

server.registerTool(
  "get_branch",
  {
    title: "Get branch",
    description: "Details for one branch: its head commit hash, date, and message. Use list_branches to find branches by name.",
    inputSchema: { workspace: slug, repo: slug, branch: nameArg.describe("Branch name, e.g. 'main' or 'feature/x'") },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, branch }) => {
    const b = await bbGet(`${repoPath(workspace, repo)}/refs/branches/${enc(branch)}`);
    return ok({
      ...branchSummary(b),
      head_message: String(b.target?.message ?? "").split("\n")[0],
      head_author: b.target?.author?.user?.display_name ?? b.target?.author?.raw,
      default_merge_strategy: b.default_merge_strategy,
      merge_strategies: b.merge_strategies,
    });
  })
);

server.registerTool(
  "list_commits",
  {
    title: "List commits",
    description:
      "List commits, newest first. 'include' picks the branch, tag, or commit whose history to show (default: the repo's main branch); 'exclude' hides a ref's history, so include='feature', exclude='main' lists only what the feature branch adds. Each commit carries its hash (use it with get_commit, list_commit_pull_requests, create_branch, …).",
    inputSchema: {
      workspace: slug,
      repo: slug,
      include: nameArg.optional().describe("Branch, tag, or commit hash whose history to include (default: the main branch)"),
      exclude: nameArg.optional().describe("Branch, tag, or commit hash whose history to exclude"),
      limit: limitArg,
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, include, exclude, limit }) => {
    const { values, has_more } = await bbGetAll(`${repoPath(workspace, repo)}/commits`, { params: { include, exclude }, limit: clampLimit(limit) });
    return ok({ count: values.length, has_more, commits: values.map((c) => commitSummary(c)) });
  })
);

server.registerTool(
  "get_commit",
  {
    title: "Get commit",
    description: "Details for one commit by hash (full or short): full message, author, date, parent hashes, and URL.",
    inputSchema: { workspace: slug, repo: slug, commit: commitHash },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, commit }) => ok(commitSummary(await bbGet(`${repoPath(workspace, repo)}/commit/${enc(commit)}`), true)))
);

server.registerTool(
  "list_commit_pull_requests",
  {
    title: "List pull requests containing a commit",
    description: "List the pull requests that contain a commit. (Bitbucket needs its 'Pull Request Commit Links' app installed on the repo; it installs itself the first time someone opens 'Go to pull request' on a commit in the web UI.)",
    inputSchema: { workspace: slug, repo: slug, commit: commitHash, limit: limitArg },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, commit, limit }) => {
    const { values, has_more } = await bbGetAll(`${repoPath(workspace, repo)}/commit/${enc(commit)}/pullrequests`, { limit: clampLimit(limit) });
    return ok({ count: values.length, has_more, pull_requests: values.map((p) => ({ repository: p.destination?.repository?.full_name, ...prSummary(p) })) });
  })
);

server.registerTool(
  "list_commit_reports",
  {
    title: "List commit reports",
    description: "List the code-insights reports (static analysis, coverage, security scans, …) that CI tools attached to a commit. Each report's 'external_id' or 'uuid' is the 'report_id' for get_commit_report and list_commit_report_annotations.",
    inputSchema: { workspace: slug, repo: slug, commit: commitHash, limit: limitArg },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, commit, limit }) => {
    const { values, has_more } = await bbGetAll(`${repoPath(workspace, repo)}/commit/${enc(commit)}/reports`, { limit: clampLimit(limit) });
    return ok({ count: values.length, has_more, reports: compact(values) });
  })
);

server.registerTool(
  "get_commit_report",
  {
    title: "Get a commit report",
    description: "Get one code-insights report attached to a commit: title, result, details, and data points.",
    inputSchema: { workspace: slug, repo: slug, commit: commitHash, report_id: nameArg.describe("The report's external_id or uuid (from list_commit_reports)") },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, commit, report_id }) => ok(compact(await bbGet(`${repoPath(workspace, repo)}/commit/${enc(commit)}/reports/${enc(report_id)}`))))
);

server.registerTool(
  "list_commit_report_annotations",
  {
    title: "List a commit report's annotations",
    description: "List the annotations (per-file, per-line findings) of a code-insights report on a commit.",
    inputSchema: { workspace: slug, repo: slug, commit: commitHash, report_id: nameArg.describe("The report's external_id or uuid (from list_commit_reports)"), limit: limitArg },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, commit, report_id, limit }) => {
    const { values, has_more } = await bbGetAll(`${repoPath(workspace, repo)}/commit/${enc(commit)}/reports/${enc(report_id)}/annotations`, { limit: clampLimit(limit) });
    return ok({ count: values.length, has_more, annotations: compact(values) });
  })
);

server.registerTool(
  "get_default_reviewers",
  {
    title: "Get default reviewers",
    description:
      "List the effective default reviewers of a repository (the people Bitbucket adds to every new PR there). Use their 'account_id' in create_pull_request's 'reviewers'. Set 'exclude_current_user' to leave yourself out (calls GET /user, which needs the account read scope).",
    inputSchema: {
      workspace: slug,
      repo: slug,
      exclude_current_user: z.boolean().optional().describe("Leave the authenticated user out of the list (default false)"),
      limit: limitArg,
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, exclude_current_user, limit }) => {
    const { values, has_more } = await bbGetAll(`${repoPath(workspace, repo)}/effective-default-reviewers`, { limit: clampLimit(limit) });
    const me = exclude_current_user ? await getCurrentUser() : undefined;
    const reviewers = values
      .filter((v) => !me || v.user?.uuid !== me.uuid)
      .map((v) => ({ ...reviewerSummary(v.user), reviewer_type: v.reviewer_type }));
    return ok({ count: reviewers.length, has_more, reviewers });
  })
);

server.registerTool(
  "get_pull_request_mergeability",
  {
    title: "Check whether a pull request can be merged",
    description:
      "Report the checks Bitbucket runs before a merge (PR state, your merge permission, Git conflicts, branch restrictions such as approvals / builds / resolved tasks, custom merge checks, merge queue) WITHOUT merging. " +
      "'blockers' lists the checks with blocking=true; FAILED or PENDING alone is not a blocker. UNKNOWN means a check could not be evaluated, not that it passed. No blockers is not a guarantee the merge will succeed: refs, permissions and checks can change, and 'on merge' custom checks only run during the merge. " +
      "Skip the two most expensive checks with 'exclude_git_check' and 'exclude_max_commits_behind' (then no blockers does not prove the PR is conflict-free / fully mergeable).",
    inputSchema: {
      workspace: slug,
      repo: slug,
      pull_request_id: z.number().int(),
      exclude_git_check: z.boolean().optional().describe("Skip the Git conflict check, the most expensive one (default false)"),
      exclude_max_commits_behind: z.boolean().optional().describe("Skip the check that the source branch isn't too far behind the destination (default false)"),
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, pull_request_id, exclude_git_check, exclude_max_commits_behind }) => {
    const q = [exclude_git_check && 'type!="git_mergeability_check"', exclude_max_commits_behind && 'check.kind!="maximum_commits_behind"'].filter(Boolean).join(" AND ");
    const data = await bbGet(`${repoPath(workspace, repo)}/pullrequests/${pull_request_id}/mergeability/checks`, { params: q ? { q } : undefined });
    const checks = compact(data.values || []);
    const blockers = checks.filter((c) => c.blocking === true);
    return ok({
      pull_request_id,
      blocker_count: blockers.length,
      blockers,
      checks,
      ...(q ? { note: `Checks skipped (${q}): no blockers here does not establish that the PR is conflict-free or fully mergeable.` } : {}),
    });
  })
);

server.registerTool(
  "list_pull_request_tasks",
  {
    title: "List pull request tasks",
    description: "List the tasks (checkbox items) on a pull request, each with its id, state (RESOLVED / UNRESOLVED), text, and the comment it hangs off. Use an id with set_pull_request_task_state.",
    inputSchema: { workspace: slug, repo: slug, pull_request_id: z.number().int(), limit: limitArg },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, pull_request_id, limit }) => {
    const { values, has_more } = await bbGetAll(`${repoPath(workspace, repo)}/pullrequests/${pull_request_id}/tasks`, { limit: clampLimit(limit) });
    return ok({ count: values.length, has_more, tasks: values.map(taskSummary) });
  })
);

server.registerTool(
  "list_workspace_pull_requests",
  {
    title: "List pull requests across a workspace",
    description:
      "Find pull requests across the repositories of a workspace; every filter you pass must match. Bitbucket has no single endpoint for this, so the server asks the " +
      `${MAX_SCAN_REPOS} most recently updated repositories (${SCAN_CONCURRENCY} at a time) and merges the answers newest first; 'repos_scanned', 'repos_skipped' (no PR access) and 'has_more' say how complete the result is. ` +
      "Omit 'state' for all states. UUID filters are Bitbucket user UUIDs (not Atlassian account IDs): take them from a PR's author/reviewers or from list_workspace_members. For your own PRs use list_my_pull_requests; for your review requests use list_my_review_requests.",
    inputSchema: {
      workspace: slug,
      state: z.enum(["OPEN", "MERGED", "DECLINED", "SUPERSEDED"]).optional().describe("PR state; omit for all states"),
      author_uuid: uuidArg.optional().describe("Only PRs by this author (Bitbucket user UUID)"),
      reviewer_uuid: uuidArg.optional().describe("Only PRs this user is a reviewer on (includes already-approved reviews)"),
      title_contains: z.string().min(1).max(255).optional().describe("Text the PR title must contain, e.g. a Jira key such as PROJ-123"),
      source_branch: z.string().min(1).max(255).optional().describe("Exact source branch name"),
      destination_branch: z.string().min(1).max(255).optional().describe("Exact destination branch name"),
      draft: z.boolean().optional().describe("false: no drafts; true: only drafts; omit: both"),
      limit: limitArg,
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, state, limit, ...filters }) =>
    ok(await scanWorkspacePullRequests(workspace, { q: buildPullRequestQuery(filters), states: state ? [state] : ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"], limit: clampLimit(limit) }))
  )
);

server.registerTool(
  "list_my_pull_requests",
  {
    title: "List my pull requests",
    description: "List pull requests YOU authored in a workspace (one request, newest first as Bitbucket orders them). Defaults to OPEN. (Calls GET /user, so it needs the token's account read scope.)",
    inputSchema: {
      workspace: slug,
      state: z.enum(["OPEN", "MERGED", "DECLINED", "SUPERSEDED"]).optional().describe("PR state (default OPEN)"),
      draft: z.boolean().optional().describe("false: no drafts; true: only drafts; omit: both"),
      limit: limitArg,
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, state, draft, limit }) => {
    const me = await getCurrentUser();
    const { values, has_more } = await bbGetAll(`/workspaces/${enc(workspace)}/pullrequests/${enc(me.uuid)}`, { params: { state: state || "OPEN" }, limit: clampLimit(limit) });
    const prs = values.filter((p) => draft === undefined || Boolean(p.draft) === draft);
    return ok({ count: prs.length, has_more, pull_requests: prs.map((p) => ({ repository: p.destination?.repository?.full_name, ...prSummary(p) })) });
  })
);

server.registerTool(
  "list_my_review_requests",
  {
    title: "List my review requests",
    description:
      "List pull requests in a workspace where YOU are a reviewer (including ones you already approved). Defaults to OPEN. Like list_workspace_pull_requests it asks the most recently updated repositories one by one — see 'repos_scanned' and 'has_more'. (Calls GET /user, so it needs the token's account read scope.)",
    inputSchema: {
      workspace: slug,
      state: z.enum(["OPEN", "MERGED", "DECLINED", "SUPERSEDED"]).optional().describe("PR state (default OPEN)"),
      draft: z.boolean().optional().describe("false: no drafts; true: only drafts; omit: both"),
      limit: limitArg,
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, state, draft, limit }) => {
    const me = await getCurrentUser();
    return ok(await scanWorkspacePullRequests(workspace, { q: buildPullRequestQuery({ reviewer_uuid: me.uuid, draft }), states: [state || "OPEN"], limit: clampLimit(limit) }));
  })
);

server.registerTool(
  "list_pipelines",
  {
    title: "List pipelines",
    description:
      "List Bitbucket Pipelines runs for a repository, newest first by default. Filter by branch/tag, commit, trigger, or status. Each run has a build_number and a uuid — either is the 'pipeline' argument of get_pipeline, list_pipeline_steps, and the step tools. (Needs the token's pipeline read scope.)",
    inputSchema: {
      workspace: slug,
      repo: slug,
      ref_type: z.enum(["branch", "tag", "annotated_tag"]).optional().describe("Filter by target ref type"),
      ref_name: nameArg.optional().describe("Filter by target ref name, e.g. 'main'"),
      branch: nameArg.optional().describe("Filter by target branch"),
      commit: commitHash.optional().describe("Filter by target commit hash"),
      trigger_type: z.string().optional().describe("Filter by trigger, e.g. PUSH, MANUAL, SCHEDULED, PARENT_STEP"),
      status: z.string().optional().describe("Filter by status, e.g. PENDING, BUILDING, PASSED, FAILED, STOPPED"),
      sort: z.string().optional().describe("Sort field (default '-created_on')"),
      limit: limitArg,
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, ref_type, ref_name, branch, commit, trigger_type, status, sort, limit }) => {
    const params = {
      sort: sort || "-created_on",
      "target.ref_type": ref_type?.toUpperCase(),
      "target.ref_name": ref_name,
      "target.branch": branch,
      "target.commit.hash": commit,
      trigger_type,
      status,
    };
    const { values, has_more } = await bbGetAll(`${repoPath(workspace, repo)}/pipelines`, { params, limit: clampLimit(limit) });
    return ok({ count: values.length, has_more, pipelines: values.map(pipelineSummary) });
  })
);

server.registerTool(
  "get_pipeline",
  {
    title: "Get pipeline",
    description: "Details for one pipeline run: state and result, target ref and commit, trigger, creator, and timing. 'pipeline' is the run's uuid or build number (from list_pipelines).",
    inputSchema: { workspace: slug, repo: slug, pipeline: pipelineRef },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, pipeline }) => {
    const p = await bbGet(`${repoPath(workspace, repo)}/pipelines/${enc(pipelineRefPath(pipeline))}`);
    return ok({ ...pipelineSummary(p), url: p.build_number ? `https://bitbucket.org/${enc(workspace)}/${enc(repo)}/pipelines/results/${p.build_number}` : undefined });
  })
);

server.registerTool(
  "list_pipeline_steps",
  {
    title: "List pipeline steps",
    description: "List the steps of a pipeline run, each with its uuid (the 'step' argument of get_pipeline_step, get_pipeline_step_log, and the test-report tools), name, state, result, and duration.",
    inputSchema: { workspace: slug, repo: slug, pipeline: pipelineRef, limit: limitArg },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, pipeline, limit }) => {
    const { values, has_more } = await bbGetAll(`${repoPath(workspace, repo)}/pipelines/${enc(pipelineRefPath(pipeline))}/steps`, { limit: clampLimit(limit) });
    return ok({ count: values.length, has_more, steps: values.map(stepSummary) });
  })
);

server.registerTool(
  "get_pipeline_step",
  {
    title: "Get pipeline step",
    description: "Details for one pipeline step: name, state, result, timing, and image.",
    inputSchema: { workspace: slug, repo: slug, pipeline: pipelineRef, step: uuidArg.describe("Step UUID (from list_pipeline_steps)") },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, pipeline, step }) => {
    const s = await bbGet(`${repoPath(workspace, repo)}/pipelines/${enc(pipelineRefPath(pipeline))}/steps/${enc(braceUuid(step))}`);
    return ok(stepSummary(s));
  })
);

server.registerTool(
  "get_pipeline_step_log",
  {
    title: "Get pipeline step log",
    description: `Read the log of a pipeline step. Returns the END of the log (at most 'max_chars', default ${MAX_LOG_CHARS.toLocaleString()}), cut at a line boundary, because a failure is usually at the bottom; a note states how much was withheld.`,
    inputSchema: {
      workspace: slug,
      repo: slug,
      pipeline: pipelineRef,
      step: uuidArg.describe("Step UUID (from list_pipeline_steps)"),
      max_chars: z.number().int().min(1).max(500_000).optional().describe(`Most characters to return from the end of the log (default ${MAX_LOG_CHARS})`),
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, pipeline, step, max_chars }) => {
    const raw = await bbGet(`${repoPath(workspace, repo)}/pipelines/${enc(pipelineRefPath(pipeline))}/steps/${enc(braceUuid(step))}/log`, { raw: true });
    const { text, truncated, total_chars } = tailText(raw, max_chars ?? MAX_LOG_CHARS);
    return okText(truncated ? `[bitbucket-mcp] Log is ${total_chars} characters; showing the last ${text.length}. Pass a larger max_chars to see more.\n\n${text}` : text);
  })
);

server.registerTool(
  "get_pipeline_step_test_report",
  {
    title: "Get pipeline step test report",
    description: "Summary of the test results reported by a pipeline step (counts of tests, failures, errors, skips). A step that reported no tests answers found=false. Use list_pipeline_step_test_cases for the individual tests.",
    inputSchema: { workspace: slug, repo: slug, pipeline: pipelineRef, step: uuidArg.describe("Step UUID (from list_pipeline_steps)") },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, pipeline, step }) => {
    try {
      const report = await bbGet(`${repoPath(workspace, repo)}/pipelines/${enc(pipelineRefPath(pipeline))}/steps/${enc(braceUuid(step))}/test_reports`);
      return ok({ found: true, report: compact(report) });
    } catch (e) {
      if (e?.status === 404) return ok({ found: false, note: "This step reported no test results." });
      throw e;
    }
  })
);

server.registerTool(
  "list_pipeline_step_test_cases",
  {
    title: "List pipeline step test cases",
    description: "List the individual test cases a pipeline step reported, with each one's name, status, and duration.",
    inputSchema: { workspace: slug, repo: slug, pipeline: pipelineRef, step: uuidArg.describe("Step UUID (from list_pipeline_steps)"), limit: limitArg },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, pipeline, step, limit }) => {
    const { values, has_more } = await bbGetAll(`${repoPath(workspace, repo)}/pipelines/${enc(pipelineRefPath(pipeline))}/steps/${enc(braceUuid(step))}/test_reports/test_cases`, { limit: clampLimit(limit) });
    return ok({ count: values.length, has_more, test_cases: compact(values) });
  })
);

server.registerTool(
  "list_environments",
  {
    title: "List deployment environments",
    description: "List a repository's deployment environments (for example Test, Staging, Production), each with its uuid (the 'environment' argument of get_environment and list_deployments). (Needs the token's pipeline read scope.)",
    inputSchema: { workspace: slug, repo: slug, limit: limitArg },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, limit }) => {
    const { values, has_more } = await bbGetAll(`${repoPath(workspace, repo)}/environments`, { limit: clampLimit(limit) });
    return ok({ count: values.length, has_more, environments: compact(values) });
  })
);

server.registerTool(
  "get_environment",
  {
    title: "Get deployment environment",
    description: "Details for one deployment environment, including its latest_deployment and latest_successful_deployment pointers.",
    inputSchema: { workspace: slug, repo: slug, environment: uuidArg.describe("Environment UUID (from list_environments)") },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, environment }) => ok(compact(await bbGet(`${repoPath(workspace, repo)}/environments/${enc(braceUuid(environment))}`))))
);

server.registerTool(
  "list_deployments",
  {
    title: "List deployments",
    description:
      "List a repository's deployments, newest first as Bitbucket orders them. Filter by environment UUID and/or state (for example COMPLETED, IN_PROGRESS, UNDEPLOYED). The filters are applied by this server over the deployments it fetched, so with a filter 'has_more' can be true even when 'count' is small. (Needs the token's pipeline read scope.)",
    inputSchema: {
      workspace: slug,
      repo: slug,
      environment: uuidArg.optional().describe("Only deployments to this environment (UUID from list_environments)"),
      state: z.string().optional().describe("Only deployments in this state, e.g. COMPLETED, IN_PROGRESS, UNDEPLOYED"),
      limit: limitArg,
    },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, environment, state, limit }) => {
    const want = clampLimit(limit);
    const filtering = Boolean(environment || state);
    const { values, has_more } = await bbGetAll(`${repoPath(workspace, repo)}/deployments`, { limit: filtering ? MAX_LIMIT : want });
    const envUuid = environment ? braceUuid(environment).toLowerCase() : undefined;
    const matched = values.filter((d) => (!envUuid || String(d.environment?.uuid).toLowerCase() === envUuid) && (!state || String(d.state?.name).toUpperCase() === state.toUpperCase()));
    const shown = matched.slice(0, want);
    return ok({ count: shown.length, has_more: has_more || matched.length > want, deployments: compact(shown) });
  })
);

server.registerTool(
  "get_deployment",
  {
    title: "Get deployment",
    description: "Details for one deployment: its state, environment, release (commit and pipeline), and timing.",
    inputSchema: { workspace: slug, repo: slug, deployment: uuidArg.describe("Deployment UUID (from list_deployments)") },
    annotations: READ_ONLY_TOOL,
  },
  wrap(async ({ workspace, repo, deployment }) => ok(compact(await bbGet(`${repoPath(workspace, repo)}/deployments/${enc(braceUuid(deployment))}`))))
);

// ============================ WRITE TOOLS ============================
// Every write below goes through bbWrite(), which enforces WRITE_ALLOWLIST.

server.registerTool(
  "create_pull_request_comment",
  {
    title: "Comment on a pull request",
    description:
      "Post a comment on a pull request. Modes:\n" +
      "• General comment (a 'comment-only review' in GitHub terms): just pass 'content'.\n" +
      "• Inline comment: add 'file_path' and 'line' to anchor it to a diff line. Use 'line_side' to pick the new (added) or old (removed) side.\n" +
      "• Multi-line inline comment: also pass 'start_line' (the first line of the range; 'line' is the last).\n" +
      "• Reply: pass 'parent_id' (a comment id from get_pull_request_comments). A reply inherits the parent's location, so omit file_path/line.\n" +
      "To @-mention/tag a user, include their mention token '@{account_id}' in 'content' (get it from list_workspace_members).",
    inputSchema: {
      workspace: slug,
      repo: slug,
      pull_request_id: z.number().int(),
      content: z.string().describe("Comment text (Bitbucket Markdown). Tag a user with '@{account_id}'."),
      file_path: z.string().optional().describe("File path to anchor an inline comment to, e.g. 'src/index.ts'. Omit for a general comment."),
      line: z.number().int().optional().describe("Line number for the inline comment (the last line, if a range). Requires file_path."),
      start_line: z.number().int().optional().describe("First line of a MULTI-LINE inline comment range (requires file_path and line; must be <= line)."),
      line_side: z.enum(["new", "old"]).optional().describe("Which side of the diff the line(s) refer to: 'new' (added, default) or 'old' (removed)."),
      parent_id: z.number().int().optional().describe("Reply to this existing comment id (from get_pull_request_comments). Replies inherit the parent's anchor — omit file_path/line."),
      pending: z.boolean().optional().describe("Save the comment as a pending (draft) review comment, visible only to you until you submit the review in Bitbucket, instead of publishing it now. Default false."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  /**
   * Post a comment (POST .../comments): general, inline (single or multi-line), or a reply.
   * @param {{ workspace: string, repo: string, pull_request_id: number, content: string, file_path?: string,
   *   line?: number, start_line?: number, line_side?: "new"|"old", parent_id?: number, pending?: boolean }} args - Validated tool input.
   * @returns {Promise<object>} the tool result: the new comment's id, parent/inline anchor, `pending` (when true), and URL; an isError result
   *   for a reply that also passes an anchor, or a line without a file. buildInline errors propagate to wrap().
   */
  wrap(async ({ workspace, repo, pull_request_id, content, file_path, line, start_line, line_side, parent_id, pending }) => {
    const body = commentText(content);
    if (pending) body.pending = true;
    if (parent_id !== undefined) {
      // Reply: inherits the parent's location. Inline anchoring is ignored.
      body.parent = { id: parent_id };
      if (file_path || line !== undefined || start_line !== undefined) {
        return fail("A reply (parent_id) inherits its parent's location — don't also pass file_path/line/start_line. Drop them, or omit parent_id to make a new inline comment.");
      }
    } else if (file_path) {
      body.inline = buildInline({ file_path, line, start_line, line_side });
    } else if (line !== undefined || start_line !== undefined) {
      return fail("'line'/'start_line' require 'file_path' (inline comments need a file path). For a reply, pass 'parent_id' instead.");
    }
    const created = await bbWrite("POST", `/repositories/${enc(workspace)}/${enc(repo)}/pullrequests/${pull_request_id}/comments`, { body });
    return ok({
      id: created.id,
      created_on: created.created_on,
      pending: created.pending || undefined,
      parent_id: created.parent?.id,
      inline: created.inline ? { path: created.inline.path, from: created.inline.from, to: created.inline.to, start_from: created.inline.start_from, start_to: created.inline.start_to } : undefined,
      url: created.links?.html?.href,
    });
  })
);

server.registerTool(
  "update_pull_request_comment",
  {
    title: "Edit a pull request comment",
    description:
      "Replace the text of an existing pull request comment. Bitbucket only lets you edit comments YOU wrote. Only the text changes — the comment keeps its file/line anchor and its place in its thread. " +
      "'content' replaces the old text entirely; tag users with '@{account_id}' as in create_pull_request_comment. To add to a discussion rather than rewrite it, reply with create_pull_request_comment (parent_id) instead.",
    inputSchema: {
      workspace: slug,
      repo: slug,
      pull_request_id: z.number().int(),
      comment_id: z.number().int().describe("The comment to edit (an 'id' from get_pull_request_comments)"),
      content: z.string().min(1).describe("The new comment text (Bitbucket Markdown). Replaces the current text entirely."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  /**
   * Replace a comment's text (PUT .../comments/{cid}).
   * @param {{ workspace: string, repo: string, pull_request_id: number, comment_id: number, content: string }} args - Validated tool input.
   * @returns {Promise<object>} the tool result: the updated comment's summary and URL, or an isError
   *   result explaining a 403 (not your comment). Other failures propagate to wrap().
   */
  wrap(async ({ workspace, repo, pull_request_id, comment_id, content }) => {
    const path = `/repositories/${enc(workspace)}/${enc(repo)}/pullrequests/${pull_request_id}/comments/${comment_id}`;
    try {
      const updated = await bbWrite("PUT", path, { body: commentText(content) });
      return ok({ ...commentSummary(updated), url: updated.links?.html?.href });
    } catch (e) {
      if (e?.status === 403) {
        return fail(`[bitbucket-mcp] ${e.message}\nBitbucket only lets you edit your own comments, so comment ${comment_id} probably belongs to someone else.`);
      }
      throw e;
    }
  })
);

server.registerTool(
  "resolve_pull_request_comment",
  {
    title: "Resolve or reopen a comment thread",
    description:
      "Resolve a pull request comment thread, or reopen a resolved one. Pass the thread's TOP-LEVEL comment id: Bitbucket resolves whole threads, so a reply's id is refused with a pointer to its top-level comment (get_pull_request_comments with 'threaded' true shows which is which). " +
      "Resolving an already-resolved thread, or reopening an open one, reports that and changes nothing. To explain why you're resolving, first reply with create_pull_request_comment (parent_id).",
    inputSchema: {
      workspace: slug,
      repo: slug,
      pull_request_id: z.number().int(),
      comment_id: z.number().int().describe("The thread's top-level comment id (from get_pull_request_comments)"),
      action: z.enum([THREAD_ACTION.RESOLVE, THREAD_ACTION.REOPEN]).describe("'resolve' the thread, or 'reopen' a resolved one"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  /**
   * Resolve or reopen a comment thread. Reads the comment first, so a reply is
   * refused (naming its top-level comment) and a no-op sends no write.
   * @param {{ workspace: string, repo: string, pull_request_id: number, comment_id: number, action: string }} args - Validated tool input;
   *   `action` is a THREAD_ACTION value.
   * @returns {Promise<object>} the tool result: `{ action, comment_id, result, ... }`, or an isError result
   *   for a reply. A 409 on resolve / 404 on reopen (a concurrent change) is reported as already done.
   */
  wrap(async ({ workspace, repo, pull_request_id, comment_id, action }) => {
    const commentsPath = `/repositories/${enc(workspace)}/${enc(repo)}/pullrequests/${pull_request_id}/comments`;
    const resolvePath = `${commentsPath}/${comment_id}/resolve`;
    // Read first: it catches a reply (which Bitbucket refuses with a bare 403) and
    // lets a no-op resolve/reopen succeed without a write.
    const comment = await bbGet(`${commentsPath}/${comment_id}`);
    if (comment.parent?.id !== undefined) {
      const rootId = await findThreadRootId(commentsPath, comment);
      return fail(
        `Comment ${comment_id} is a reply; Bitbucket only resolves a thread through its top-level comment. ` +
          (rootId ? `Pass comment_id ${rootId} instead.` : `Follow parent_id up from comment ${comment.parent.id} to find it.`)
      );
    }
    const isResolved = Boolean(comment.resolution);
    if (action === THREAD_ACTION.RESOLVE) {
      if (isResolved) return ok({ action, comment_id, result: "already resolved", resolved_by: comment.resolution.user?.display_name });
      try {
        const resolution = await bbWrite("POST", resolvePath);
        return ok({ action, comment_id, result: "resolved", resolved_by: resolution?.user?.display_name, resolved_on: resolution?.created_on });
      } catch (e) {
        if (e?.status === 409) return ok({ action, comment_id, result: "already resolved" }); // resolved between our read and write
        throw e;
      }
    }
    if (!isResolved) return ok({ action, comment_id, result: "already open (nothing to reopen)" });
    try {
      await bbWrite("DELETE", resolvePath);
      return ok({ action, comment_id, result: "reopened" });
    } catch (e) {
      if (e?.status === 404) return ok({ action, comment_id, result: "already open (nothing to reopen)" }); // reopened between our read and write
      throw e;
    }
  })
);

server.registerTool(
  "review_pull_request",
  {
    title: "Review a pull request",
    description:
      "Record YOUR review verdict on a pull request as the authenticated user. 'approve' and 'request-changes' are mutually exclusive states; setting one replaces the other. 'unapprove' withdraws your approval and 'unrequest-changes' withdraws your change request, each returning you to the neutral state. A comment-only review is just create_pull_request_comment with no verdict — this tool does NOT merge, decline, or comment.",
    inputSchema: {
      workspace: slug,
      repo: slug,
      pull_request_id: z.number().int(),
      action: z.enum(["approve", "unapprove", "request-changes", "unrequest-changes"]).describe("The review action to take"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  /**
   * Set or withdraw your review verdict (POST/DELETE .../approve or .../request-changes).
   * @param {{ workspace: string, repo: string, pull_request_id: number,
   *   action: "approve"|"unapprove"|"request-changes"|"unrequest-changes" }} args - Validated tool input.
   * @returns {Promise<object>} the tool result: `{ action, pull_request_id, result }`, where result is your
   *   participant state after a POST or "removed" after a DELETE. Withdrawing a verdict you don't hold (404) is
   *   reported as already neutral; any other failure propagates to wrap().
   */
  wrap(async ({ workspace, repo, pull_request_id, action }) => {
    const sub = action === "approve" || action === "unapprove" ? "approve" : "request-changes";
    const method = action.startsWith("un") ? "DELETE" : "POST";
    const path = `/repositories/${enc(workspace)}/${enc(repo)}/pullrequests/${pull_request_id}/${sub}`;
    try {
      const result = await bbWrite(method, path);
      return ok({ action, pull_request_id, result: result ? participantSummary(result) : "removed" });
    } catch (e) {
      // Withdrawing a verdict you don't hold returns 404 — that's a no-op, not an error.
      if (method === "DELETE" && e?.status === 404) {
        return ok({ action, pull_request_id, result: "already in the neutral state (nothing to withdraw)" });
      }
      throw e;
    }
  })
);

server.registerTool(
  "create_pull_request",
  {
    title: "Create a pull request",
    description:
      "Open a new pull request. Requires 'title' and 'source_branch'; 'destination_branch' defaults to the repository's main branch. Provide a 'description' (Bitbucket Markdown). If you omit it and the repo defines a PR template, the template is applied automatically — prefer fetching it with get_pull_request_template first and writing a filled-in description. Optionally set reviewers (account_ids/UUIDs — look them up with list_workspace_members), close_source_branch, and draft.",
    inputSchema: {
      workspace: slug,
      repo: slug,
      title: z.string().describe("PR title"),
      source_branch: z.string().describe("The branch with your changes (the source)"),
      destination_branch: z.string().optional().describe("Target branch to merge into (defaults to the repo's main branch)"),
      description: z.string().optional().describe("PR description in Bitbucket Markdown. If omitted, a repo PR template is used when present (see use_template)."),
      reviewers: z.array(z.string()).optional().describe("Reviewer account_ids (e.g. '557058:...') or UUIDs (use list_workspace_members to find them). The PR author cannot be a reviewer."),
      close_source_branch: z.boolean().optional().describe("Delete the source branch after merge (default false)"),
      draft: z.boolean().optional().describe("Create the PR as a draft (default false)"),
      use_template: z.boolean().optional().describe("When 'description' is omitted, apply the repo's PR template if one exists (default true)"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  /**
   * Open a PR (POST .../pullrequests), applying the repo's PR template when no description is given.
   * @param {{ workspace: string, repo: string, title: string, source_branch: string, destination_branch?: string,
   *   description?: string, reviewers?: string[], close_source_branch?: boolean, draft?: boolean,
   *   use_template?: boolean }} args - Validated tool input.
   * @returns {Promise<object>} the tool result: the new PR's summary and description, plus `template_applied`
   *   (path or null) and, when a slashed branch couldn't be resolved, `template_skipped`. toReviewer errors
   *   propagate to wrap().
   */
  wrap(async ({ workspace, repo, title, source_branch, destination_branch, description, reviewers, close_source_branch, draft, use_template }) => {
    const body = {
      title,
      source: branchRef(source_branch),
    };
    if (destination_branch) body.destination = branchRef(destination_branch);

    let templateApplied = null;
    let templateSkipped = null;
    if (description !== undefined && description !== "") {
      body.description = description;
    } else if (use_template !== false) {
      // Resolve to a commit hash first; the Source API can't read a slashed
      // branch name, so don't pretend to have checked one we couldn't resolve.
      const hash = await resolveBranchHash(workspace, repo, source_branch);
      if (hash || !source_branch.includes("/")) {
        const tpl = await findPullRequestTemplate(workspace, repo, hash || source_branch);
        if (tpl) {
          body.description = tpl.content;
          templateApplied = tpl.path;
        }
      } else {
        templateSkipped = "Could not resolve the source branch's head commit; template not applied (branch name contains '/'). Pass 'description' explicitly.";
      }
    }

    if (reviewers && reviewers.length) body.reviewers = reviewers.map(toReviewer);
    if (close_source_branch !== undefined) body.close_source_branch = close_source_branch;
    if (draft !== undefined) body.draft = draft;

    const created = await bbWrite("POST", `/repositories/${enc(workspace)}/${enc(repo)}/pullrequests`, { body });
    return ok({
      ...prSummary(created),
      template_applied: templateApplied,
      ...(templateSkipped ? { template_skipped: templateSkipped } : {}),
      description: created.summary?.raw ?? created.description,
    });
  })
);

server.registerTool(
  "update_pull_request",
  {
    title: "Update a pull request",
    description:
      "Edit an OPEN pull request. Pass only what you want to change: 'title', 'description', 'add_reviewers' / 'remove_reviewers', 'draft' (false marks it ready for review, true converts it back to a draft), or 'destination_branch' (retarget). " +
      "Everything else stays as it is, including current reviewers unless you remove them. 'description' REPLACES the whole description, so to change part of it, read it with get_pull_request first and send the full edited text. " +
      "Reviewers are account_ids or UUIDs: get_pull_request lists current reviewers' account_ids and uuids, and list_workspace_members finds new ones. The PR author can't be a reviewer. " +
      "This tool cannot merge, decline, change the source branch, or change close_source_branch.",
    inputSchema: {
      workspace: slug,
      repo: slug,
      pull_request_id: z.number().int(),
      title: z.string().min(1).optional().describe("New PR title"),
      description: z.string().optional().describe('New PR description in Bitbucket Markdown. Replaces the current one entirely; pass "" to clear it.'),
      add_reviewers: z.array(z.string()).optional().describe("account_ids or UUIDs to add as reviewers (people already reviewing are skipped)"),
      remove_reviewers: z.array(z.string()).optional().describe("account_ids or UUIDs to remove from the reviewers (each must currently be a reviewer)"),
      draft: z.boolean().optional().describe("false marks a draft PR ready for review; true converts it back to a draft"),
      destination_branch: z.string().min(1).optional().describe("Retarget the PR to merge into this branch"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  /**
   * Edit an open PR: read it, build the PUT body (buildPullRequestUpdate), write,
   * then compare before/after (findUnexpectedChanges).
   * @param {{ workspace: string, repo: string, pull_request_id: number }} args - Validated tool input, plus the
   *   optional changes buildPullRequestUpdate takes (title, description, add_reviewers, remove_reviewers,
   *   draft, destination_branch).
   * @returns {Promise<object>} the tool result: the updated PR summary, `updated`, and — if Bitbucket changed
   *   anything not requested — `unexpected_changes` plus a warning. isError for a non-OPEN PR or a rejected
   *   reviewer list; builder errors (nothing to update, unknown reviewer) propagate to wrap().
   */
  wrap(async ({ workspace, repo, pull_request_id, ...changes }) => {
    const path = `/repositories/${enc(workspace)}/${enc(repo)}/pullrequests/${pull_request_id}`;
    const current = await bbGet(path);
    if (current.state !== PR_STATE_OPEN) {
      return fail(`PR #${pull_request_id} is ${current.state}; Bitbucket only allows editing OPEN pull requests.`);
    }
    const { body, updated } = buildPullRequestUpdate(current, changes);
    try {
      const pr = await bbWrite("PUT", path, { body });
      const unexpected = findUnexpectedChanges(current, pr, updated);
      return ok({
        ...prSummary(pr),
        updated,
        description: pr.summary?.raw ?? pr.description,
        reviewers: (pr.reviewers || []).map(reviewerSummary),
        ...(unexpected.length
          ? {
              unexpected_changes: unexpected,
              warning:
                "Bitbucket changed fields that weren't requested — see unexpected_changes for each one's previous value and how it can be restored. Tell the user before doing anything else.",
            }
          : {}),
      });
    } catch (e) {
      if (e?.status === 400 && /reviewer/i.test(e.body ?? "")) {
        return fail(
          `[bitbucket-mcp] ${e.message}\nBitbucket rejected the reviewer list. A reviewer can't be the PR author, must have access to the repo, and must be an active user — and a current reviewer who has since been deactivated can make edits fail until you remove them with remove_reviewers.`
        );
      }
      throw e;
    }
  })
);

server.registerTool(
  "upload_pull_request_image",
  {
    title: "Upload an image for a PR description",
    description:
      "Upload a local screenshot (PNG, JPEG, GIF, or WebP; at most 10 MiB) to the repository's Downloads, so it can be embedded in a PR description or comment without committing it. " +
      "Returns the image's URL and a ready-to-paste Markdown snippet ('markdown') — put it in update_pull_request's or create_pull_request's 'description'. " +
      "The file gets a new, unique name (UTC timestamp + random suffix + your filename), so it never replaces an existing download. " +
      "Anyone who can read the repository can see it. This tool cannot delete an upload; a repo admin can remove it under Repository settings → Downloads.",
    inputSchema: {
      workspace: slug,
      repo: slug,
      file_path: z.string().refine(isAbsolute, "must be an absolute path").describe("Absolute path to the local image file"),
      filename: z.string().min(1).max(200).optional().describe("Name to upload under (defaults to the local file's name). Sanitized to letters, digits, '.', '_', '-', and prefixed to be unique; the extension is set from the file's contents."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  /**
   * Validate and read the image, pick a name no download has, POST it to
   * .../downloads as multipart, then confirm it's there.
   * @param {{ workspace: string, repo: string, file_path: string, filename?: string }} args - Validated tool input.
   * @returns {Promise<object>} the tool result: `{ filename, url, markdown, content_type, size_bytes, note }`.
   *   isError when no unused name could be found; readImageFile / buildDownloadName / Bitbucket errors
   *   propagate to wrap().
   */
  wrap(async ({ workspace, repo, file_path, filename }) => {
    const { buf, type } = await readImageFile(file_path);
    const requested = filename ?? basename(file_path);
    let candidate = buildDownloadName(requested, type); // throws on a mismatched extension, before any request
    const repoPath = `/repositories/${enc(workspace)}/${enc(repo)}`;
    const info = await bbGet(repoPath);
    const html = info?.links?.html?.href;
    const webBase = typeof html === "string" && html.startsWith("https://bitbucket.org/") ? html.replace(/\/+$/, "") : `https://bitbucket.org/${enc(workspace)}/${enc(repo)}`;

    let name;
    for (let attempt = 0; attempt < 3 && !name; attempt++) {
      if (attempt > 0) candidate = buildDownloadName(requested, type);
      if (!(await downloadExists(workspace, repo, candidate))) name = candidate;
    }
    if (!name) return fail("[bitbucket-mcp] Could not find an unused download name after 3 tries; nothing was uploaded.");

    const form = new FormData();
    form.append("files", new Blob([buf], { type: type.mime }), name);
    await bbWrite("POST", `${repoPath}/downloads`, { body: form });
    const confirmed = await downloadExists(workspace, repo, name);

    const url = `${webBase}/downloads/${enc(name)}`;
    const alt = basename(requested, extname(requested)).replace(/[[\]\\]/g, "").trim() || "screenshot";
    return ok({
      filename: name,
      url,
      markdown: `![${alt}](${url})`,
      content_type: type.mime,
      size_bytes: buf.length,
      ...(confirmed ? {} : { warning: "Bitbucket accepted the upload but the file isn't listed yet; check the URL before relying on it." }),
      note: "Visible to anyone who can read this repository. This server cannot delete it; a repo admin can, under Repository settings → Downloads.",
    });
  })
);

// ===================== MORE WRITE TOOLS (Atlassian MCP parity) =====================

server.registerTool(
  "create_pull_request_task",
  {
    title: "Create a pull request task",
    description: "Add a task (a checkbox item that can block merging) to a pull request. Pass 'comment_id' to hang it off an existing comment. Resolve or reopen it later with set_pull_request_task_state.",
    inputSchema: {
      workspace: slug,
      repo: slug,
      pull_request_id: z.number().int(),
      content: z.string().min(1).describe("The task text"),
      comment_id: z.number().int().min(1).optional().describe("Anchor the task to this comment (an id from get_pull_request_comments)"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  /**
   * Create a PR task (POST .../tasks).
   * @param {{ workspace: string, repo: string, pull_request_id: number, content: string, comment_id?: number }} args - Validated tool input.
   * @returns {Promise<object>} the tool result: the new task's summary.
   */
  wrap(async ({ workspace, repo, pull_request_id, content, comment_id }) => {
    const body = { content: { raw: content } };
    if (comment_id !== undefined) body.comment = { id: comment_id };
    const created = await bbWrite("POST", `${repoPath(workspace, repo)}/pullrequests/${pull_request_id}/tasks`, { body });
    return ok(taskSummary(created));
  })
);

server.registerTool(
  "set_pull_request_task_state",
  {
    title: "Resolve or reopen a pull request task",
    description: "Set a pull request task to RESOLVED or UNRESOLVED (get task ids from list_pull_request_tasks). Only the state changes, never the text. Setting the state a task already has reports that and sends no write.",
    inputSchema: {
      workspace: slug,
      repo: slug,
      pull_request_id: z.number().int(),
      task_id: z.number().int().min(1),
      state: z.enum(TASK_STATES).describe("RESOLVED to tick it off, UNRESOLVED to reopen it"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  /**
   * Set a PR task's state (PUT .../tasks/{tid}), after reading it so a no-op sends no write.
   * @param {{ workspace: string, repo: string, pull_request_id: number, task_id: number, state: "RESOLVED"|"UNRESOLVED" }} args - Validated tool input.
   * @returns {Promise<object>} the tool result: `{ result, task }`.
   */
  wrap(async ({ workspace, repo, pull_request_id, task_id, state }) => {
    const path = `${repoPath(workspace, repo)}/pullrequests/${pull_request_id}/tasks/${task_id}`;
    const task = await bbGet(path);
    if (task.state === state) return ok({ result: `already ${state}`, task: taskSummary(task) });
    const updated = await bbWrite("PUT", path, { body: { state } });
    return ok({ result: state === "RESOLVED" ? "resolved" : "reopened", task: taskSummary(updated && typeof updated === "object" ? updated : { ...task, state }) });
  })
);

server.registerTool(
  "create_branch",
  {
    title: "Create a branch",
    description:
      "Create a new branch pointing at 'target': a commit hash, or the name of an existing branch or tag (looked up first as a branch, then as a tag). It cannot delete or move a branch, and refuses env, release and protected names " +
      `(${PROTECTED_BRANCHES_TEXT}). ` +
      "Typical flow: create_branch, then create_commit onto it, then create_pull_request. (Needs the token's repository write scope.)",
    inputSchema: {
      workspace: slug,
      repo: slug,
      name: nameArg.describe("Name of the new branch, e.g. 'feature/x'"),
      target: nameArg.describe("Commit hash, or an existing branch or tag name, to branch from"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  /**
   * Resolve `target` to a commit hash and create the branch (POST .../refs/branches).
   * @param {{ workspace: string, repo: string, name: string, target: string }} args - Validated tool input.
   * @returns {Promise<object>} the tool result: the new branch's summary and what it was created from. An unknown
   *   target errors before any write; a name that already exists is Bitbucket's error, propagated to wrap().
   */
  wrap(async ({ workspace, repo, name, target }) => {
    if (isProtectedBranch(name)) return fail(protectedBranchMessage(name)); // before any request
    const hash = await resolveCommitish(workspace, repo, target);
    const created = await bbWrite("POST", `${repoPath(workspace, repo)}/refs/branches`, { body: { name, target: { hash } } });
    return ok({ ...branchSummary(created && typeof created === "object" ? created : { name, target: { hash } }), created_from: target, base_commit: hash });
  })
);

server.registerTool(
  "create_commit",
  {
    title: "Create a commit",
    description:
      "Create ONE commit on a branch from text files: 'files' maps repo-relative paths to their full new contents (an existing file is replaced, a new path is added). " +
      "It cannot delete files, upload binaries, override the author, or push several commits. 'branch' is required (create it with create_branch first; to commit to an existing branch, pass its name). " +
      `Limits: at most ${MAX_COMMIT_FILES} files and ${MAX_COMMIT_BYTES / (1024 * 1024)} MiB of contents; a file named exactly message, branch, parents, author or files at the repo root can't be written. ` +
      `Refused for env, release and protected branches (${PROTECTED_BRANCHES_TEXT}): those change only by pull request. ` +
      "Bitbucket's own branch permissions still apply. Returns the branch's new head hash. (Needs the token's repository write scope.)",
    inputSchema: {
      workspace: slug,
      repo: slug,
      message: z.string().min(1).describe("Commit message"),
      branch: nameArg.describe("Branch to commit onto"),
      files: z.record(z.string(), z.string()).describe('Map of repo-relative file path to full file content, e.g. { "src/app.ts": "console.log(1)" }'),
      parents: z.array(commitHash).max(1).optional().describe("Parent commit hash (advanced; omit to commit on top of the branch tip). Bitbucket accepts only one."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  /**
   * Validate the files, POST them as one multipart commit (POST .../src), then read the branch back.
   * @param {{ workspace: string, repo: string, message: string, branch: string, files: Record<string, string>,
   *   parents?: string[] }} args - Validated tool input.
   * @returns {Promise<object>} the tool result: the branch, the paths written, and (when the read-back works)
   *   the new head commit. An unsafe path, too many files, or too much content errors before any write.
   */
  wrap(async ({ workspace, repo, message, branch, files, parents }) => {
    if (isProtectedBranch(branch)) return fail(protectedBranchMessage(branch)); // before any request
    const entries = Object.entries(files);
    if (!entries.length) return fail("files must name at least one path.");
    if (entries.length > MAX_COMMIT_FILES) return fail(`Too many files (${entries.length}); one commit takes at most ${MAX_COMMIT_FILES}.`);
    const bad = entries.find(([p]) => !isSafeCommitPath(p));
    if (bad) {
      return fail(`"${bad[0]}" isn't a path this tool can write: use a relative repo path with no '.', '..', empty or backslash parts, and not message/branch/parents/author/files at the root.`);
    }
    const bytes = entries.reduce((n, [, c]) => n + Buffer.byteLength(c), 0);
    if (bytes > MAX_COMMIT_BYTES) return fail(`Files total ${bytes} bytes; one commit takes at most ${MAX_COMMIT_BYTES}.`);
    const form = new FormData();
    form.append(COMMIT_FIELD.MESSAGE, message);
    form.append(COMMIT_FIELD.BRANCH, branch);
    if (parents?.length) form.append(COMMIT_FIELD.PARENTS, parents[0]);
    for (const [p, content] of entries) form.append(p, content);
    await bbWrite("POST", `${repoPath(workspace, repo)}/src`, { body: form });
    let head;
    try {
      head = await bbGet(`${repoPath(workspace, repo)}/refs/branches/${enc(branch)}`);
    } catch {
      /* best effort: the commit was accepted even if the read-back fails */
    }
    return ok({
      branch,
      files: entries.map(([p]) => p),
      commit: head?.target?.hash,
      ...(head ? {} : { note: "Bitbucket accepted the commit but the branch head could not be read back; check list_commits." }),
    });
  })
);

server.registerTool(
  "run_pipeline",
  {
    title: "Run a pipeline",
    description:
      "START a Bitbucket Pipelines run on a branch or tag, optionally pinned to a commit. This runs the CI/CD definition in bitbucket-pipelines.yml on that ref — which can build, test, or DEPLOY — so be sure of the ref. A branch run is refused for env, release and protected branches " +
      `(${PROTECTED_BRANCHES_TEXT}). ` +
      "Omit 'selector_type' to run the ref's default pipeline. For a manually triggered pipeline set selector_type 'custom' and selector_pattern to the exact name under 'custom:' in bitbucket-pipelines.yml (omitting it for a custom-only pipeline fails with 'bitbucket-pipelines.yml not found'); for pull-request pipelines use selector_type 'pull-requests' and selector_pattern '**'. " +
      "'variables' are passed to this run; mark secrets with secured true. This tool cannot stop a pipeline or change pipeline settings. (Needs the token's pipeline write scope.) Follow the run with get_pipeline.",
    inputSchema: {
      workspace: slug,
      repo: slug,
      ref_type: z.enum(PIPELINE_REF_TYPES).describe("'branch' or 'tag'"),
      ref_name: nameArg.describe("Branch or tag name, e.g. 'feature/x'"),
      commit: commitHash.optional().describe("Run against this commit of the ref instead of its latest"),
      selector_type: z.enum(PIPELINE_SELECTOR_TYPES).optional().describe("Which pipeline definition to run (default: the ref's default pipeline)"),
      selector_pattern: z.string().min(1).optional().describe("The pipeline's name or pattern (required for 'custom')"),
      variables: z
        .array(z.object({ key: z.string().min(1), value: z.string(), secured: z.boolean().optional() }))
        .max(MAX_PIPELINE_VARIABLES)
        .optional()
        .describe("Variables for this run, e.g. [{ key: 'ENV', value: 'staging' }]. secured true masks the value."),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  /**
   * Start a pipeline run (POST .../pipelines).
   * @param {{ workspace: string, repo: string, ref_type: "branch"|"tag", ref_name: string, commit?: string,
   *   selector_type?: string, selector_pattern?: string, variables?: Array<{ key: string, value: string, secured?: boolean }> }} args - Validated tool input.
   * @returns {Promise<object>} the tool result: the new run's summary and its web URL (variable values are never echoed);
   *   an isError result for a selector that is missing its type or its pattern.
   */
  wrap(async ({ workspace, repo, ref_type, ref_name, commit, selector_type, selector_pattern, variables }) => {
    if (ref_type === "branch" && isProtectedBranch(ref_name)) return fail(protectedBranchMessage(ref_name)); // before any request
    if (selector_pattern !== undefined && selector_type === undefined) return fail("selector_pattern needs selector_type.");
    if (selector_type === "custom" && selector_pattern === undefined) return fail("selector_type 'custom' needs selector_pattern (the pipeline's name).");
    const target = { type: "pipeline_ref_target", ref_type, ref_name };
    if (commit !== undefined) target.commit = { type: "commit", hash: commit };
    if (selector_type !== undefined) target.selector = { type: selector_type, ...(selector_pattern !== undefined ? { pattern: selector_pattern } : {}) };
    const body = { target };
    if (variables?.length) body.variables = variables.map((v) => ({ key: v.key, value: v.value, ...(v.secured !== undefined ? { secured: v.secured } : {}) }));
    const run = await bbWrite("POST", `${repoPath(workspace, repo)}/pipelines`, { body });
    return ok({
      ...pipelineSummary(run),
      url: run?.build_number ? `https://bitbucket.org/${enc(workspace)}/${enc(repo)}/pipelines/results/${run.build_number}` : undefined,
    });
  })
);

// Connect to stdio only when run directly (`node server.js` or via the npm bin
// symlink). When imported by a test, this is skipped so the module loads without
// holding the transport open. realpathSync resolves the bin symlink to this file.
const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("[bitbucket-mcp] MCP server running (read + PR comment/thread/review/create/update/task + branch/commit/pipeline + image upload tools).\n");
}
