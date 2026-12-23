#!/usr/bin/env node
/**
 * Behavioural tests for the PR-update and comment-thread tools: each tool is
 * called through a real MCP client over an in-memory transport, with the global
 * fetch replaced by an in-memory fake of the Bitbucket endpoints. Asserts the
 * exact requests sent (method, path, body) — including that no-op and refused
 * calls send NO write — and the results returned. No network, no creds.
 */

process.env.ATLASSIAN_USER_EMAIL ||= "test@example.com";
process.env.ATLASSIAN_API_TOKEN ||= "dummy-token";
process.env.BITBUCKET_PROTECTED_BRANCHES = "qa, preview-*"; // a team's own names, on top of the common ones

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { server } = await import("./server.js");

const PR_PREFIX = /^\/2\.0\/repositories\/acme\/(app|code-reviewer)\/pullrequests/;
const ALICE = { display_name: "Alice", account_id: "557058:alice", uuid: "{aaaaaaaa-0000-0000-0000-000000000001}" };
const BOB = { display_name: "Bob", account_id: "557058:bob", uuid: "{bbbbbbbb-0000-0000-0000-000000000002}" };

/** @type {Array<{ method: string, path: string, body?: unknown }>} */
let requests = [];
let prs;
let comments;
/** Download names the fake repo already holds. */
let downloads;
/** How many upcoming download-existence checks should report a (simulated) name collision. */
let collisions;

/**
 * Reset the fake Bitbucket state and the request log before each scenario.
 * PR 42 is open, 43 is merged, and 44 is open but its PUT "forgets"
 * close_source_branch (to exercise the tripwire). Comment 1 is an open root,
 * 2 replies to 1, 4 replies to 2, 3 is a resolved root, 5 resolves "concurrently"
 * (its POST /resolve answers 409), and 99 belongs to someone else (PUT → 403).
 * @returns {void}
 */
const reset = () => {
  requests = [];
  parity = freshParity();
  downloads = new Set();
  collisions = 0;
  const base = {
    title: "Old title",
    summary: { raw: "Old body" },
    description: "Old body",
    state: "OPEN",
    draft: false,
    close_source_branch: true,
    destination: { branch: { name: "main" } },
    reviewers: [ALICE, BOB],
  };
  prs = { 42: { ...base, id: 42 }, 43: { ...base, id: 43, state: "MERGED" }, 44: { ...base, id: 44 } };
  comments = {
    1: { id: 1, content: { raw: "root" } },
    2: { id: 2, content: { raw: "reply" }, parent: { id: 1 } },
    4: { id: 4, content: { raw: "reply to reply" }, parent: { id: 2 } },
    3: { id: 3, content: { raw: "done" }, resolution: { type: "comment_resolution", user: { display_name: "Bob" } } },
    5: { id: 5, content: { raw: "racing" } },
    99: { id: 99, content: { raw: "not mine" } },
  };
};

/**
 * Build a JSON Response the way Bitbucket would send it.
 * @param {number} status - HTTP status.
 * @param {unknown} [body] - JSON body; omitted for a bodiless response.
 * @returns {Response} the fake response.
 */
const reply = (status, body) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * Map a reviewer ref from a PUT body back to the full fake user, as Bitbucket would.
 * @param {{ uuid?: string, account_id?: string }} r - A reviewer ref.
 * @returns {object} the matching fake user, or a bare `{ account_id }` user for someone the fake doesn't know.
 */
const byRef = (r) => [ALICE, BOB].find((u) => u.uuid === r.uuid || u.account_id === r.account_id) ?? { account_id: r.account_id };

// ---------------------------------------------------------------------------
// Fake endpoints for the tools added for parity with the Atlassian MCP server.
// They live under repo "tools" (plus /user, /user/workspaces, /workspaces/acme,
// and the repos "docs" and "locked" that the workspace-wide PR search visits),
// so they never overlap the "app" fixtures above.
// ---------------------------------------------------------------------------
const ME = { uuid: "{cccccccc-0000-0000-0000-000000000003}", account_id: "557058:me", display_name: "Me" };
const H1 = "1111111111111111111111111111111111111111";
const H2 = "2222222222222222222222222222222222222222";
const P1 = "{dddddddd-0000-0000-0000-00000000000d}";
const S1 = "{eeeeeeee-0000-0000-0000-00000000000e}";
const S2 = "{ffffffff-0000-0000-0000-00000000000f}";
const ENV1 = "{11111111-0000-0000-0000-0000000000e1}";
const ENV2 = "{22222222-0000-0000-0000-0000000000e2}";
const DEP1 = "{33333333-0000-0000-0000-0000000000d1}";
const T_PATH = "/2.0/repositories/acme/tools";
const REPO_ARGS = { workspace: "acme", repo: "tools" };
const REPO_PREFIX = { type: "repository", full_name: "acme/tools" };

/** @type {{ prs: Record<number, any>, tasks: Record<number, any> }} */
let parity;
/**
 * Fresh state for the "tools" repo: PR 7 open (close_source_branch true), 8 merged,
 * 9 open and draft. Task 11 is open, 12 resolved.
 * @returns {{ prs: Record<number, any>, tasks: Record<number, any> }} the state.
 */
const freshParity = () => {
  const pr = (id, extra) => ({
    id,
    title: `PR ${id}`,
    state: "OPEN",
    draft: false,
    close_source_branch: true,
    author: { display_name: "Me" },
    source: { branch: { name: "feature/x" } },
    destination: { branch: { name: "main" }, repository: REPO_PREFIX },
    updated_on: `2026-0${id < 9 ? id : 3}-01T00:00:00Z`,
    links: { html: { href: `https://bitbucket.org/acme/tools/pull-requests/${id}` } },
    ...extra,
  });
  return {
    prs: { 7: pr(7), 8: pr(8, { state: "MERGED" }), 9: pr(9, { draft: true }) },
    tasks: {
      11: { id: 11, state: "UNRESOLVED", content: { raw: "fix it" }, comment: { id: 3 }, creator: { display_name: "Bob" } },
      12: { id: 12, state: "RESOLVED", content: { raw: "done" }, creator: { display_name: "Bob" }, resolved_by: { display_name: "Me" } },
    },
  };
};

const pipelineFixture = (n, state, result) => ({
  uuid: n === 42 ? P1 : "{99999999-0000-0000-0000-000000000043}",
  build_number: n,
  state: { name: state, result: result ? { name: result } : undefined },
  target: { ref_type: "branch", ref_name: "main", commit: { hash: H1 } },
  trigger: { name: "PUSH" },
  creator: { display_name: "Me" },
  created_on: "2026-01-01T00:00:00Z",
  build_seconds_used: 60,
});
const stepFixture = (uuid, name) => ({ uuid, name, state: { name: "COMPLETED", result: { name: "FAILED" } }, duration_in_seconds: 12, image: { name: "node:20" } });
const commitFixture = (hash, message) => ({
  hash,
  message,
  author: { raw: "Ann <ann@example.com>", user: { display_name: "Ann" } },
  date: "2026-01-02T00:00:00Z",
  parents: [{ hash: H1 }],
  links: { html: { href: `https://bitbucket.org/acme/tools/commits/${hash}` }, self: { href: "x" } },
});
const branchFixture = (name, hash) => ({ name, target: { hash, date: "2026-01-02T00:00:00Z", message: "head\nmore", author: { raw: "Ann <a@x>" } } });

/**
 * Answer the parity endpoints; anything else returns undefined so the fake falls through.
 * @param {string} method - HTTP method.
 * @param {string} path - Request path including /2.0.
 * @param {any} [body] - Parsed JSON body or the form summary.
 * @returns {Response|undefined} the fake response, or undefined for a path this doesn't own.
 */
const parityRoute = (method, path, body) => {
  const enc = encodeURIComponent;
  if (path === "/2.0/user" && method === "GET") return reply(200, ME);
  if (path === "/2.0/user/workspaces" && method === "GET") {
    return reply(200, { values: [{ administrator: true, workspace: { slug: "acme", name: "Acme", uuid: "{w1}" } }, { administrator: false, workspace: { slug: "other", name: "Other", uuid: "{w2}" } }] });
  }
  if (path === "/2.0/workspaces/acme" && method === "GET") {
    return reply(200, { slug: "acme", uuid: "{w1}", name: "Acme", is_private: true, created_on: "2020-01-01", links: { html: { href: "https://bitbucket.org/acme/" } } });
  }
  if (path === `/2.0/workspaces/acme/pullrequests/${enc(ME.uuid)}` && method === "GET") return reply(200, { values: [parity.prs[7], parity.prs[9]] });
  if (path === "/2.0/repositories/acme" && method === "GET") return reply(200, { values: [{ slug: "tools" }, { slug: "docs" }, { slug: "locked" }] });
  if (path === "/2.0/repositories/acme/docs/pullrequests" && method === "GET") {
    return reply(200, { values: [{ id: 1, title: "docs PR", state: "OPEN", updated_on: "2026-12-01T00:00:00Z", destination: { repository: { full_name: "acme/docs" }, branch: { name: "main" } } }] });
  }
  if (path === "/2.0/repositories/acme/locked/pullrequests") return reply(403, { error: { message: "no access" } });
  if (path === "/2.0/repositories/acme/app/pullrequests/42/comments" && method === "POST") return reply(201, { id: 500, pending: body.pending, created_on: "2026-01-01" });
  if (!path.startsWith(T_PATH)) return undefined;

  const d = decodeURIComponent(path.slice(T_PATH.length));
  let m;
  if (d === "" && method === "GET") {
    return reply(200, { full_name: "acme/tools", slug: "tools", uuid: "{r1}", name: "Tools", workspace: { slug: "acme" }, project: { key: "P", name: "Proj" }, mainbranch: { name: "main" }, size: 5, scm: "git", links: { clone: [{ name: "https", href: "https://bitbucket.org/acme/tools.git" }], html: { href: "https://bitbucket.org/acme/tools" } } });
  }
  // --- pull requests
  if (d === "/pullrequests" && method === "GET") return reply(200, { values: [parity.prs[7], parity.prs[8]] });
  if ((m = d.match(/^\/pullrequests\/(\d+)$/)) && method === "GET") return parity.prs[m[1]] ? reply(200, parity.prs[m[1]]) : reply(404, { error: { message: "no PR" } });
  if (d === "/pullrequests/7/mergeability/checks" && method === "GET") {
    return reply(200, {
      size: 3,
      values: [
        { type: "pullrequest_state_check", status: "PASSED", required: true, blocking: false },
        { type: "standard_merge_check", status: "FAILED", required: true, blocking: true, check: { kind: "minimum_approvals" }, links: { x: 1 } },
        { type: "custom_on_merge_check", status: "PENDING", required: true, blocking: false },
      ],
    });
  }
  if (d === "/pullrequests/7/tasks") {
    if (method === "GET") return reply(200, { values: Object.values(parity.tasks) });
    if (method === "POST") return reply(201, { id: 13, state: "UNRESOLVED", content: body.content, comment: body.comment, creator: { display_name: "Me" } });
  }
  if ((m = d.match(/^\/pullrequests\/7\/tasks\/(\d+)$/))) {
    const t = parity.tasks[m[1]];
    if (!t) return reply(404, { error: { message: "no task" } });
    if (method === "GET") return reply(200, t);
    if (method === "PUT") return reply(200, Object.assign(t, body));
  }
  // --- branches, tags, commits
  if (d === "/refs/branches" && method === "POST") return reply(201, { name: body.name, target: { hash: body.target.hash } });
  if ((m = d.match(/^\/refs\/branches\/(.+)$/)) && method === "GET") {
    const known = { main: H1, dev: H2, "feature/x": H2, deadbeef: H1 };
    return known[m[1]] ? reply(200, branchFixture(m[1], known[m[1]])) : reply(404, { error: { message: "no branch" } });
  }
  if ((m = d.match(/^\/refs\/tags\/(.+)$/)) && method === "GET") return m[1] === "v1" ? reply(200, { name: "v1", target: { hash: H2 } }) : reply(404, { error: { message: "no tag" } });
  if (d === "/src" && method === "POST") return new Response(null, { status: 201 });
  if (d === "/commits" && method === "GET") return reply(200, { values: [commitFixture(H2, "second\nbody"), commitFixture(H1, "first")] });
  if ((m = d.match(/^\/commit\/([0-9a-f]+)$/)) && method === "GET") return reply(200, commitFixture(m[1], "full message\n\nwith body"));
  if (/^\/commit\/[0-9a-f]+\/pullrequests$/.test(d)) return reply(200, { values: [parity.prs[7]] });
  if (/^\/commit\/[0-9a-f]+\/reports$/.test(d)) return reply(200, { values: [{ uuid: "{rep}", external_id: "lint", title: "Lint", result: "FAILED", links: { x: 1 } }] });
  if (/^\/commit\/[0-9a-f]+\/reports\/lint$/.test(d)) return reply(200, { uuid: "{rep}", external_id: "lint", title: "Lint", result: "FAILED", details: "3 problems" });
  if (/^\/commit\/[0-9a-f]+\/reports\/lint\/annotations$/.test(d)) return reply(200, { values: [{ external_id: "a1", path: "src/a.js", line: 4, summary: "unused", links: { x: 1 } }] });
  if (d === "/effective-default-reviewers") {
    return reply(200, { values: [{ reviewer_type: "repository", user: ALICE }, { reviewer_type: "project", user: ME }] });
  }
  // --- pipelines
  if (d === "/pipelines" && method === "GET") return reply(200, { values: [pipelineFixture(43, "COMPLETED", "FAILED"), pipelineFixture(42, "COMPLETED", "SUCCESSFUL")] });
  if (d === "/pipelines" && method === "POST") return reply(201, { ...pipelineFixture(44, "PENDING"), target: body.target });
  if (d === "/pipelines/42" || d === `/pipelines/${P1}`) return reply(200, pipelineFixture(42, "COMPLETED", "SUCCESSFUL"));
  if (/^\/pipelines\/[^/]+\/steps$/.test(d)) return reply(200, { values: [stepFixture(S1, "Test"), stepFixture(S2, "Build")] });
  if (d.endsWith(`/steps/${S1}`)) return reply(200, stepFixture(S1, "Test"));
  if (d.endsWith(`/steps/${S1}/log`)) return new Response(Array.from({ length: 200 }, (_, i) => `log line ${i}`).join("\n"), { status: 200 });
  if (d.endsWith(`/steps/${S1}/test_reports`)) return reply(200, { number_of_test_cases: 3, number_of_failed_tests: 1, links: { x: 1 } });
  if (d.endsWith(`/steps/${S2}/test_reports`)) return reply(404, { error: { message: "no reports" } });
  if (d.endsWith(`/steps/${S1}/test_reports/test_cases`)) return reply(200, { values: [{ uuid: "{tc1}", name: "adds", status: "PASSED" }, { uuid: "{tc2}", name: "subtracts", status: "FAILED" }] });
  // --- environments and deployments
  if (d === "/environments") return reply(200, { values: [{ uuid: ENV1, name: "Test", links: { x: 1 } }, { uuid: ENV2, name: "Production" }] });
  if (d === `/environments/${ENV1}`) return reply(200, { uuid: ENV1, name: "Test", latest_deployment: { uuid: DEP1 } });
  if (d === "/deployments") {
    return reply(200, {
      values: [
        { uuid: DEP1, state: { name: "COMPLETED" }, environment: { uuid: ENV1 } },
        { uuid: "{44444444-0000-0000-0000-0000000000d2}", state: { name: "IN_PROGRESS" }, environment: { uuid: ENV2 } },
        { uuid: "{55555555-0000-0000-0000-0000000000d3}", state: { name: "COMPLETED" }, environment: { uuid: ENV2 } },
      ],
    });
  }
  if (d === `/deployments/${DEP1}`) return reply(200, { uuid: DEP1, state: { name: "COMPLETED" }, environment: { uuid: ENV1 }, links: { x: 1 } });
  return undefined;
};

/**
 * Fake Bitbucket: logs every request, then answers the PR, comment, and resolve
 * endpoints from the in-memory state that reset() builds. Anything else is a 500
 * so an unexpected request fails loudly.
 * @param {string|URL} url - Request URL.
 * @param {RequestInit} [init] - Request options (method, JSON body).
 * @returns {Promise<Response>} the fake response.
 */
globalThis.fetch = async (url, init = {}) => {
  const { pathname } = new URL(url);
  const method = init.method || "GET";
  const isForm = init.body instanceof FormData;
  const body = isForm
    ? { form: [...init.body.entries()].map(([k, v]) => (typeof v === "string" ? [k, v] : [k, v.name, v.type, v.size])), content_type_header: init.headers?.["Content-Type"] ?? null }
    : init.body
      ? JSON.parse(init.body)
      : undefined;
  const query = new URL(url).search.slice(1);
  requests.push({ method, path: pathname, ...(query ? { query } : {}), ...(body !== undefined ? { body } : {}) });
  const parityHit = parityRoute(method, pathname, body);
  if (parityHit) return parityHit;
  if (pathname === "/2.0/repositories/acme/app" && method === "GET") return reply(200, { links: { html: { href: "https://bitbucket.org/acme/app" } } });
  let d;
  if ((d = pathname.match(/^\/2\.0\/repositories\/acme\/app\/downloads\/([^/]+)$/)) && method === "GET") {
    if (init.redirect !== "manual") return reply(500, { error: { message: "fake: existence check must not follow redirects" } });
    if (collisions > 0 || downloads.has(decodeURIComponent(d[1]))) {
      collisions = Math.max(0, collisions - 1);
      return new Response(null, { status: 302, headers: { location: "https://bbuseruploads.s3.amazonaws.com/x" } });
    }
    return reply(404, { type: "error", error: { message: "not found" } });
  }
  if (pathname === "/2.0/repositories/acme/app/downloads" && method === "POST") {
    for (const [, v] of init.body.entries()) downloads.add(v.name);
    return new Response(null, { status: 201 });
  }
  if (!PR_PREFIX.test(pathname)) return reply(500, { error: { message: `fake: unexpected ${method} ${pathname}` } });
  const p = pathname.replace(PR_PREFIX, "");
  let m;
  if ((m = p.match(/^\/(\d+)$/))) {
    const pr = prs[m[1]];
    if (method === "GET") return reply(200, pr);
    if (method === "PUT") {
      if (body.destination?.branch?.name === "missing") return reply(400, { error: { message: "destination: branch not found" } });
      if (body.title === "bad-reviewer") return reply(400, { error: { message: "reviewers: Malformed reviewers list" } });
      Object.assign(pr, body, { reviewers: body.reviewers.map(byRef) });
      if (body.description !== undefined) pr.summary = { raw: body.description };
      if (pr.id === 44) pr.close_source_branch = false;
      return reply(200, pr);
    }
  }
  if (p === "/42/comments" && method === "GET") return reply(200, { values: [1, 2, 3, 4].map((id) => comments[id]) });
  // PR 46: honors `sort` and `pagelen`, as Bitbucket does. Comment 3 is a separate root between two replies to 1.
  if (p === "/46/comments" && method === "GET") {
    const query = new URL(url).searchParams;
    const ids = query.get("sort") === "-created_on" ? [4, 3, 2, 1] : [1, 2, 3, 4];
    const size = Number(query.get("pagelen"));
    return reply(200, { values: ids.slice(0, size).map((id) => comments[id]), ...(ids.length > size ? { next: `${url}&page=2` } : {}) });
  }
  // PR 45: a listing that repeats comment 2, as a page boundary shifting under new comments could.
  if (p === "/45/comments" && method === "GET") return reply(200, { values: [1, 2, 2, 4].map((id) => comments[id]) });
  if ((m = p.match(/^\/42\/comments\/(\d+)$/))) {
    const c = comments[m[1]];
    if (method === "GET") return reply(200, c);
    if (method === "PUT") return m[1] === "99" ? reply(403, { error: { message: "forbidden" } }) : reply(200, { ...c, content: body.content });
  }
  if ((m = p.match(/^\/42\/comments\/(\d+)\/resolve$/))) {
    if (method === "POST") return m[1] === "5" ? reply(409, { error: { message: "already resolved" } }) : reply(200, { type: "comment_resolution", user: { display_name: "Me" } });
    if (method === "DELETE") return new Response(null, { status: 204 });
  }
  return reply(500, { error: { message: `fake: unhandled ${method} ${p}` } });
};

const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport);
const client = new Client({ name: "test-handlers", version: "0" });
await client.connect(clientTransport);

/**
 * Call a tool against fresh fake state; input-validation failures (thrown or
 * returned) come back as an isError result so every scenario reads the same.
 * @param {string} name - Tool name.
 * @param {object} args - Tool arguments.
 * @param {() => void} [setup] - Adjusts the fresh fake state before the call.
 * @returns {Promise<{ isError: boolean, text: string, json?: any, writes: Array<object> }>} the result,
 *   its parsed JSON (when it is JSON), and the non-GET requests the call sent.
 */
const call = async (name, args, setup) => {
  reset();
  setup?.();
  let result;
  try {
    result = await client.callTool({ name, arguments: args });
  } catch (e) {
    result = { isError: true, content: [{ type: "text", text: String(e?.message || e) }] };
  }
  const text = result.content?.[0]?.text ?? "";
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { isError: Boolean(result.isError), text, json, writes: requests.filter((r) => r.method !== "GET") };
};

let failures = 0;
/**
 * Record one assertion, printing ok/FAIL like test.mjs.
 * @param {string} name - What is being checked.
 * @param {unknown} actual - Observed value.
 * @param {unknown} expected - Expected value (compared as JSON).
 * @returns {void}
 */
const check = (name, actual, expected) => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) process.stdout.write(`  ok   ${name}\n`);
  else {
    failures++;
    process.stdout.write(`  FAIL ${name}\n       expected ${e}\n       got      ${a}\n`);
  }
};

const BASE = { workspace: "acme", repo: "app", pull_request_id: 42 };
const PR_PATH = "/2.0/repositories/acme/app/pullrequests/42";
const KEEP_REVIEWERS = [{ uuid: ALICE.uuid }, { uuid: BOB.uuid }];

process.stdout.write("update_pull_request:\n");
let r = await call("update_pull_request", { ...BASE, title: "New title" });
check("title-only edit sends title + echoed description + kept reviewers", r.writes, [
  { method: "PUT", path: PR_PATH, body: { title: "New title", description: "Old body", reviewers: KEEP_REVIEWERS } },
]);
check("…and reports only title as updated, with no warning", [r.json?.updated, r.json?.warning], [["title"], undefined]);
r = await call("update_pull_request", { ...BASE, add_reviewers: ["557058:carol"], remove_reviewers: ["557058:bob"], draft: true, destination_branch: "dev" });
check("reviewers/draft/destination edit sends the full requested body", r.writes[0]?.body, {
  title: "Old title",
  description: "Old body",
  reviewers: [{ uuid: ALICE.uuid }, { account_id: "557058:carol" }],
  draft: true,
  destination: { branch: { name: "dev" } },
});
r = await call("update_pull_request", { ...BASE });
check("an empty update is refused without a write", [r.isError, r.writes.length], [true, 0]);
r = await call("update_pull_request", { ...BASE, pull_request_id: 43, title: "x" });
check("a merged PR is refused without a write", [r.isError, r.writes.length, r.text.includes("MERGED")], [true, 0, true]);
r = await call("update_pull_request", { ...BASE, pull_request_id: 44, title: "x" });
check("tripwire flags a field the PUT reset (close_source_branch)", r.json?.unexpected_changes?.map((c) => c.field), ["close_source_branch"]);
check("…and says it can only be restored in the UI", r.json?.unexpected_changes?.[0]?.restore.includes("Bitbucket UI"), true);
r = await call("update_pull_request", { ...BASE, title: "bad-reviewer" });
check("a 400 about reviewers explains the usual causes", [r.isError, r.text.includes("A reviewer can't be the PR author")], [true, true]);
r = await call("update_pull_request", { ...BASE, repo: "code-reviewer", destination_branch: "missing" });
check("a 400 about something else doesn't (even in a repo named *reviewer*)", [r.isError, r.text.includes("A reviewer can't be")], [true, false]);
r = await call("update_pull_request", { ...BASE, workspace: "..", repo: "snippets", title: "x" });
check("a '..' workspace is rejected before any request", [r.isError, requests.length], [true, 0]);

process.stdout.write("update_pull_request_comment:\n");
r = await call("update_pull_request_comment", { ...BASE, comment_id: 1, content: "edited" });
check("sends only the new text", r.writes, [{ method: "PUT", path: `${PR_PATH}/comments/1`, body: { content: { raw: "edited" } } }]);
r = await call("update_pull_request_comment", { ...BASE, comment_id: 99, content: "edited" });
check("someone else's comment → 403 with an explanation", [r.isError, r.text.includes("your own comments")], [true, true]);
r = await call("update_pull_request_comment", { ...BASE, workspace: "..", repo: "snippets", comment_id: 5, content: "x" });
check("a '..' workspace is rejected before any request", [r.isError, requests.length], [true, 0]);

process.stdout.write("resolve_pull_request_comment:\n");
r = await call("resolve_pull_request_comment", { ...BASE, comment_id: 1, action: "resolve" });
check("resolves an open thread", [r.json?.result, r.writes], ["resolved", [{ method: "POST", path: `${PR_PATH}/comments/1/resolve` }]]);
r = await call("resolve_pull_request_comment", { ...BASE, comment_id: 3, action: "resolve" });
check("an already-resolved thread sends no write", [r.json?.result, r.writes.length], ["already resolved", 0]);
r = await call("resolve_pull_request_comment", { ...BASE, comment_id: 5, action: "resolve" });
check("a 409 (resolved concurrently) is reported as already resolved", [r.isError, r.json?.result], [false, "already resolved"]);
r = await call("resolve_pull_request_comment", { ...BASE, comment_id: 4, action: "resolve" });
check("a reply is refused without a write and names the root", [r.isError, r.writes.length, r.text.includes("comment_id 1")], [true, 0, true]);
r = await call("resolve_pull_request_comment", { ...BASE, comment_id: 3, action: "reopen" });
check("reopens a resolved thread", [r.json?.result, r.writes], ["reopened", [{ method: "DELETE", path: `${PR_PATH}/comments/3/resolve` }]]);
r = await call("resolve_pull_request_comment", { ...BASE, comment_id: 1, action: "reopen" });
check("reopening an open thread sends no write", [r.json?.result, r.writes.length], ["already open (nothing to reopen)", 0]);

process.stdout.write("get_pull_request_comments (threaded):\n");
r = await call("get_pull_request_comments", { ...BASE, threaded: true });
check("nests replies and keeps roots in order", r.json?.threads?.map((t) => [t.id, t.replies?.map((x) => x.id)]), [[1, [2]], [3, undefined]]);
check("nests a reply to a reply", r.json?.threads?.[0]?.replies?.[0]?.replies?.map((x) => x.id), [4]);
check("marks the resolved thread", r.json?.threads?.[1]?.resolved, true);
r = await call("get_pull_request_comments", { ...BASE, pull_request_id: 45, threaded: true });
check("a listing that repeats a comment id doesn't crash, and keeps it once", [r.isError, r.json?.threads?.[0]?.replies?.map((x) => x.id)], [false, [2]]);
check("…and the threaded count counts it once", r.json?.count, 3);
r = await call("get_pull_request_comments", { ...BASE, pull_request_id: 45 });
check("the flat view drops the repeat too, and counts it once", [r.json?.count, r.json?.comments?.map((c) => c.id)], [3, [1, 2, 4]]);

process.stdout.write("get_pull_request_comments (newest_first):\n");
r = await call("get_pull_request_comments", { ...BASE, pull_request_id: 46, limit: 2 });
check("by default the limit keeps the oldest", [r.json?.has_more, r.json?.comments?.map((c) => c.id)], [true, [1, 2]]);
r = await call("get_pull_request_comments", { ...BASE, pull_request_id: 46, limit: 2, newest_first: true });
check("newest_first makes the limit keep the newest", [r.json?.has_more, r.json?.comments?.map((c) => c.id)], [true, [4, 3]]);
r = await call("get_pull_request_comments", { ...BASE, pull_request_id: 46, newest_first: true, threaded: true });
check("threads come newest first, with replies still nested", r.json?.threads?.map((t) => [t.id, t.replies?.map((x) => [x.id, x.replies?.map((y) => y.id)])]), [[3, undefined], [1, [[2, [4]]]]]);
r = await call("get_pull_request_comments", { ...BASE, pull_request_id: 46, limit: 2, newest_first: true, threaded: true });
check("a reply whose parent was cut off says so, and so does the note", [r.json?.threads?.map((t) => [t.id, t.parent_not_fetched]), r.json?.note?.startsWith("Only the newest 2 comments")], [[[4, true], [3, undefined]], true]);

process.stdout.write("get_pull_request:\n");
r = await call("get_pull_request", { ...BASE });
check("reviewers carry display_name, account_id, and uuid", r.json?.reviewers, [
  { display_name: "Alice", account_id: ALICE.account_id, uuid: ALICE.uuid },
  { display_name: "Bob", account_id: BOB.account_id, uuid: BOB.uuid },
]);

process.stdout.write("upload_pull_request_image:\n");
const { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const dir = mkdtempSync(join(process.env.KIROCREW_SCRATCH || tmpdir(), "bbmcp-upload-"));
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const png = join(dir, "Login Page.png");
writeFileSync(png, PNG_BYTES);
writeFileSync(join(dir, "fake.png"), "not really a png");
writeFileSync(join(dir, "empty.png"), "");
writeFileSync(join(dir, "big.png"), Buffer.concat([PNG_BYTES, Buffer.alloc(10 * 1024 * 1024)]));
mkdirSync(join(dir, "folder.png"));
symlinkSync(png, join(dir, "link.png"));
const UP = { workspace: "acme", repo: "app" };
const NAME = /^\d{8}T\d{6}Z-[0-9a-f]{8}-Login-Page\.png$/;

r = await call("upload_pull_request_image", { ...UP, file_path: png });
const sent = r.writes[0];
check("sends exactly one write: a multipart POST to .../downloads", [r.writes.length, sent?.method, sent?.path], [1, "POST", "/2.0/repositories/acme/app/downloads"]);
check("…with one 'files' entry: the PNG under a unique name", [sent?.body?.form?.length, sent?.body?.form?.[0]?.[0], NAME.test(sent?.body?.form?.[0]?.[1]), sent?.body?.form?.[0]?.[2], sent?.body?.form?.[0]?.[3]], [1, "files", true, "image/png", PNG_BYTES.length]);
check("…leaving Content-Type to fetch (so the multipart boundary is set)", sent?.body?.content_type_header, null);
check("checks the name is free before uploading, and confirms after", requests.filter((q) => q.method === "GET" && q.path.includes("/downloads/")).length, 2);
check("returns the web URL and a ready-to-paste snippet", [r.isError, r.json?.url, r.json?.markdown], [false, `https://bitbucket.org/acme/app/downloads/${r.json?.filename}`, `![Login Page](https://bitbucket.org/acme/app/downloads/${r.json?.filename})`]);
check("…with no warning when the upload is confirmed", r.json?.warning, undefined);

r = await call("upload_pull_request_image", { ...UP, file_path: png, filename: "after fix.png" });
check("an explicit filename is sanitized and prefixed", /^\d{8}T\d{6}Z-[0-9a-f]{8}-after-fix\.png$/.test(r.json?.filename), true);
r = await call("upload_pull_request_image", { ...UP, file_path: png }, () => (collisions = 1));
check("a taken name is skipped for a fresh one (no overwrite)", [r.isError, r.writes.length, requests.filter((q) => q.method === "GET" && q.path.includes("/downloads/")).length], [false, 1, 3]);
r = await call("upload_pull_request_image", { ...UP, file_path: png }, () => (collisions = 3));
check("three taken names in a row → refused with no write", [r.isError, r.writes.length], [true, 0]);
r = await call("upload_pull_request_image", { ...UP, file_path: join(dir, "link.png") });
check("a symlink to an image is followed", [r.isError, r.writes.length], [false, 1]);

const refused = async (label, args, re) => {
  const res = await call("upload_pull_request_image", { ...UP, ...args });
  check(`${label} → refused before any request`, [res.isError, requests.length, re.test(res.text)], [true, 0, true]);
};
await refused("a relative path", { file_path: "Login Page.png" }, /absolute/);
await refused("a missing file", { file_path: join(dir, "nope.png") }, /No file/);
await refused("a directory", { file_path: join(dir, "folder.png") }, /not a regular file/);
await refused("an empty file", { file_path: join(dir, "empty.png") }, /empty/);
await refused("a file over 10 MiB", { file_path: join(dir, "big.png") }, /limit/);
await refused("a .png that isn't a PNG", { file_path: join(dir, "fake.png") }, /not a PNG, JPEG, GIF, or WebP/);
await refused("a filename whose extension disagrees with the contents", { file_path: png, filename: "shot.jpg" }, /contents are image\/png/);
await refused("a '..' workspace", { workspace: "..", file_path: png }, /slug/);
rmSync(dir, { recursive: true, force: true });

// ---------------------------------------------------------------------------
// Tools added for parity with the Atlassian MCP server's Bitbucket tools.
// ---------------------------------------------------------------------------
const W = REPO_ARGS;
const qs = (req) => new URLSearchParams(req?.query ?? "");
const firstGet = (suffix) => requests.find((q) => q.method === "GET" && q.path.endsWith(suffix));
const noRequest = (res) => [res.isError, requests.length];
const BARE_S1 = S1.slice(1, -1);
const ME_PATH = encodeURIComponent(ME.uuid);

process.stdout.write("get_repository / get_workspace / list_workspaces:\n");
r = await call("get_repository", W);
check("returns identifiers, project, main branch, and clone URLs", [r.json?.full_name, r.json?.slug, r.json?.project, r.json?.mainbranch, r.json?.clone_urls], [
  "acme/tools",
  "tools",
  { key: "P", name: "Proj" },
  "main",
  [{ name: "https", href: "https://bitbucket.org/acme/tools.git" }],
]);
r = await call("get_workspace", { workspace: "acme" });
check("returns slug, uuid, name, and URL", [r.json?.slug, r.json?.uuid, r.json?.is_private, r.json?.url], ["acme", "{w1}", true, "https://bitbucket.org/acme/"]);
r = await call("list_workspaces", {});
check("lists workspaces with the administrator flag", r.json?.workspaces, [
  { slug: "acme", name: "Acme", uuid: "{w1}", administrator: true },
  { slug: "other", name: "Other", uuid: "{w2}", administrator: false },
]);
r = await call("list_workspaces", { administrator: true });
check("administrator=true filters with q", qs(firstGet("/user/workspaces")).get("q"), "administrator=true");

process.stdout.write("get_branch / list_commits / get_commit / list_commit_pull_requests:\n");
r = await call("get_branch", { ...W, branch: "feature/x" });
check("encodes the slash in the branch name", firstGet("/refs/branches/feature%2Fx")?.path, `${T_PATH}/refs/branches/feature%2Fx`);
check("…and returns the head commit and its first message line", [r.json?.name, r.json?.target_hash, r.json?.head_message], ["feature/x", H2, "head"]);
r = await call("get_branch", { ...W, branch: ".." });
check("a '..' branch is refused before any request", noRequest(r), [true, 0]);
r = await call("list_commits", { ...W, include: "feature/x", exclude: "main" });
check("passes include and exclude", [qs(firstGet("/commits")).get("include"), qs(firstGet("/commits")).get("exclude")], ["feature/x", "main"]);
check("lists commits with a one-line message", [r.json?.count, r.json?.commits?.map((c) => [c.hash, c.message])], [2, [[H2, "second"], [H1, "first"]]]);
r = await call("list_commits", { ...W });
check("include and exclude are optional", [qs(firstGet("/commits")).has("include"), qs(firstGet("/commits")).has("exclude")], [false, false]);
r = await call("get_commit", { ...W, commit: "abc1234" });
check("returns the whole message, author, and parents", [r.json?.hash, r.json?.message, r.json?.author, r.json?.parents], ["abc1234", "full message\n\nwith body", "Ann", [H1]]);
r = await call("get_commit", { ...W, commit: "main" });
check("a branch name where a hash belongs is refused before any request", noRequest(r), [true, 0]);
r = await call("get_commit", { ...W, commit: "../x" });
check("a traversal as a commit is refused before any request", noRequest(r), [true, 0]);
r = await call("list_commit_pull_requests", { ...W, commit: H1 });
check("lists the PRs with their repository", r.json?.pull_requests?.map((p) => [p.id, p.repository]), [[7, "acme/tools"]]);

process.stdout.write("commit reports:\n");
r = await call("list_commit_reports", { ...W, commit: H1 });
check("lists reports without links", [r.json?.count, r.json?.reports], [1, [{ uuid: "{rep}", external_id: "lint", title: "Lint", result: "FAILED" }]]);
r = await call("get_commit_report", { ...W, commit: H1, report_id: "lint" });
check("gets one report by external id", [r.json?.title, r.json?.details], ["Lint", "3 problems"]);
r = await call("list_commit_report_annotations", { ...W, commit: H1, report_id: "lint" });
check("lists annotations without links", r.json?.annotations, [{ external_id: "a1", path: "src/a.js", line: 4, summary: "unused" }]);
r = await call("get_commit_report", { ...W, commit: H1, report_id: ".." });
check("a '..' report id is refused before any request", noRequest(r), [true, 0]);

process.stdout.write("get_default_reviewers / get_pull_request_mergeability / list_pull_request_tasks:\n");
r = await call("get_default_reviewers", { ...W });
check("lists reviewers with their type", r.json?.reviewers?.map((x) => [x.account_id, x.reviewer_type]), [[ALICE.account_id, "repository"], [ME.account_id, "project"]]);
check("…and doesn't call /user unless asked", requests.some((q) => q.path === "/2.0/user"), false);
r = await call("get_default_reviewers", { ...W, exclude_current_user: true });
check("exclude_current_user drops the authenticated user", r.json?.reviewers?.map((x) => x.account_id), [ALICE.account_id]);
r = await call("get_pull_request_mergeability", { ...W, pull_request_id: 7 });
check("reports the blocking checks only as blockers, without links", [r.json?.blocker_count, r.json?.blockers?.map((b) => b.check?.kind), r.json?.checks?.length, JSON.stringify(r.json).includes("links")], [1, ["minimum_approvals"], 3, false]);
check("…and sends no q by default, and no note", [firstGet("/mergeability/checks")?.query, r.json?.note], [undefined, undefined]);
check("…and sends no write", r.writes.length, 0);
r = await call("get_pull_request_mergeability", { ...W, pull_request_id: 7, exclude_git_check: true, exclude_max_commits_behind: true });
check("the exclusions become one BBQL q", qs(firstGet("/mergeability/checks")).get("q"), 'type!="git_mergeability_check" AND check.kind!="maximum_commits_behind"');
check("…and the result warns that no blockers proves less", r.json?.note?.includes("does not establish"), true);
r = await call("list_pull_request_tasks", { ...W, pull_request_id: 7 });
check("lists tasks with state, text, and anchor", r.json?.tasks?.map((t) => [t.id, t.state, t.content, t.comment_id]), [[11, "UNRESOLVED", "fix it", 3], [12, "RESOLVED", "done", undefined]]);

process.stdout.write("workspace-wide pull-request searches:\n");
r = await call("list_workspace_pull_requests", { workspace: "acme" });
check("merges the repos' PRs newest first", r.json?.pull_requests?.map((p) => [p.id, p.repository]), [[1, "acme/docs"], [8, "acme/tools"], [7, "acme/tools"]]);
check("…counts the repo it couldn't read", [r.json?.repos_scanned, r.json?.repos_skipped, r.json?.has_more], [2, 1, false]);
check("…asks for every state when none is given", qs(firstGet("/repositories/acme/tools/pullrequests")).getAll("state"), ["OPEN", "MERGED", "DECLINED", "SUPERSEDED"]);
r = await call("list_workspace_pull_requests", { workspace: "acme", state: "OPEN", reviewer_uuid: ME.uuid, title_contains: "PROJ-1", draft: false, limit: 2 });
check("passes the filters as one BBQL q to each repo", qs(firstGet("/tools/pullrequests")).get("q"), `reviewers.uuid="${ME.uuid}" AND title ~ "PROJ-1" AND draft=false`);
check("…with only the requested state", qs(firstGet("/tools/pullrequests")).getAll("state"), ["OPEN"]);
check("…and cuts to the limit, saying there is more", [r.json?.pull_requests?.length, r.json?.has_more], [2, true]);
r = await call("list_workspace_pull_requests", { workspace: "acme", author_uuid: "nope" });
check("a malformed UUID is refused before any request", noRequest(r), [true, 0]);
r = await call("list_my_pull_requests", { workspace: "acme" });
check("asks for the authenticated user's PRs in the workspace, OPEN by default", [firstGet(`/pullrequests/${ME_PATH}`)?.path, qs(firstGet(`/pullrequests/${ME_PATH}`)).get("state")], [`/2.0/workspaces/acme/pullrequests/${ME_PATH}`, "OPEN"]);
check("…and returns both when no draft filter", r.json?.pull_requests?.map((p) => p.id), [7, 9]);
r = await call("list_my_pull_requests", { workspace: "acme", draft: false });
check("draft=false drops drafts", r.json?.pull_requests?.map((p) => p.id), [7]);
r = await call("list_my_pull_requests", { workspace: "acme", draft: true });
check("draft=true keeps only drafts", r.json?.pull_requests?.map((p) => p.id), [9]);
r = await call("list_my_review_requests", { workspace: "acme", draft: true });
check("filters the repos' PRs to those where I am a reviewer", qs(firstGet("/tools/pullrequests")).get("q"), `reviewers.uuid="${ME.uuid}" AND draft=true`);
check("…OPEN by default", qs(firstGet("/tools/pullrequests")).getAll("state"), ["OPEN"]);

process.stdout.write("list_pull_requests (q):\n");
r = await call("list_pull_requests", { ...W, q: 'title ~ "PR"' });
check("passes q next to the default OPEN state", [qs(firstGet("/tools/pullrequests")).get("q"), qs(firstGet("/tools/pullrequests")).get("state"), r.json?.count], ['title ~ "PR"', "OPEN", 2]);
r = await call("list_pull_requests", { ...W });
check("sends no q when none is given", qs(firstGet("/tools/pullrequests")).has("q"), false);

process.stdout.write("pipelines:\n");
r = await call("list_pipelines", { ...W, ref_type: "branch", ref_name: "main", commit: H1, status: "FAILED", trigger_type: "PUSH" });
const pq = qs(firstGet("/pipelines"));
check("filters with Bitbucket's dotted query names, and sorts newest first", [pq.get("target.ref_type"), pq.get("target.ref_name"), pq.get("target.commit.hash"), pq.get("status"), pq.get("trigger_type"), pq.get("sort")], ["BRANCH", "main", H1, "FAILED", "PUSH", "-created_on"]);
check("…and summarises each run", r.json?.pipelines?.map((p) => [p.build_number, p.state, p.result, p.ref_name, p.commit]), [[43, "COMPLETED", "FAILED", "main", H1], [42, "COMPLETED", "SUCCESSFUL", "main", H1]]);
r = await call("get_pipeline", { ...W, pipeline: "42" });
check("a build number goes in the path as it is", [firstGet("/pipelines/42")?.path, r.json?.url], [`${T_PATH}/pipelines/42`, "https://bitbucket.org/acme/tools/pipelines/results/42"]);
r = await call("get_pipeline", { ...W, pipeline: P1.slice(1, -1) });
check("a bare UUID gets braces (encoded) in the path", requests.find((q) => q.path.includes("/pipelines/"))?.path, `${T_PATH}/pipelines/${encodeURIComponent(P1)}`);
for (const bad of ["../x", "42/steps", ""]) {
  r = await call("get_pipeline", { ...W, pipeline: bad });
  check(`pipeline "${bad}" is refused before any request`, noRequest(r), [true, 0]);
}
r = await call("list_pipeline_steps", { ...W, pipeline: "42" });
check("lists steps with state and result", r.json?.steps?.map((s) => [s.uuid, s.name, s.result]), [[S1, "Test", "FAILED"], [S2, "Build", "FAILED"]]);
r = await call("get_pipeline_step", { ...W, pipeline: "42", step: BARE_S1 });
check("gets a step by bare UUID", [r.json?.name, r.json?.duration_in_seconds, r.json?.image], ["Test", 12, "node:20"]);
r = await call("get_pipeline_step", { ...W, pipeline: "42", step: "nope" });
check("a malformed step UUID is refused before any request", noRequest(r), [true, 0]);
r = await call("get_pipeline_step_log", { ...W, pipeline: "42", step: S1 });
check("a short log comes back whole", [r.isError, r.text.startsWith("log line 0\n"), r.text.endsWith("log line 199")], [false, true, true]);
r = await call("get_pipeline_step_log", { ...W, pipeline: "42", step: S1, max_chars: 40 });
check("a long log comes back from its END, with a note", [r.text.includes("showing the last"), r.text.endsWith("log line 199"), r.text.includes("log line 0\n")], [true, true, false]);
r = await call("get_pipeline_step_test_report", { ...W, pipeline: "42", step: S1 });
check("returns the test summary without links", [r.json?.found, r.json?.report], [true, { number_of_test_cases: 3, number_of_failed_tests: 1 }]);
r = await call("get_pipeline_step_test_report", { ...W, pipeline: "42", step: S2 });
check("a step with no test report answers found=false (not an error)", [r.isError, r.json?.found], [false, false]);
r = await call("list_pipeline_step_test_cases", { ...W, pipeline: "42", step: S1 });
check("lists test cases", r.json?.test_cases?.map((t) => [t.name, t.status]), [["adds", "PASSED"], ["subtracts", "FAILED"]]);

process.stdout.write("environments and deployments:\n");
r = await call("list_environments", { ...W });
check("lists environments without links", r.json?.environments, [{ uuid: ENV1, name: "Test" }, { uuid: ENV2, name: "Production" }]);
r = await call("get_environment", { ...W, environment: ENV1.slice(1, -1) });
check("gets one environment by bare UUID, with its latest deployment", r.json?.latest_deployment, { uuid: DEP1 });
r = await call("list_deployments", { ...W });
check("lists every deployment when unfiltered", r.json?.count, 3);
r = await call("list_deployments", { ...W, environment: ENV2 });
check("filters by environment", r.json?.deployments?.map((d) => d.environment.uuid), [ENV2, ENV2]);
r = await call("list_deployments", { ...W, state: "completed" });
check("filters by state, ignoring case", r.json?.count, 2);
r = await call("list_deployments", { ...W, environment: ENV2, state: "COMPLETED", limit: 1 });
check("combines the filters and respects the limit", [r.json?.count, r.json?.deployments?.[0]?.uuid, r.json?.has_more], [1, "{55555555-0000-0000-0000-0000000000d3}", false]);
r = await call("get_deployment", { ...W, deployment: DEP1 });
check("gets one deployment without links", r.json, { uuid: DEP1, state: { name: "COMPLETED" }, environment: { uuid: ENV1 } });
r = await call("get_deployment", { ...W, deployment: "x/y" });
check("a malformed deployment UUID is refused before any request", noRequest(r), [true, 0]);

process.stdout.write("pull-request tasks:\n");
r = await call("create_pull_request_task", { ...W, pull_request_id: 7, content: "do it", comment_id: 3 });
check("creates a task anchored to a comment", r.writes, [{ method: "POST", path: `${T_PATH}/pullrequests/7/tasks`, body: { content: { raw: "do it" }, comment: { id: 3 } } }]);
check("…and returns it", [r.json?.id, r.json?.state, r.json?.content, r.json?.comment_id], [13, "UNRESOLVED", "do it", 3]);
r = await call("create_pull_request_task", { ...W, pull_request_id: 7, content: "do it" });
check("without a comment id sends only the text", r.writes[0]?.body, { content: { raw: "do it" } });
r = await call("create_pull_request_task", { ...W, pull_request_id: 7, content: "" });
check("empty text is refused before any request", noRequest(r), [true, 0]);
r = await call("set_pull_request_task_state", { ...W, pull_request_id: 7, task_id: 11, state: "RESOLVED" });
check("resolving an open task sends only the state", r.writes, [{ method: "PUT", path: `${T_PATH}/pullrequests/7/tasks/11`, body: { state: "RESOLVED" } }]);
check("…and reports it resolved", [r.json?.result, r.json?.task?.state], ["resolved", "RESOLVED"]);
r = await call("set_pull_request_task_state", { ...W, pull_request_id: 7, task_id: 12, state: "RESOLVED" });
check("setting the state a task already has sends no write", [r.json?.result, r.writes.length], ["already RESOLVED", 0]);
r = await call("set_pull_request_task_state", { ...W, pull_request_id: 7, task_id: 12, state: "UNRESOLVED" });
check("reopening a resolved task", [r.json?.result, r.writes[0]?.body], ["reopened", { state: "UNRESOLVED" }]);
r = await call("set_pull_request_task_state", { ...W, pull_request_id: 7, task_id: 99, state: "RESOLVED" });
check("an unknown task errors without a write", [r.isError, r.writes.length], [true, 0]);
r = await call("set_pull_request_task_state", { ...W, pull_request_id: 7, task_id: 11, state: "DONE" });
check("a state outside RESOLVED/UNRESOLVED is refused before any request", noRequest(r), [true, 0]);

process.stdout.write("create_branch:\n");
r = await call("create_branch", { ...W, name: "feature/new", target: H1 });
check("a full hash is used as it is, with no lookups", [requests.filter((q) => q.method === "GET").length, r.writes], [0, [{ method: "POST", path: `${T_PATH}/refs/branches`, body: { name: "feature/new", target: { hash: H1 } } }]]);
r = await call("create_branch", { ...W, name: "feature/new", target: "dev" });
check("a branch name is resolved to its head commit", [r.writes[0]?.body, r.json?.base_commit, r.json?.created_from], [{ name: "feature/new", target: { hash: H2 } }, H2, "dev"]);
r = await call("create_branch", { ...W, name: "hotfix", target: "v1" });
check("a tag name is tried after the branch lookup 404s", [requests.filter((q) => q.method === "GET").map((q) => q.path.split("/refs/")[1]), r.writes[0]?.body?.target?.hash], [["branches/v1", "tags/v1"], H2]);
r = await call("create_branch", { ...W, name: "hotfix", target: "abcd123" });
check("a short hex string that is no ref is passed on as a hash", r.writes[0]?.body?.target?.hash, "abcd123");
r = await call("create_branch", { ...W, name: "hotfix", target: "nope" });
check("an unknown target is refused without a write", [r.isError, r.writes.length, r.text.includes("not a branch, tag, or commit")], [true, 0, true]);
r = await call("create_branch", { ...W, name: "..", target: H1 });
check("a '..' branch name is refused before any request", noRequest(r), [true, 0]);

process.stdout.write("create_commit:\n");
r = await call("create_commit", { ...W, message: "msg", branch: "feature/x", files: { "src/a.js": "const a = 1;\n", "b.txt": "y" } });
check("sends one multipart POST to .../src with message, branch, and one text field per file", r.writes, [
  {
    method: "POST",
    path: `${T_PATH}/src`,
    body: { form: [["message", "msg"], ["branch", "feature/x"], ["src/a.js", "const a = 1;\n"], ["b.txt", "y"]], content_type_header: null },
  },
]);
check("…and reads the branch back for the new head", [r.json?.commit, r.json?.files], [H2, ["src/a.js", "b.txt"]]);
r = await call("create_commit", { ...W, message: "msg", branch: "feature/x", files: { "a.txt": "a" }, parents: [H1] });
check("a parent goes in after the branch", r.writes[0]?.body?.form?.map((f) => f[0]), ["message", "branch", "parents", "a.txt"]);
r = await call("create_commit", { ...W, message: "msg", branch: "brand-new", files: { "a.txt": "a" } });
check("a failed read-back still reports the accepted commit, with a note", [r.isError, r.writes.length, r.json?.commit, typeof r.json?.note], [false, 1, undefined, "string"]);
for (const [label, files] of [["a '..' path", { "../a.txt": "a" }], ["a root-level `files` name", { files: "a" }], ["a root-level `author` name", { author: "x" }], ["a root-level `message` name", { message: "x" }], ["an absolute path", { "/a.txt": "a" }], ["no files", {}]]) {
  r = await call("create_commit", { ...W, message: "msg", branch: "feature/x", files });
  check(`${label} is refused without a write`, [r.isError, r.writes.length], [true, 0]);
}
r = await call("create_commit", { ...W, message: "msg", branch: "feature/x", files: { "big.txt": "x".repeat(5 * 1024 * 1024 + 1) } });
check("over 5 MiB is refused without a write", [r.isError, r.writes.length], [true, 0]);
r = await call("create_commit", { ...W, message: "msg", files: { "a.txt": "a" } });
check("a missing branch is refused before any request", noRequest(r), [true, 0]);
r = await call("create_commit", { ...W, message: "msg", branch: "feature/x", files: { "a.txt": "a" }, parents: ["main"] });
check("a parent that isn't a hash is refused before any request", noRequest(r), [true, 0]);

process.stdout.write("run_pipeline:\n");
r = await call("run_pipeline", { ...W, ref_type: "branch", ref_name: "feature/x" });
check("runs the default pipeline of a branch", r.writes, [{ method: "POST", path: `${T_PATH}/pipelines`, body: { target: { type: "pipeline_ref_target", ref_type: "branch", ref_name: "feature/x" } } }]);
check("…and returns the run with its URL", [r.json?.build_number, r.json?.state, r.json?.url], [44, "PENDING", "https://bitbucket.org/acme/tools/pipelines/results/44"]);
r = await call("run_pipeline", { ...W, ref_type: "tag", ref_name: "v1", commit: H1, selector_type: "custom", selector_pattern: "deploy-staging", variables: [{ key: "ENV", value: "staging" }, { key: "TOKEN", value: "s3cret", secured: true }] });
check("pins the commit, names a custom pipeline, and passes variables", r.writes[0]?.body, {
  target: { type: "pipeline_ref_target", ref_type: "tag", ref_name: "v1", commit: { type: "commit", hash: H1 }, selector: { type: "custom", pattern: "deploy-staging" } },
  variables: [{ key: "ENV", value: "staging" }, { key: "TOKEN", value: "s3cret", secured: true }],
});
check("…and never echoes a variable value back", r.text.includes("s3cret"), false);
r = await call("run_pipeline", { ...W, ref_type: "branch", ref_name: "feature/x", selector_type: "custom" });
check("a custom selector without a pattern is refused without a write", [r.isError, r.writes.length], [true, 0]);
r = await call("run_pipeline", { ...W, ref_type: "branch", ref_name: "feature/x", selector_pattern: "x" });
check("a pattern without a selector type is refused without a write", [r.isError, r.writes.length], [true, 0]);
r = await call("run_pipeline", { ...W, ref_type: "branch", ref_name: "feature/x", commit: "main" });
check("a commit that isn't a hash is refused before any request", noRequest(r), [true, 0]);
r = await call("run_pipeline", { ...W, ref_type: "bookmark", ref_name: "feature/x" });
check("a ref type other than branch/tag is refused before any request", noRequest(r), [true, 0]);
r = await call("run_pipeline", { ...W, ref_type: "branch", ref_name: "feature/x", variables: Array.from({ length: 51 }, (_, i) => ({ key: `V${i}`, value: "x" })) });
check("51 variables are refused before any request", noRequest(r), [true, 0]);

process.stdout.write("env, release and protected branches (no request of any kind is made):\n");
const REFUSED_BRANCHES = ["main", "master", "mainline", "dev", "develop", "stage", "staging", "prod", "qa", "preview-a1", "release/1.0", "release/x/y", "refs/heads/main", "Main", "PROD", "Refs/Heads/Release/2.0"];
const refusedWithNoFetch = (res) => [res.isError, requests.length, res.text.includes("Agents may not write to env, release or protected branches"), res.text.includes("only by pull request")];
for (const b of REFUSED_BRANCHES) {
  r = await call("create_commit", { ...W, message: "msg", branch: b, files: { "a.txt": "a" } });
  check(`create_commit onto ${b} is refused, with no fetch`, refusedWithNoFetch(r), [true, 0, true, true]);
  r = await call("create_branch", { ...W, name: b, target: H1 });
  check(`create_branch named ${b} is refused, with no fetch`, refusedWithNoFetch(r), [true, 0, true, true]);
  r = await call("create_branch", { ...W, name: b, target: "dev" });
  check(`create_branch named ${b} from a branch target does not even look the target up`, refusedWithNoFetch(r), [true, 0, true, true]);
  r = await call("run_pipeline", { ...W, ref_type: "branch", ref_name: b });
  check(`run_pipeline on branch ${b} is refused, with no fetch`, refusedWithNoFetch(r), [true, 0, true, true]);
  r = await call("run_pipeline", { ...W, ref_type: "branch", ref_name: b, commit: H1, selector_type: "custom", selector_pattern: "deploy" });
  check(`run_pipeline on branch ${b} pinned to a commit is refused, with no fetch`, refusedWithNoFetch(r), [true, 0, true, true]);
}
for (const b of ["feature/dev-tools", "PROJ-123-release-notes", "preview-a1-fix", "preview-a1-fix/x", "release", "hotfix/main"]) {
  r = await call("create_commit", { ...W, message: "msg", branch: b, files: { "a.txt": "a" } });
  check(`create_commit onto the look-alike ${b} goes ahead`, [r.isError, r.writes.length, r.writes[0]?.body?.form?.[1]], [false, 1, ["branch", b]]);
  r = await call("create_branch", { ...W, name: b, target: H1 });
  check(`create_branch named the look-alike ${b} goes ahead`, [r.isError, r.writes[0]?.body?.name], [false, b]);
  r = await call("run_pipeline", { ...W, ref_type: "branch", ref_name: b });
  check(`run_pipeline on the look-alike branch ${b} goes ahead`, [r.isError, r.writes[0]?.body?.target?.ref_name], [false, b]);
}
r = await call("run_pipeline", { ...W, ref_type: "tag", ref_name: "release/1.0" });
check("a tag target is judged as a tag, not as a branch name", [r.isError, r.writes.length], [false, 1]);

process.stdout.write("create_pull_request_comment (pending):\n");
r = await call("create_pull_request_comment", { workspace: "acme", repo: "app", pull_request_id: 42, content: "hi", pending: true });
check("a pending comment adds only pending: true", [r.writes[0]?.body, r.json?.pending], [{ content: { raw: "hi" }, pending: true }, true]);
r = await call("create_pull_request_comment", { workspace: "acme", repo: "app", pull_request_id: 42, content: "hi" });
check("without it the body is unchanged", [r.writes[0]?.body, r.json?.pending], [{ content: { raw: "hi" } }, undefined]);

await client.close();
if (failures) {
  process.stderr.write(`\n${failures} handler test(s) FAILED.\n`);
  process.exit(1);
}
process.stdout.write("\nAll handler tests passed.\n");
