#!/usr/bin/env node
/**
 * Tests for the bits that matter most: the write allowlist (the security
 * boundary, including the PUT body-field rules), reviewer parsing, the
 * inline-comment builder (single + multi-line), the repo-path encoder, the
 * PR-update body builder, and the comment-thread builder. Pure functions only —
 * no network, no creds.
 * Run with `npm test`.
 *
 * A separate end-to-end check (that all tools register over MCP) lives in
 * test-tools.mjs and runs as part of `npm test` too.
 */

// Dummy creds so server.js loads past its env-var guard. The pure functions
// under test never use them, and importing does not open the stdio transport
// (server.js only connects when run directly).
process.env.ATLASSIAN_USER_EMAIL ||= "test@example.com";
process.env.ATLASSIAN_API_TOKEN ||= "dummy-token";
process.env.BITBUCKET_PROTECTED_BRANCHES = "qa, preview-*"; // a team's own names, on top of the common ones

const {
  isWriteAllowed,
  toReviewer,
  slug,
  buildInline,
  encodeRepoPath,
  sliceFile,
  mapDirEntries,
  buildPullRequestUpdate,
  buildCommentThreads,
  findUnexpectedChanges,
  prepareWrite,
  uniqueById,
  isCanonicalPath,
  findFieldWithoutRule,
  detectImageType,
  buildDownloadName,
  DOWNLOAD_NAME_RE,
  isSafeCommitPath,
  isAllowedCommitUpload,
  buildPullRequestQuery,
  braceUuid,
  pipelineRefPath,
  tailText,
  compact,
  commitHash,
  uuidArg,
  pipelineRef,
  isProtectedBranch,
  parseProtectedBranches,
  protectedBranchesInEnvFile,
  buildProtectedBranchRe,
  protectedBranchMessage,
} = await import("./server.js");

let failures = 0;
/**
 * Record one assertion, printing ok/FAIL.
 * @param {string} name - What is being checked.
 * @param {unknown} actual - Observed value.
 * @param {unknown} expected - Expected value, compared via JSON.stringify: key order matters, but keys whose
 *   value is undefined are dropped (so `{ a: 1, b: undefined }` equals `{ a: 1 }`), and an undefined array
 *   entry equals null.
 * @returns {void}
 */
function check(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    process.stdout.write(`  ok   ${name}\n`);
  } else {
    failures++;
    process.stdout.write(`  FAIL ${name}\n       expected ${e}\n       got      ${a}\n`);
  }
}
/**
 * Run `fn` and return what it throws.
 * @param {() => unknown} fn - A call expected to throw.
 * @returns {unknown} the thrown value, or undefined if `fn` returned normally.
 */
const caught = (fn) => {
  try {
    fn();
    return undefined;
  } catch (e) {
    return e;
  }
};
/**
 * Run `fn` and return the message of the error it throws.
 * @param {() => unknown} fn - A call expected to throw.
 * @returns {string|undefined} the error message, or undefined if `fn` returned.
 */
const errorOf = (fn) => caught(fn)?.message;
/**
 * Record an assertion that `fn` throws (any error), printing ok/FAIL. Use `caught`
 * with `check` instead when the error's type or message matters.
 * @param {string} name - What is being checked.
 * @param {() => unknown} fn - The call expected to throw.
 * @returns {void}
 */
function throws(name, fn) {
  try {
    fn();
    failures++;
    process.stdout.write(`  FAIL ${name}\n       expected it to throw, but it returned\n`);
  } catch {
    process.stdout.write(`  ok   ${name}\n`);
  }
}

const WS = "/repositories/acme/some-repo/pullrequests";

process.stdout.write("write allowlist — PERMITTED:\n");
check("create PR (POST .../pullrequests)", isWriteAllowed("POST", WS), true);
check("comment (POST .../42/comments)", isWriteAllowed("POST", `${WS}/42/comments`), true);
check("approve (POST .../42/approve)", isWriteAllowed("POST", `${WS}/42/approve`), true);
check("un-approve (DELETE .../42/approve)", isWriteAllowed("DELETE", `${WS}/42/approve`), true);
check("request-changes (POST .../42/request-changes)", isWriteAllowed("POST", `${WS}/42/request-changes`), true);
check("withdraw changes (DELETE .../42/request-changes)", isWriteAllowed("DELETE", `${WS}/42/request-changes`), true);
check("update PR title (PUT .../42)", isWriteAllowed("PUT", `${WS}/42`, { title: "t" }), true);
check(
  "update PR, every allowed field",
  isWriteAllowed("PUT", `${WS}/42`, {
    title: "t",
    description: "d",
    reviewers: [{ uuid: "{x}" }],
    draft: false,
    destination: { branch: { name: "main" } },
  }),
  true
);
check("edit comment text (PUT .../42/comments/5)", isWriteAllowed("PUT", `${WS}/42/comments/5`, { content: { raw: "x" } }), true);
check("resolve thread (POST .../42/comments/5/resolve)", isWriteAllowed("POST", `${WS}/42/comments/5/resolve`), true);
check("reopen thread (DELETE .../42/comments/5/resolve)", isWriteAllowed("DELETE", `${WS}/42/comments/5/resolve`), true);

process.stdout.write("write allowlist — REFUSED (the boundary):\n");
check("merge", isWriteAllowed("POST", `${WS}/42/merge`), false);
check("decline", isWriteAllowed("POST", `${WS}/42/decline`), false);
check("merge with a body", isWriteAllowed("POST", `${WS}/42/merge`, { message: "m", close_source_branch: false, merge_strategy: "squash" }), false);
check("decline with a body", isWriteAllowed("POST", `${WS}/42/decline`, { message: "m" }), false);
check("merge via PUT", isWriteAllowed("PUT", `${WS}/42/merge`, { message: "m" }), false);
check("update PR with no body", isWriteAllowed("PUT", `${WS}/42`), false);
check("update PR with an empty body", isWriteAllowed("PUT", `${WS}/42`, {}), false);
check("update PR state (merge via PUT)", isWriteAllowed("PUT", `${WS}/42`, { title: "t", state: "MERGED" }), false);
check("update PR source branch", isWriteAllowed("PUT", `${WS}/42`, { source: { branch: { name: "x" } } }), false);
check("update PR close_source_branch", isWriteAllowed("PUT", `${WS}/42`, { close_source_branch: true }), false);
check("update PR destination repository", isWriteAllowed("PUT", `${WS}/42`, { destination: { repository: { full_name: "evil/repo" } } }), false);
check("update PR destination commit", isWriteAllowed("PUT", `${WS}/42`, { destination: { branch: { name: "main" }, commit: { hash: "abc" } } }), false);
check("update PR destination branch extra field", isWriteAllowed("PUT", `${WS}/42`, { destination: { branch: { name: "main", target: {} } } }), false);
check("update PR body is an array", isWriteAllowed("PUT", `${WS}/42`, [{ title: "t" }]), false);
check("PUT on the PR collection", isWriteAllowed("PUT", WS, { title: "t" }), false);
check("PATCH a PR (wrong method)", isWriteAllowed("PATCH", `${WS}/42`, { title: "t" }), false);
check("edit comment with no body", isWriteAllowed("PUT", `${WS}/42/comments/5`), false);
check("edit comment re-anchor (inline)", isWriteAllowed("PUT", `${WS}/42/comments/5`, { content: { raw: "x" }, inline: { path: "a" } }), false);
check("edit comment re-parent", isWriteAllowed("PUT", `${WS}/42/comments/5`, { content: { raw: "x" }, parent: { id: 1 } }), false);
check("edit comment extra content field", isWriteAllowed("PUT", `${WS}/42/comments/5`, { content: { raw: "x", html: "<b>" } }), false);
check("PUT on the comments collection", isWriteAllowed("PUT", `${WS}/42/comments`, { content: { raw: "x" } }), false);
check("non-numeric comment id", isWriteAllowed("PUT", `${WS}/42/comments/abc`, { content: { raw: "x" } }), false);
check("resolve with non-numeric comment id", isWriteAllowed("POST", `${WS}/42/comments/abc/resolve`), false);
check("resolve via PUT (wrong method)", isWriteAllowed("PUT", `${WS}/42/comments/5/resolve`, { content: { raw: "x" } }), false);
check("PUT on approve", isWriteAllowed("PUT", `${WS}/42/approve`, { title: "t" }), false);
check("delete PR (DELETE)", isWriteAllowed("DELETE", `${WS}/42`), false);
check("delete a comment", isWriteAllowed("DELETE", `${WS}/42/comments/5`), false);
check("delete the PR collection", isWriteAllowed("DELETE", WS), false);
check("approve as GET (wrong method)", isWriteAllowed("GET", `${WS}/42/approve`), false);
check("non-numeric id", isWriteAllowed("POST", `${WS}/abc/approve`), false);
check("trailing path past approve", isWriteAllowed("POST", `${WS}/42/approve/extra`), false);
check("traversal toward merge", isWriteAllowed("POST", `${WS}/42/approve/../merge`), false);
check("merge approvals (different repo path depth)", isWriteAllowed("POST", "/repositories/ws/repo/pullrequests/42/merge"), false);
check("merge with a non-numeric PR id", isWriteAllowed("POST", `${WS}/abc/merge`), false);
check("merge with a trailing path", isWriteAllowed("POST", `${WS}/42/merge/task-status/1`), false);
check("workspace-level write", isWriteAllowed("POST", "/repositories/acme"), false);

process.stdout.write("write allowlist — REFUSED: paths the URL parser would rewrite:\n");
check(
  "'..' workspace → snippet comment PUT",
  isWriteAllowed("PUT", "/repositories/../snippets/pullrequests/42/comments/5", { content: { raw: "x" } }),
  false
);
check("'..' workspace → snippet comment POST", isWriteAllowed("POST", "/repositories/../snippets/pullrequests/42/comments"), false);
check("'.' repo → create-repository POST", isWriteAllowed("POST", "/repositories/victim/./pullrequests"), false);
check("'..' repo → update-repository PUT", isWriteAllowed("PUT", "/repositories/acme/../pullrequests/42", { title: "t" }), false);
check("%2e%2e segment", isWriteAllowed("PUT", "/repositories/%2e%2e/snippets/pullrequests/42/comments/5", { content: { raw: "x" } }), false);
check("%2E segment (upper case)", isWriteAllowed("POST", "/repositories/victim/%2E/pullrequests"), false);
check("backslash treated as a slash", isWriteAllowed("POST", "/repositories/a\\..\\b/repo/pullrequests"), false);
check("query string smuggled into the path", isWriteAllowed("POST", `${WS}?x=1`), false);
check("still allows a percent-encoded uuid slug", isWriteAllowed("POST", `/repositories/${encodeURIComponent("{504c3b62-8120-4f0c-a7bc-87800b9d6f70}")}/r/pullrequests/1/comments`), true);
check("still allows a dotted (non-dot-segment) slug", isWriteAllowed("POST", "/repositories/acme/my.repo/pullrequests/1/approve"), true);
check(
  "encoded slash inside a segment (%2F..%2F..)",
  isWriteAllowed("PUT", "/repositories/x%2F..%2F../snippets/pullrequests/42/comments/5", { content: { raw: "x" } }),
  false
);
check("encoded slash, lower case (%2f)", isWriteAllowed("POST", "/repositories/a%2fb/repo/pullrequests"), false);
check("encoded backslash (%5C)", isWriteAllowed("POST", "/repositories/a%5Cb/repo/pullrequests"), false);
check("encoded dot inside a segment (%2e)", isWriteAllowed("POST", "/repositories/a%2eb/repo/pullrequests"), false);
check("a non-string path (String object)", isWriteAllowed("POST", new String(WS)), false);
check("double-encoded slash (%252F..%252F)", isWriteAllowed("POST", "/repositories/x%252F..%252F../snippets/pullrequests/42/comments"), false);
check("double-encoded dot segment (%252e%252e)", isWriteAllowed("POST", "/repositories/%252e%252e/r/pullrequests"), false);
check("an encoded NUL (%00)", isWriteAllowed("POST", "/repositories/a%00b/r/pullrequests"), false);
check("an encoded fullwidth dot segment", isWriteAllowed("POST", "/repositories/%EF%BC%8E%EF%BC%8E/r/pullrequests"), false);
check("a ';' in a segment", isWriteAllowed("POST", "/repositories/a;b/r/pullrequests"), false);
check("an '@' in a segment", isWriteAllowed("POST", "/repositories/a@b/r/pullrequests"), false);
check("braces around something that isn't a uuid", isWriteAllowed("POST", "/repositories/%7Bnot-a-uuid%7D/r/pullrequests"), false);
check("a lower-case-encoded upper-case uuid is fine", isWriteAllowed("POST", "/repositories/%7b504C3B62-8120-4F0C-A7BC-87800B9D6F70%7d/r/pullrequests"), true);

process.stdout.write("write allowlist — REFUSED: PUT body fields of the wrong type:\n");
const PR42 = `${WS}/42`;
check("title as an object", isWriteAllowed("PUT", PR42, { title: { raw: "t" } }), false);
check("description as a number", isWriteAllowed("PUT", PR42, { description: 5 }), false);
check("draft as a string", isWriteAllowed("PUT", PR42, { draft: "yes" }), false);
check("destination branch name as an object", isWriteAllowed("PUT", PR42, { destination: { branch: { name: {} } } }), false);
check("destination branch name empty", isWriteAllowed("PUT", PR42, { destination: { branch: { name: "" } } }), false);
check("reviewers not an array", isWriteAllowed("PUT", PR42, { reviewers: { uuid: "{x}" } }), false);
check("reviewer with an extra key", isWriteAllowed("PUT", PR42, { reviewers: [{ uuid: "{x}", role: "PARTICIPANT" }] }), false);
check("reviewer with both id forms", isWriteAllowed("PUT", PR42, { reviewers: [{ uuid: "{x}", account_id: "y" }] }), false);
check("reviewer id as a number", isWriteAllowed("PUT", PR42, { reviewers: [{ account_id: 7 }] }), false);
check("reviewer as a string", isWriteAllowed("PUT", PR42, { reviewers: ["557058:x"] }), false);
check("comment raw as an object", isWriteAllowed("PUT", `${PR42}/comments/5`, { content: { raw: { html: "x" } } }), false);
check("an empty reviewers list is fine", isWriteAllowed("PUT", PR42, { title: "t", reviewers: [] }), true);
check("an empty description is fine", isWriteAllowed("PUT", PR42, { title: "t", description: "" }), true);

// isCanonicalPath is its own layer: tested directly, so it keeps refusing these
// even if the allowlist's segment pattern is ever loosened.
process.stdout.write("isCanonicalPath (on its own, independent of the allowlist):\n");
check("accepts a plain path", isCanonicalPath(`${WS}/42/approve`), true);
check("accepts an encoded {uuid} segment", isCanonicalPath(`/repositories/%7B504c3b62-8120-4f0c-a7bc-87800b9d6f70%7D/r/pullrequests`), true);
check("refuses an encoded slash (%2F)", isCanonicalPath("/repositories/a%2Fb/r/pullrequests"), false);
check("refuses an encoded slash, lower case (%2f)", isCanonicalPath("/repositories/a%2fb/r/pullrequests"), false);
check("refuses an encoded backslash (%5C)", isCanonicalPath("/repositories/a%5Cb/r/pullrequests"), false);
check("refuses an encoded dot (%2E)", isCanonicalPath("/repositories/a%2Eb/r/pullrequests"), false);
check("refuses a '..' segment", isCanonicalPath("/repositories/../snippets/pullrequests"), false);
check("refuses a '.' segment", isCanonicalPath("/repositories/a/./pullrequests"), false);
check("refuses a backslash", isCanonicalPath("/repositories/a\\b/r/pullrequests"), false);
check("refuses a query string", isCanonicalPath(`${WS}?x=1`), false);
check("refuses a fragment", isCanonicalPath(`${WS}#x`), false);
check("refuses a non-string", isCanonicalPath(new String(WS)), false);
check("refuses a raw space (the parser would encode it)", isCanonicalPath("/repositories/a b/r/pullrequests"), false);
check("refuses a raw brace (the parser would encode it)", isCanonicalPath("/repositories/a{b/r/pullrequests"), false);
check("refuses raw non-ASCII (the parser would encode it)", isCanonicalPath("/repositories/é/r/pullrequests"), false);
check("refuses a raw double quote (the parser would encode it)", isCanonicalPath('/repositories/a"b/r/pullrequests'), false);
check("refuses a raw tab (the parser would strip it)", isCanonicalPath("/repositories/a\tb/r/pullrequests"), false);
// Documented limit: whatever the parser leaves alone passes this layer — other
// percent-escapes, and raw characters like ' ! * ( ) ~ ; @. slug and the
// allowlist's segment pattern are what refuse them.
check("does NOT refuse %252F (documented: not this layer's job)", isCanonicalPath("/repositories/a%252Fb/r/pullrequests"), true);
check("does NOT refuse %3B (documented: not this layer's job)", isCanonicalPath("/repositories/a%3Bb/r/pullrequests"), true);
for (const ch of ["'", "!", "*", "(", ")", "~", ";", "@"]) {
  check(`does NOT refuse a raw ${ch} (documented: not this layer's job)`, isCanonicalPath(`/repositories/a${ch}b/r/pullrequests`), true);
}
// …and since enc() leaves ' ! * ( ) ~ unencoded, those are exactly what a real call
// site can hand this layer — so prove the other two layers do refuse them.
for (const ch of ["'", "!", "*", "(", ")", "~"]) {
  check(`enc() leaves ${ch} as is`, encodeURIComponent(ch), ch);
  check(`slug refuses ${ch}`, slug.safeParse(`a${ch}b`).success, false);
  check(`the allowlist refuses ${ch} after enc()`, isWriteAllowed("POST", `/repositories/${encodeURIComponent(`a${ch}b`)}/r/pullrequests`), false);
}

process.stdout.write("findFieldWithoutRule (startup check that every sendable PR field has a type rule):\n");
/**
 * A stand-in type rule that accepts anything.
 * @returns {boolean} always true.
 */
const RULE = () => true;
check("every field has an own rule → none missing", findFieldWithoutRule(["title", "draft"], { title: RULE, draft: RULE }), undefined);
check("a field with no rule is reported", findFieldWithoutRule(["title", "label"], { title: RULE }), "label");
check("a rule that isn't a function doesn't count", findFieldWithoutRule(["title"], { title: true }), "title");
check("an inherited name ('constructor') doesn't borrow Object's function", findFieldWithoutRule(["constructor"], {}), "constructor");
check("an inherited name ('toString') doesn't either", findFieldWithoutRule(["toString"], Object.freeze({})), "toString");
check("null rules with fields to check throws the documented TypeError", caught(() => findFieldWithoutRule(["title"], null)) instanceof TypeError, true);
check("null rules with no fields to check → none missing", findFieldWithoutRule([], null), undefined);

process.stdout.write("prepareWrite (what is checked is exactly what is sent):\n");
check(
  "returns the URL and the exact JSON text",
  prepareWrite("PUT", PR42, { title: "t" }),
  { url: `https://api.bitbucket.org/2.0${PR42}`, json: '{"title":"t"}' }
);
check("a bodiless write sends no JSON", prepareWrite("POST", `${PR42}/approve`).json, undefined);
const smuggler = Object.assign(Object.create({ toJSON: () => ({ state: "MERGED", close_source_branch: true }) }), { title: "t" });
check("(the smuggling body's own keys alone would pass the body rule)", isWriteAllowed("PUT", PR42, smuggler), true);
throws("refuses a body whose inherited toJSON serializes to a merge", () => prepareWrite("PUT", PR42, smuggler));
// A path object can return a different string on every read: it could pass the
// allowlist as .../approve and then be sent as .../merge. So a non-string path
// must be refused before it is ever stringified — even one that always reads as
// an allowed path.
let pathReads = 0;
const allowedLooking = { toString: () => (pathReads++, `${PR42}/approve`) };
throws("refuses a non-string path even when it reads as an allowed one", () => prepareWrite("POST", allowedLooking));
check("…without ever stringifying it", pathReads, 0);
throws("refuses a disallowed write outright", () => prepareWrite("DELETE", PR42));
throws("refuses a disallowed write outright", () => prepareWrite("POST", `${PR42}/merge`));
throws("refuses a merge body with a field it may not send", () => prepareWrite("POST", `${PR42}/merge`, { state: "MERGED" }));

process.stdout.write("image upload (POST .../downloads) — allowlist and form rule:\n");
const DL = "/repositories/acme/some-repo/downloads";
const GOOD_NAME = "20261029T203413Z-0a1b2c3d-login-page.png";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
/**
 * Build an upload form the way the tool does.
 * @param {Array<[string, BlobPart[], string, string]>} files - [field, parts, mime, filename] per entry.
 * @returns {FormData} the form.
 */
const formOf = (...files) => {
  const f = new FormData();
  for (const [field, parts, mime, name] of files) f.append(field, new Blob(parts, { type: mime }), name);
  return f;
};
const goodForm = () => formOf(["files", [PNG], "image/png", GOOD_NAME]);
check("permits one uniquely-named PNG", isWriteAllowed("POST", DL, goodForm()), true);
check("permits a uuid repo segment", isWriteAllowed("POST", `/repositories/${encodeURIComponent("{504c3b62-8120-4f0c-a7bc-87800b9d6f70}")}/r/downloads`, goodForm()), true);
check("refuses a name without the unique prefix (could replace an existing download)", isWriteAllowed("POST", DL, formOf(["files", [PNG], "image/png", "login-page.png"])), false);
check("refuses a name whose extension disagrees with its type", isWriteAllowed("POST", DL, formOf(["files", [PNG], "image/png", GOOD_NAME.replace(".png", ".gif")])), false);
check("refuses a non-image type", isWriteAllowed("POST", DL, formOf(["files", ["#!/bin/sh"], "text/plain", GOOD_NAME.replace(".png", ".txt")])), false);
check("refuses SVG (scriptable)", isWriteAllowed("POST", DL, formOf(["files", ["<svg/>"], "image/svg+xml", GOOD_NAME])), false);
check("refuses two files in one upload", isWriteAllowed("POST", DL, formOf(["files", [PNG], "image/png", GOOD_NAME], ["files", [PNG], "image/png", GOOD_NAME.replace("0a1b", "ffff")])), false);
check("refuses a field other than 'files'", isWriteAllowed("POST", DL, formOf(["file", [PNG], "image/png", GOOD_NAME])), false);
check("refuses an empty file", isWriteAllowed("POST", DL, formOf(["files", [], "image/png", GOOD_NAME])), false);
check("refuses a file over 10 MiB", isWriteAllowed("POST", DL, formOf(["files", [new Uint8Array(10 * 1024 * 1024 + 1)], "image/png", GOOD_NAME])), false);
const stringField = new FormData();
stringField.append("files", "not a file");
check("refuses a string field", isWriteAllowed("POST", DL, stringField), false);
check("refuses a JSON body on the downloads endpoint", isWriteAllowed("POST", DL, { files: GOOD_NAME }), false);
check("refuses a bodiless POST to downloads", isWriteAllowed("POST", DL), false);
check("refuses DELETE of a download", isWriteAllowed("DELETE", `${DL}/${GOOD_NAME}`), false);
check("refuses DELETE of the downloads collection", isWriteAllowed("DELETE", DL), false);
check("refuses PUT to downloads", isWriteAllowed("PUT", DL, goodForm()), false);
check("refuses an upload to a sub-path", isWriteAllowed("POST", `${DL}/${GOOD_NAME}`, goodForm()), false);
check("refuses a '..' repo segment", isWriteAllowed("POST", "/repositories/acme/../downloads", goodForm()), false);
check("refuses a form on a JSON endpoint with no body rule (comment POST)", isWriteAllowed("POST", `${PR42}/comments`, goodForm()), false);
check("refuses a form on the create-PR endpoint", isWriteAllowed("POST", WS, goodForm()), false);
const callerForm = goodForm();
const prepared = prepareWrite("POST", DL, callerForm);
callerForm.append("files", new Blob(["x"], { type: "text/plain" }), "evil.txt");
check("prepareWrite sends a copy, so later changes to the caller's form don't reach the wire", [...prepared.form.keys()].length, 1);
check("…and sends no JSON for a form", prepared.json, undefined);
throws("prepareWrite refuses a badly-named upload", () => prepareWrite("POST", DL, formOf(["files", [PNG], "image/png", "x.png"])));

process.stdout.write("image upload — detectImageType (by contents):\n");
check("PNG", detectImageType(PNG)?.mime, "image/png");
check("JPEG", detectImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))?.mime, "image/jpeg");
check("GIF89a", detectImageType(new TextEncoder().encode("GIF89a..."))?.mime, "image/gif");
check("GIF87a", detectImageType(new TextEncoder().encode("GIF87a..."))?.mime, "image/gif");
check("WebP", detectImageType(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))?.mime, "image/webp");
check("a RIFF that isn't WebP (WAV)", detectImageType(new TextEncoder().encode("RIFF\0\0\0\0WAVEfmt ")), null);
check("SVG", detectImageType(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>")), null);
check("a text file", detectImageType(new TextEncoder().encode("hello")), null);
check("a truncated PNG header", detectImageType(PNG.slice(0, 4)), null);
check("empty", detectImageType(new Uint8Array()), null);

process.stdout.write("image upload — buildDownloadName (unique, sanitized):\n");
const NOW = new Date("2026-10-29T20:34:13.854Z");
const T = { png: detectImageType(PNG), jpeg: detectImageType(new Uint8Array([0xff, 0xd8, 0xff])) };
check("prefixes a UTC timestamp and the random suffix", buildDownloadName("login-page.png", T.png, NOW, "0a1b2c3d"), GOOD_NAME);
check("sanitizes spaces and odd characters", buildDownloadName("Screen Shot 2026-10-29 at 4.34.13 PM.png", T.png, NOW, "0a1b2c3d"), "20261029T203413Z-0a1b2c3d-Screen-Shot-2026-10-29-at-4.34.13-PM.png");
check("drops any directory part", buildDownloadName("../../etc/x.png", T.png, NOW, "0a1b2c3d"), "20261029T203413Z-0a1b2c3d-x.png");
check("adds the extension when missing", buildDownloadName("diagram", T.png, NOW, "0a1b2c3d"), "20261029T203413Z-0a1b2c3d-diagram.png");
check("keeps a non-image extension as part of the name", buildDownloadName("notes.final", T.png, NOW, "0a1b2c3d"), "20261029T203413Z-0a1b2c3d-notes.final.png");
check("normalizes .jpeg / .JPG to .jpg", [buildDownloadName("a.jpeg", T.jpeg, NOW, "0a1b2c3d"), buildDownloadName("a.JPG", T.jpeg, NOW, "0a1b2c3d")], ["20261029T203413Z-0a1b2c3d-a.jpg", "20261029T203413Z-0a1b2c3d-a.jpg"]);
check("an all-symbol name falls back to 'image'", buildDownloadName("日本語.png", T.png, NOW, "0a1b2c3d"), "20261029T203413Z-0a1b2c3d-image.png");
check("caps a long stem", buildDownloadName(`${"a".repeat(300)}.png`, T.png, NOW, "0a1b2c3d").length, "20261029T203413Z-0a1b2c3d-".length + 80 + ".png".length);
check("every built name passes the allowlist's name pattern", ["x.png", "Screen Shot.png", "日本語", `${"b".repeat(300)}.png`, "-.-.png"].every((n) => DOWNLOAD_NAME_RE.test(buildDownloadName(n, T.png))), true);
check("two names built at the same moment differ (random suffix)", buildDownloadName("a.png", T.png, NOW) !== buildDownloadName("a.png", T.png, NOW), true);
check("a mismatched image extension is refused", /contents are image\/png/.test(errorOf(() => buildDownloadName("photo.jpg", T.png, NOW)) ?? ""), true);

process.stdout.write("slug input invariant (workspace/repo cannot contain '/' or be a dot segment):\n");
check("accepts a plain slug", slug.safeParse("acme").success, true);
check("accepts a brace-wrapped uuid", slug.safeParse("{504c3b62-8120-4f0c-a7bc-87800b9d6f70}").success, true);
check("accepts a slug containing dots", slug.safeParse("my.repo").success, true);
check("accepts '...' (not a dot segment)", slug.safeParse("...").success, true);
check("rejects a slash (path injection)", slug.safeParse("repo/42/merge").success, false);
check("rejects an encoded-looking slash payload", slug.safeParse("a/b").success, false);
check("rejects '.'", slug.safeParse(".").success, false);
check("rejects '..'", slug.safeParse("..").success, false);
check("accepts underscores, hyphens, digits, mixed case", slug.safeParse("My_Repo-2.0").success, true);
check("rejects a space", slug.safeParse("my repo").success, false);
check("rejects a backslash", slug.safeParse("a\\b").success, false);
check("rejects a percent sign (pre-encoded payload)", slug.safeParse("a%2Fb").success, false);
check("rejects a query character", slug.safeParse("repo?x=1").success, false);
check("rejects braces that aren't a uuid", slug.safeParse("{not-a-uuid}").success, false);
check("rejects an empty string", slug.safeParse("").success, false);

process.stdout.write("toReviewer parsing:\n");
check("account_id with colon", toReviewer("557058:f0c3abcd-1234-5678-9abc-def012345678"), { account_id: "557058:f0c3abcd-1234-5678-9abc-def012345678" });
check("bare uuid → braces", toReviewer("504c3b62-8120-4f0c-a7bc-87800b9d6f70"), { uuid: "{504c3b62-8120-4f0c-a7bc-87800b9d6f70}" });
check("brace-wrapped uuid", toReviewer("{504c3b62-8120-4f0c-a7bc-87800b9d6f70}"), { uuid: "{504c3b62-8120-4f0c-a7bc-87800b9d6f70}" });
check("stray brace on one side → normalised", toReviewer("{504c3b62-8120-4f0c-a7bc-87800b9d6f70"), { uuid: "{504c3b62-8120-4f0c-a7bc-87800b9d6f70}" });
// Both anchors matter: text before or after a UUID makes it an account_id, never a truncated UUID.
check("a uuid with trailing text is not a uuid", toReviewer("504c3b62-8120-4f0c-a7bc-87800b9d6f70x"), { account_id: "504c3b62-8120-4f0c-a7bc-87800b9d6f70x" });
check("a uuid with leading text is not a uuid", toReviewer("x504c3b62-8120-4f0c-a7bc-87800b9d6f70"), { account_id: "x504c3b62-8120-4f0c-a7bc-87800b9d6f70" });
check("opaque account_id", toReviewer("712020:abc"), { account_id: "712020:abc" });
throws("rejects an email", () => toReviewer("jane@example.com"));
throws("rejects a display name with a space", () => toReviewer("Jane Doe"));
throws("rejects empty", () => toReviewer("   "));
check("an empty reviewer says it's empty", /can't be empty/.test(errorOf(() => toReviewer(""))), true);
check("…not that it has whitespace or an '@'", /whitespace or an '@'/.test(errorOf(() => toReviewer(""))), false);
check("a whitespace-only reviewer also says it's empty", /can't be empty/.test(errorOf(() => toReviewer("   "))), true);
check("an email gets the whitespace-or-'@' message", /whitespace or an '@'/.test(errorOf(() => toReviewer("jane@example.com"))), true);
check("an embedded tab gets the whitespace-or-'@' message too", /whitespace or an '@'/.test(errorOf(() => toReviewer("a\tb"))), true);

process.stdout.write("buildInline (single + multi-line, new/old side):\n");
check("single line, new side (default)", buildInline({ file_path: "a.ts", line: 42 }), { path: "a.ts", to: 42 });
check("single line, old side", buildInline({ file_path: "a.ts", line: 42, line_side: "old" }), { path: "a.ts", from: 42 });
check("range, new side", buildInline({ file_path: "a.ts", start_line: 38, line: 42 }), { path: "a.ts", to: 42, start_to: 38 });
check("range, old side", buildInline({ file_path: "a.ts", start_line: 36, line: 40, line_side: "old" }), { path: "a.ts", from: 40, start_from: 36 });
check("start_line == line collapses to single line", buildInline({ file_path: "a.ts", start_line: 42, line: 42 }), { path: "a.ts", to: 42 });
check("file-level inline (no line)", buildInline({ file_path: "a.ts" }), { path: "a.ts" });
throws("rejects start_line > line", () => buildInline({ file_path: "a.ts", start_line: 50, line: 42 }));
throws("rejects start_line without line", () => buildInline({ file_path: "a.ts", start_line: 5 }));
throws("rejects missing file_path", () => buildInline({ line: 5 }));
throws("rejects bad line_side", () => buildInline({ file_path: "a.ts", line: 5, line_side: "left" }));
throws("rejects non-positive line", () => buildInline({ file_path: "a.ts", line: 0 }));

process.stdout.write("encodeRepoPath (segment-encode, preserve slashes, reject '..'):\n");
check("plain path untouched", encodeRepoPath("src/index.ts"), "src/index.ts");
check("strips leading slashes", encodeRepoPath("/src/index.ts"), "src/index.ts");
check("encodes spaces and specials", encodeRepoPath("src/my file#1.ts"), "src/my%20file%231.ts");
check("preserves nested slashes", encodeRepoPath("a/b/c/d.ts"), "a/b/c/d.ts");
throws("rejects a '..' segment", () => encodeRepoPath("src/../secret"));

process.stdout.write("sliceFile (whole-file passthrough, line windows, cap, past-EOF):\n");
const small = "L1\nL2\nL3";
check("small whole file returned verbatim", sliceFile(small), small);
check("no note on a small whole-file read", sliceFile(small).includes("[bitbucket-mcp]"), false);
check("empty file returned verbatim", sliceFile(""), "");
const five = "L1\nL2\nL3\nL4\nL5";
check("ranged read returns just the window", sliceFile(five, 2, 2).startsWith("L2\nL3"), true);
check("ranged read notes the shown range", sliceFile(five, 2, 2).includes("Showing lines 2-3 of 5"), true);
const big = Array.from({ length: 500 }, (_, i) => `x${i + 1}`).join("\n");
check("start_line without line_count uses the default window", sliceFile(big, 10).includes("Showing lines 10-409 of 500"), true);
const huge = Array.from({ length: 1000 }, () => "y".repeat(100)).join("\n");
const capped = sliceFile(huge);
check("oversized file is capped", capped.includes("capped to fit the read budget"), true);
check("capped output stays near the char limit", capped.length < 51_000, true);
check("capped output cut at a line boundary", capped.split("\n\n[bitbucket-mcp]")[0].endsWith("y".repeat(100)), true);
check("start_line past EOF is reported, not empty", sliceFile(five, 99).includes("past the end of the file (5 lines)"), true);

process.stdout.write("mapDirEntries (Bitbucket src listing → {path,type,size?}):\n");
check("maps a file with size", mapDirEntries([{ type: "commit_file", path: "a.ts", size: 12 }]), [{ path: "a.ts", type: "file", size: 12 }]);
check("maps a directory (no size)", mapDirEntries([{ type: "commit_directory", path: "src" }]), [{ path: "src", type: "directory" }]);
check(
  "mixed listing preserves order",
  mapDirEntries([{ type: "commit_directory", path: "src" }, { type: "commit_file", path: "README.md", size: 3 }]),
  [{ path: "src", type: "directory" }, { path: "README.md", type: "file", size: 3 }]
);
check("file without a numeric size omits size", mapDirEntries([{ type: "commit_file", path: "x" }]), [{ path: "x", type: "file" }]);
check("unknown entry type falls back to file", mapDirEntries([{ type: "commit_pr_thing", path: "y" }]), [{ path: "y", type: "file" }]);
check("nullish values yield an empty list", mapDirEntries(undefined), []);

process.stdout.write("buildPullRequestUpdate (only requested fields; title + reviewers always preserved):\n");
const ALICE = { display_name: "Alice", account_id: "557058:alice", uuid: "{aaaaaaaa-0000-0000-0000-000000000001}" };
const BOB = { display_name: "Bob", account_id: "557058:bob", uuid: "{bbbbbbbb-0000-0000-0000-000000000002}" };
const PR = { title: "Old title", state: "OPEN", reviewers: [ALICE, BOB] };
check(
  "title only: keeps reviewers, sends nothing else",
  buildPullRequestUpdate(PR, { title: "New" }),
  { body: { title: "New", reviewers: [{ uuid: ALICE.uuid }, { uuid: BOB.uuid }] }, updated: ["title"] }
);
check(
  "description only: echoes the current title",
  buildPullRequestUpdate(PR, { description: "Body" }).body,
  { title: "Old title", description: "Body", reviewers: [{ uuid: ALICE.uuid }, { uuid: BOB.uuid }] }
);
check("empty description clears it", buildPullRequestUpdate(PR, { description: "" }).body.description, "");
check(
  "add a reviewer appends; existing ones kept",
  buildPullRequestUpdate(PR, { add_reviewers: ["557058:carol"] }).body.reviewers,
  [{ uuid: ALICE.uuid }, { uuid: BOB.uuid }, { account_id: "557058:carol" }]
);
check(
  "adding someone already reviewing (by account_id) is a no-op",
  buildPullRequestUpdate(PR, { add_reviewers: ["557058:alice"] }).body.reviewers,
  [{ uuid: ALICE.uuid }, { uuid: BOB.uuid }]
);
check(
  "adding someone already reviewing (by bare UUID, any case) is a no-op",
  buildPullRequestUpdate(PR, { add_reviewers: ["AAAAAAAA-0000-0000-0000-000000000001"] }).body.reviewers,
  [{ uuid: ALICE.uuid }, { uuid: BOB.uuid }]
);
check(
  "duplicate adds collapse to one",
  buildPullRequestUpdate(PR, { add_reviewers: ["557058:carol", "557058:carol"] }).body.reviewers,
  [{ uuid: ALICE.uuid }, { uuid: BOB.uuid }, { account_id: "557058:carol" }]
);
check(
  "remove a reviewer by account_id",
  buildPullRequestUpdate(PR, { remove_reviewers: ["557058:bob"] }),
  { body: { title: "Old title", reviewers: [{ uuid: ALICE.uuid }] }, updated: ["reviewers"] }
);
check(
  "remove a reviewer by UUID",
  buildPullRequestUpdate(PR, { remove_reviewers: [ALICE.uuid] }).body.reviewers,
  [{ uuid: BOB.uuid }]
);
check(
  "remove everyone leaves an empty list (not omitted)",
  buildPullRequestUpdate(PR, { remove_reviewers: ["557058:alice", "557058:bob"] }).body.reviewers,
  []
);
check("PR with no reviewers sends an empty list", buildPullRequestUpdate({ title: "t" }, { title: "u" }).body.reviewers, []);
check(
  "draft false = ready for review",
  buildPullRequestUpdate(PR, { draft: false }),
  { body: { title: "Old title", reviewers: [{ uuid: ALICE.uuid }, { uuid: BOB.uuid }], draft: false }, updated: ["draft"] }
);
check(
  "destination branch is sent as { branch: { name } } only",
  buildPullRequestUpdate(PR, { destination_branch: "release/1.2" }).body.destination,
  { branch: { name: "release/1.2" } }
);
check(
  "every field at once",
  buildPullRequestUpdate(PR, {
    title: "T",
    description: "D",
    add_reviewers: ["557058:carol"],
    remove_reviewers: ["557058:bob"],
    draft: true,
    destination_branch: "dev",
  }).updated,
  ["title", "description", "reviewers", "draft", "destination"]
);
check(
  "every body it builds passes the allowlist",
  isWriteAllowed(
    "PUT",
    `${WS}/42`,
    buildPullRequestUpdate(PR, { title: "T", description: "D", add_reviewers: ["557058:carol"], draft: true, destination_branch: "dev" }).body
  ),
  true
);
throws("rejects an empty update", () => buildPullRequestUpdate(PR, {}));
throws("rejects empty reviewer arrays as the only change", () => buildPullRequestUpdate(PR, { add_reviewers: [], remove_reviewers: [] }));
throws("rejects removing someone who isn't a reviewer", () => buildPullRequestUpdate(PR, { remove_reviewers: ["557058:carol"] }));
throws("rejects adding and removing the same person", () =>
  buildPullRequestUpdate(PR, { add_reviewers: ["557058:alice"], remove_reviewers: ["557058:alice"] })
);
throws("rejects adding by account_id and removing by UUID (same person)", () =>
  buildPullRequestUpdate(PR, { add_reviewers: ["557058:alice"], remove_reviewers: [ALICE.uuid] })
);
throws("rejects a reviewer given as an email", () => buildPullRequestUpdate(PR, { add_reviewers: ["carol@example.com"] }));
const PR_WITH_BODY = { ...PR, summary: { raw: "Existing body" }, description: "Existing body" };
check(
  "title only on a PR with a description: echoes the description",
  buildPullRequestUpdate(PR_WITH_BODY, { title: "New" }).body,
  { title: "New", description: "Existing body", reviewers: [{ uuid: ALICE.uuid }, { uuid: BOB.uuid }] }
);
check("echoed description isn't reported as updated", buildPullRequestUpdate(PR_WITH_BODY, { title: "New" }).updated, ["title"]);
check("explicit description wins over the current one", buildPullRequestUpdate(PR_WITH_BODY, { description: "" }).body.description, "");

process.stdout.write("findUnexpectedChanges (tripwire for fields an update reset without being asked):\n");
const BEFORE = {
  title: "T",
  summary: { raw: "D" },
  reviewers: [ALICE, BOB],
  draft: true,
  destination: { branch: { name: "main" } },
  close_source_branch: true,
};
check("nothing changed → no warnings", findUnexpectedChanges(BEFORE, BEFORE, ["title"]), []);
check("requested changes aren't flagged", findUnexpectedChanges(BEFORE, { ...BEFORE, title: "New", draft: false }, ["title", "draft"]), []);
check("reviewer order doesn't matter", findUnexpectedChanges(BEFORE, { ...BEFORE, reviewers: [BOB, ALICE] }, ["title"]), []);
check(
  "a wiped description is flagged with its old value",
  findUnexpectedChanges(BEFORE, { ...BEFORE, summary: { raw: "" } }, ["title"]),
  [{ field: "description", before: "D", after: "", restore: "with update_pull_request, using the 'before' value" }]
);
const dropped = findUnexpectedChanges(BEFORE, { ...BEFORE, reviewers: [], close_source_branch: false }, ["title"]);
check("dropped reviewers and a reset close_source_branch are flagged", dropped.map((c) => c.field), ["reviewers", "close_source_branch"]);
check("close_source_branch says it can only be restored in the UI", dropped[1].restore.includes("Bitbucket UI"), true);

process.stdout.write("uniqueById (drop repeats, keep first occurrence):\n");
check("keeps first occurrences in order", uniqueById([{ id: 2, v: "a" }, { id: 1 }, { id: 2, v: "b" }, { id: 3 }]), [{ id: 2, v: "a" }, { id: 1 }, { id: 3 }]);
check("no repeats → unchanged", uniqueById([{ id: 1 }, { id: 2 }]), [{ id: 1 }, { id: 2 }]);
check("empty → empty", uniqueById([]), []);

process.stdout.write("buildCommentThreads (flat comments → nested threads):\n");
check(
  "nests replies under their root, in order",
  buildCommentThreads([
    { id: 1, content: "root" },
    { id: 2, parent_id: 1, content: "reply" },
    { id: 3, content: "other root" },
    { id: 4, parent_id: 2, content: "reply to reply" },
    { id: 5, parent_id: 1, content: "second reply" },
  ]),
  [
    {
      id: 1,
      content: "root",
      replies: [
        { id: 2, parent_id: 1, content: "reply", replies: [{ id: 4, parent_id: 2, content: "reply to reply" }] },
        { id: 5, parent_id: 1, content: "second reply" },
      ],
    },
    { id: 3, content: "other root" },
  ]
);
check(
  "a reply whose parent wasn't fetched becomes a flagged root",
  buildCommentThreads([{ id: 9, parent_id: 7, content: "orphan" }]),
  [{ id: 9, parent_id: 7, content: "orphan", parent_not_fetched: true }]
);
check("no comments → no threads", buildCommentThreads([]), []);
// The repeats carry DIFFERENT content, so the test can tell which copy was kept:
// a plain Map keyed by id would keep the first position but the LAST value.
check(
  "a repeated comment id is kept once — the first copy, at its first position (no crash)",
  buildCommentThreads([
    { id: 1, content: "root v1" },
    { id: 2, parent_id: 1, content: "reply v1" },
    { id: 2, parent_id: 1, content: "reply v2" },
    { id: 1, content: "root v2" },
  ]),
  [{ id: 1, content: "root v1", replies: [{ id: 2, parent_id: 1, content: "reply v1" }] }]
);
const input = [{ id: 1 }, { id: 2, parent_id: 1 }];
buildCommentThreads(input);
check("does not mutate its input", input, [{ id: 1 }, { id: 2, parent_id: 1 }]);

// ---------------------------------------------------------------------------
// Writes added for parity with the Atlassian MCP server's Bitbucket tools.
// ---------------------------------------------------------------------------
const REPO = "/repositories/acme/some-repo";
const HASH = "0123456789abcdef0123456789abcdef01234567";

process.stdout.write("write allowlist — tasks:\n");
check("create task", isWriteAllowed("POST", `${WS}/42/tasks`, { content: { raw: "do it" } }), true);
check("create task anchored to a comment", isWriteAllowed("POST", `${WS}/42/tasks`, { content: { raw: "do it" }, comment: { id: 7 } }), true);
check("create task with empty text", isWriteAllowed("POST", `${WS}/42/tasks`, { content: { raw: "" } }), false);
check("create task with no body", isWriteAllowed("POST", `${WS}/42/tasks`), false);
check("create task with an extra field", isWriteAllowed("POST", `${WS}/42/tasks`, { content: { raw: "x" }, state: "RESOLVED" }), false);
check("create task with a non-integer comment id", isWriteAllowed("POST", `${WS}/42/tasks`, { content: { raw: "x" }, comment: { id: "7" } }), false);
check("create task with a comment that has extra fields", isWriteAllowed("POST", `${WS}/42/tasks`, { content: { raw: "x" }, comment: { id: 7, content: {} } }), false);
check("resolve task", isWriteAllowed("PUT", `${WS}/42/tasks/9`, { state: "RESOLVED" }), true);
check("reopen task", isWriteAllowed("PUT", `${WS}/42/tasks/9`, { state: "UNRESOLVED" }), true);
check("edit a task's text", isWriteAllowed("PUT", `${WS}/42/tasks/9`, { content: { raw: "new" } }), false);
check("task state plus text", isWriteAllowed("PUT", `${WS}/42/tasks/9`, { state: "RESOLVED", content: { raw: "new" } }), false);
check("task state of the wrong kind", isWriteAllowed("PUT", `${WS}/42/tasks/9`, { state: "DONE" }), false);
check("task update with no body", isWriteAllowed("PUT", `${WS}/42/tasks/9`), false);
check("task update with a non-numeric id", isWriteAllowed("PUT", `${WS}/42/tasks/abc`, { state: "RESOLVED" }), false);
check("delete a task", isWriteAllowed("DELETE", `${WS}/42/tasks/9`), false);
check("PUT on the tasks collection", isWriteAllowed("PUT", `${WS}/42/tasks`, { state: "RESOLVED" }), false);

process.stdout.write("write allowlist — branches:\n");
check("create branch", isWriteAllowed("POST", `${REPO}/refs/branches`, { name: "feature/x", target: { hash: HASH } }), true);
check("create branch with a short hash", isWriteAllowed("POST", `${REPO}/refs/branches`, { name: "x", target: { hash: "abcd123" } }), true);
check("create branch with a branch name as target", isWriteAllowed("POST", `${REPO}/refs/branches`, { name: "x", target: { hash: "main" } }), false);
check("create branch with an empty name", isWriteAllowed("POST", `${REPO}/refs/branches`, { name: "", target: { hash: HASH } }), false);
check("create branch with an extra field", isWriteAllowed("POST", `${REPO}/refs/branches`, { name: "x", target: { hash: HASH }, type: "branch" }), false);
check("create branch with an extra target field", isWriteAllowed("POST", `${REPO}/refs/branches`, { name: "x", target: { hash: HASH, repository: {} } }), false);
check("create branch with no body", isWriteAllowed("POST", `${REPO}/refs/branches`), false);
check("delete a branch", isWriteAllowed("DELETE", `${REPO}/refs/branches/x`), false);
check("POST to a named branch", isWriteAllowed("POST", `${REPO}/refs/branches/x`, { name: "x", target: { hash: HASH } }), false);
check("create a tag", isWriteAllowed("POST", `${REPO}/refs/tags`, { name: "x", target: { hash: HASH } }), false);

/**
 * Build a commit form the way create_commit does.
 * @param {Record<string, string>} fields - Extra form fields (file paths and/or metadata).
 * @param {{ message?: string|null, branch?: string|null }} [base] - message/branch; null leaves the field out.
 * @returns {FormData} the form.
 */
const commitForm = (fields, { message = "msg", branch = "feature/x" } = {}) => {
  const f = new FormData();
  if (message !== null) f.append("message", message);
  if (branch !== null) f.append("branch", branch);
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  return f;
};
const manyFiles = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${i}.txt`, "x"]));
const withField = (fields, k, v) => {
  const f = commitForm(fields);
  f.append(k, v);
  return f;
};

process.stdout.write("write allowlist — commits (POST .../src, multipart):\n");
check("one file", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "src/app.ts": "console.log(1)" })), true);
check("an empty file", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "empty.txt": "" })), true);
check("with a parent", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "a.txt": "a", parents: HASH })), true);
check("two files", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "a.txt": "a", "dir/b.txt": "b" })), true);
check("a path that merely starts with a reserved word", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "files/readme.md": "x", "branch.txt": "y" })), true);
check("no files", isWriteAllowed("POST", `${REPO}/src`, commitForm({})), false);
check("no message", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "a.txt": "a" }, { message: null })), false);
check("an empty message", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "a.txt": "a" }, { message: "" })), false);
check("no branch", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "a.txt": "a" }, { branch: null })), false);
check("a `files` field (which deletes paths)", isWriteAllowed("POST", `${REPO}/src`, commitForm({ files: "a.txt" })), false);
check("a `files` field next to a real file", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "a.txt": "a", files: "b.txt" })), false);
check("an `author` override", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "a.txt": "a", author: "Mallory <m@evil.example>" })), false);
check("a parent that isn't a hash", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "a.txt": "a", parents: "main" })), false);
check("a '..' path", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "../a.txt": "a" })), false);
check("a '.' segment", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "a/./b.txt": "a" })), false);
check("an absolute path", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "/etc/a.txt": "a" })), false);
check("a backslash path", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "a\\b.txt": "a" })), false);
check("a trailing-slash path", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "dir/": "a" })), false);
check("a file part (binary upload)", isWriteAllowed("POST", `${REPO}/src`, (() => { const f = commitForm({}); f.append("a.bin", new Blob([new Uint8Array([1, 2])]), "a.bin"); return f; })()), false);
check("a duplicate field", isWriteAllowed("POST", `${REPO}/src`, withField({ "a.txt": "a" }, "a.txt", "again")), false);
check("a duplicate message", isWriteAllowed("POST", `${REPO}/src`, withField({ "a.txt": "a" }, "message", "again")), false);
check("101 files", isWriteAllowed("POST", `${REPO}/src`, commitForm(manyFiles(101))), false);
check("100 files", isWriteAllowed("POST", `${REPO}/src`, commitForm(manyFiles(100))), true);
check("contents over 5 MiB", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "big.txt": "x".repeat(5 * 1024 * 1024 + 1) })), false);
check("contents of exactly 5 MiB", isWriteAllowed("POST", `${REPO}/src`, commitForm({ "big.txt": "x".repeat(5 * 1024 * 1024) })), true);
check("a JSON body to /src", isWriteAllowed("POST", `${REPO}/src`, { message: "m", branch: "b" }), false);
check("a commit form sent to a JSON endpoint", isWriteAllowed("POST", `${WS}/42/comments`, commitForm({ "a.txt": "a" })), false);
check("a commit form sent to /downloads", isWriteAllowed("POST", `${REPO}/downloads`, commitForm({ "a.txt": "a" })), false);
check("a download form sent to /src", isWriteAllowed("POST", `${REPO}/src`, (() => { const f = new FormData(); f.append("files", new Blob([new Uint8Array([1])], { type: "image/png" }), "x.png"); return f; })()), false);
check("PUT on /src", isWriteAllowed("PUT", `${REPO}/src`, commitForm({ "a.txt": "a" })), false);
check("POST to a path under /src", isWriteAllowed("POST", `${REPO}/src/main/a.txt`, commitForm({ "a.txt": "a" })), false);

process.stdout.write("isSafeCommitPath / isAllowedCommitUpload (pure):\n");
check("a nested path", isSafeCommitPath("src/a/b.txt"), true);
check("a dotfile", isSafeCommitPath(".github/workflows/ci.yml"), true);
check("a path with a space", isSafeCommitPath("docs/my file.md"), true);
check("a reserved name at the root", ["message", "branch", "parents", "author", "files"].map(isSafeCommitPath), [false, false, false, false, false]);
check("a reserved name in a directory", isSafeCommitPath("docs/message"), true);
check("an empty path", isSafeCommitPath(""), false);
check("a doubled slash", isSafeCommitPath("a//b"), false);
check("a control character", isSafeCommitPath("a\u0000b"), false);
check("a newline", isSafeCommitPath("a\nb"), false);
check("a path over 1024 characters", isSafeCommitPath("a".repeat(1025)), false);
check("a non-string", isSafeCommitPath(7), false);
check("not a FormData", isAllowedCommitUpload({ message: "m" }), false);

process.stdout.write("write allowlist — pipelines (POST .../pipelines):\n");
const RUN = { target: { type: "pipeline_ref_target", ref_type: "branch", ref_name: "feature/x" } };
const runWith = (patch) => ({ target: { ...RUN.target, ...patch } });
const PIPES = `${REPO}/pipelines`;
check("run on a branch", isWriteAllowed("POST", PIPES, RUN), true);
check("run on a tag", isWriteAllowed("POST", PIPES, runWith({ ref_type: "tag", ref_name: "v1" })), true);
check(
  "run a custom pipeline at a commit with variables",
  isWriteAllowed("POST", PIPES, {
    target: { ...RUN.target, commit: { type: "commit", hash: HASH }, selector: { type: "custom", pattern: "deploy-staging" } },
    variables: [{ key: "ENV", value: "staging" }, { key: "TOKEN", value: "s", secured: true }],
  }),
  true
);
check("a pull-requests selector", isWriteAllowed("POST", PIPES, runWith({ selector: { type: "pull-requests", pattern: "**" } })), true);
check("no body", isWriteAllowed("POST", PIPES), false);
check("no target", isWriteAllowed("POST", PIPES, { variables: [] }), false);
check("a target of the wrong type", isWriteAllowed("POST", PIPES, runWith({ type: "pipeline_pullrequest_target" })), false);
check("an unknown ref_type", isWriteAllowed("POST", PIPES, runWith({ ref_type: "bookmark" })), false);
check("an empty ref_name", isWriteAllowed("POST", PIPES, runWith({ ref_name: "" })), false);
check("an extra body field", isWriteAllowed("POST", PIPES, { ...RUN, configuration: "image: x" }), false);
check("an extra target field (inline YAML)", isWriteAllowed("POST", PIPES, runWith({ config: "script: [make]" })), false);
check("a commit that isn't a hash", isWriteAllowed("POST", PIPES, runWith({ commit: { type: "commit", hash: "main" } })), false);
check("a commit with an extra field", isWriteAllowed("POST", PIPES, runWith({ commit: { type: "commit", hash: HASH, repository: {} } })), false);
check("an unknown selector type", isWriteAllowed("POST", PIPES, runWith({ selector: { type: "everything", pattern: "x" } })), false);
check("a variable without a key", isWriteAllowed("POST", PIPES, { ...RUN, variables: [{ value: "x" }] }), false);
check("a variable with a non-string value", isWriteAllowed("POST", PIPES, { ...RUN, variables: [{ key: "A", value: 1 }] }), false);
check("a variable with an extra field", isWriteAllowed("POST", PIPES, { ...RUN, variables: [{ key: "A", value: "1", uuid: "{x}" }] }), false);
check("variables that aren't a list", isWriteAllowed("POST", PIPES, { ...RUN, variables: { A: "1" } }), false);
check("51 variables", isWriteAllowed("POST", PIPES, { ...RUN, variables: Array.from({ length: 51 }, (_, i) => ({ key: `V${i}`, value: "x" })) }), false);
check("stop a pipeline", isWriteAllowed("POST", `${PIPES}/${encodeURIComponent("{aaaaaaaa-0000-0000-0000-000000000001}")}/stopPipeline`), false);
check("pipeline settings", isWriteAllowed("PUT", `${REPO}/pipelines_config`, { enabled: true }), false);
check("a pipeline variable (settings)", isWriteAllowed("POST", `${REPO}/pipelines_config/variables`, { key: "A", value: "1" }), false);
check("PUT on /pipelines", isWriteAllowed("PUT", PIPES, RUN), false);
check("delete a pipeline", isWriteAllowed("DELETE", PIPES), false);

process.stdout.write("prepareWrite — the new writes send exactly what was checked:\n");
check(
  "a commit form is copied, not shared",
  (() => {
    const f = commitForm({ "a.txt": "a" });
    const out = prepareWrite("POST", `${REPO}/src`, f);
    f.append("files", "a.txt");
    return [...out.form.keys()];
  })(),
  ["message", "branch", "a.txt"]
);
const evilToJSON = Object.assign(Object.create({ toJSON: () => ({ name: "x", target: { hash: "main" }, extra: 1 }) }), { name: "x", target: { hash: HASH } });
throws("a branch body whose toJSON changes it is refused", () => prepareWrite("POST", `${REPO}/refs/branches`, evilToJSON));

process.stdout.write("buildPullRequestQuery:\n");
const U1 = "{aaaaaaaa-0000-0000-0000-000000000001}";
const U1_BARE = "aaaaaaaa-0000-0000-0000-000000000001";
check("no filters → empty", buildPullRequestQuery({}), "");
check(
  "every filter, ANDed",
  buildPullRequestQuery({ author_uuid: U1_BARE, reviewer_uuid: U1, title_contains: "PROJ-1", source_branch: "feature/x", destination_branch: "main", draft: false }),
  `author.uuid="${U1}" AND reviewers.uuid="${U1}" AND title ~ "PROJ-1" AND source.branch.name="feature/x" AND destination.branch.name="main" AND draft=false`
);
check("draft true", buildPullRequestQuery({ draft: true }), "draft=true");
check("quotes and backslashes in text are escaped", buildPullRequestQuery({ title_contains: 'say "hi" \\ bye' }), 'title ~ "say \\"hi\\" \\\\ bye"');
throws("a bad uuid is refused", () => buildPullRequestQuery({ author_uuid: "not-a-uuid" }));

process.stdout.write("id helpers and input schemas:\n");
check("braceUuid adds braces", braceUuid(U1_BARE), U1);
check("braceUuid keeps braces", braceUuid(U1), U1);
check("pipelineRefPath keeps a build number", pipelineRefPath("123"), "123");
check("pipelineRefPath braces a uuid", pipelineRefPath(U1_BARE), U1);
check("commitHash accepts short and full", [commitHash.safeParse("abcd").success, commitHash.safeParse(HASH).success], [true, true]);
check("commitHash rejects a branch, a slash, a traversal", ["main", "abc/def", "../x", "abc"].map((v) => commitHash.safeParse(v).success), [false, false, false, false]);
check("uuidArg accepts both forms", [uuidArg.safeParse(U1).success, uuidArg.safeParse(U1_BARE).success], [true, true]);
check("uuidArg rejects junk", [uuidArg.safeParse("nope").success, uuidArg.safeParse(`${U1}/x`).success], [false, false]);
check("pipelineRef accepts a number and a uuid", [pipelineRef.safeParse("42").success, pipelineRef.safeParse(U1).success], [true, true]);
check("pipelineRef rejects a path", [pipelineRef.safeParse("../x").success, pipelineRef.safeParse("42/steps").success, pipelineRef.safeParse("").success], [false, false, false]);

process.stdout.write("tailText / compact:\n");
check("a short log is returned whole", tailText("a\nb\n", 100), { text: "a\nb\n", truncated: false, total_chars: 4 });
check("a long log keeps its end, from a whole line", tailText("line1\nline2\nline3\nline4", 14), { text: "line3\nline4", truncated: true, total_chars: 23 });
check("compact drops links and avatars at any depth", compact({ a: 1, links: { x: 1 }, u: { avatar: "a", name: "n", links: {} }, l: [{ links: 1, k: 2 }] }), { a: 1, u: { name: "n" }, l: [{ k: 2 }] });
check("compact leaves scalars alone", [compact(null), compact("s"), compact(3)], [null, "s", 3]);

process.stdout.write("isProtectedBranch (env, release and protected branches):\n");
const PROTECTED = ["main", "master", "mainline", "dev", "develop", "stage", "staging", "prod", "qa", "preview-a1b2", "preview-7", "release/1.2.0", "release/x/y", "release/"];
for (const n of PROTECTED) check(`refuses ${n}`, isProtectedBranch(n), true);
for (const n of PROTECTED) check(`refuses refs/heads/${n}`, isProtectedBranch(`refs/heads/${n}`), true);
for (const n of ["MAIN", "Master", "DEV", "Develop", "STAGING", "PrOd", "QA", "PREVIEW-A1", "Release/1.0", "RELEASE/x", "REFS/HEADS/main", "Refs/Heads/Prod"]) {
  check(`refuses ${n} (case-insensitive)`, isProtectedBranch(n), true);
}
check("refuses a doubled refs/heads/ prefix", isProtectedBranch("refs/heads/refs/heads/main"), true);
check("refuses surrounding whitespace", [isProtectedBranch(" main"), isProtectedBranch("prod\n")], [true, true]);
for (const n of [
  "feature/dev-tools",
  "PROJ-123-release-notes",
  "preview-a1-fix", // a * covers letters and digits only, so preview-* does not match the whole name
  "preview-a1-fix/x",
  "preview-",
  "preview",
  "preview/a1",
  "feature/main",
  "hotfix/prod",
  "release",
  "releases/1.0",
  "release-1.0",
  "pre-release/1.0",
  "main-fix",
  "maint",
  "mainline2",
  "qa3",
  "dev2",
  "devops",
  "qa-plan",
  "staged",
  "stage2",
  "prod/x",
  "feature/x",
  "refs/heads/feature/x",
  "refs/tags/main",
  "refs/heads",
  "",
]) {
  check(`allows the look-alike "${n}"`, isProtectedBranch(n), false);
}
check("a non-string is not a branch name", [isProtectedBranch(undefined), isProtectedBranch(null), isProtectedBranch(7), isProtectedBranch({})], [false, false, false, false]);
check(
  "the refusal says agents may not write to env, release or protected branches, and to use a pull request",
  [/Agents may not write to env, release or protected branches/.test(protectedBranchMessage("main")), /only by pull request/.test(protectedBranchMessage("main")), protectedBranchMessage("main").includes('"main"')],
  [true, true, true]
);

process.stdout.write("BITBUCKET_PROTECTED_BRANCHES:\n");
check("no value adds no names", [parseProtectedBranches(undefined), parseProtectedBranches(""), parseProtectedBranches(" , ")], [[], [], []]);
check("names are split on commas and trimmed", parseProtectedBranches(" qa,preview-* , env/eu.1,"), ["qa", "preview-*", "env/eu.1"]);
for (const bad of ["qa staging", "qa;staging", "(.*)", "qa,pre\\view"]) {
  let message = "";
  try { parseProtectedBranches(bad); } catch (err) { message = err.message; }
  check(`an entry that can't be a branch name throws: ${bad}`, message.includes("is not a branch name"), true);
}
check(
  "the .env line is found with quotes, export, spaces, a comment or CRLF",
  ["BITBUCKET_PROTECTED_BRANCHES=qa,x", 'A=1\nBITBUCKET_PROTECTED_BRANCHES="qa,x"\nB=2', "export BITBUCKET_PROTECTED_BRANCHES = 'qa,x'", "BITBUCKET_PROTECTED_BRANCHES=qa,x # ours", "BITBUCKET_PROTECTED_BRANCHES=qa,x\r\nB=2\r\n"].map(protectedBranchesInEnvFile),
  Array(5).fill("qa,x")
);
check("a commented-out or missing line gives nothing", [protectedBranchesInEnvFile("# BITBUCKET_PROTECTED_BRANCHES=qa"), protectedBranchesInEnvFile("A=1"), protectedBranchesInEnvFile("")], [undefined, undefined, undefined]);
check("an empty value gives no names", ["BITBUCKET_PROTECTED_BRANCHES=", "BITBUCKET_PROTECTED_BRANCHES= # none"].map((t) => parseProtectedBranches(protectedBranchesInEnvFile(t))), [[], []]);
{
  const re = buildProtectedBranchRe(["env/eu.1"]);
  check("a dot is only a dot, and release/ is always in", [re.test("env/eu.1"), re.test("env/euX1"), re.test("release/1")], [true, false, true]);
}

process.stdout.write("write allowlist — protected branches are refused at the boundary too:\n");
{
  const R = "/repositories/acme/some-repo";
  const H = "0123456789abcdef0123456789abcdef01234567";
  const form = (branch) => {
    const f = new FormData();
    f.append("message", "m");
    f.append("branch", branch);
    f.append("a.txt", "a");
    return f;
  };
  const run = (ref_type, ref_name) => ({ target: { type: "pipeline_ref_target", ref_type, ref_name } });
  check("create_branch onto a normal name still passes", isWriteAllowed("POST", `${R}/refs/branches`, { name: "feature/x", target: { hash: H } }), true);
  check("create_branch named main", isWriteAllowed("POST", `${R}/refs/branches`, { name: "main", target: { hash: H } }), false);
  check("create_branch named refs/heads/Prod", isWriteAllowed("POST", `${R}/refs/branches`, { name: "refs/heads/Prod", target: { hash: H } }), false);
  check("create_branch named release/1.0", isWriteAllowed("POST", `${R}/refs/branches`, { name: "release/1.0", target: { hash: H } }), false);
  check("create_branch named by the team's own pattern", isWriteAllowed("POST", `${R}/refs/branches`, { name: "preview-a1", target: { hash: H } }), false);
  check("create_branch named like a look-alike", isWriteAllowed("POST", `${R}/refs/branches`, { name: "preview-a1-fix", target: { hash: H } }), true);
  check("create_commit on a normal branch still passes", isWriteAllowed("POST", `${R}/src`, form("feature/x")), true);
  for (const b of ["main", "develop", "refs/heads/staging", "QA", "preview-abc1", "release/2.0"]) {
    check(`create_commit on ${b}`, isWriteAllowed("POST", `${R}/src`, form(b)), false);
  }
  check("create_commit on a look-alike", isWriteAllowed("POST", `${R}/src`, form("feature/dev-tools")), true);
  check("run_pipeline on a normal branch still passes", isWriteAllowed("POST", `${R}/pipelines`, run("branch", "feature/x")), true);
  for (const b of ["main", "master", "dev", "refs/heads/prod", "Qa", "preview-9", "release/3"]) {
    check(`run_pipeline on branch ${b}`, isWriteAllowed("POST", `${R}/pipelines`, run("branch", b)), false);
  }
  check("run_pipeline on a branch look-alike", isWriteAllowed("POST", `${R}/pipelines`, run("branch", "PROJ-123-release-notes")), true);
  check("run_pipeline on a tag is judged as a tag, not a branch", isWriteAllowed("POST", `${R}/pipelines`, run("tag", "v1.0")), true);
  check("run_pipeline with a branch field on the target is refused outright", isWriteAllowed("POST", `${R}/pipelines`, { target: { ...run("tag", "v1").target, branch: "main" } }), false);
  check(
    "run_pipeline with a branch field on the commit is refused outright",
    isWriteAllowed("POST", `${R}/pipelines`, { target: { ...run("tag", "v1").target, commit: { type: "commit", hash: H, branch: "main" } } }),
    false
  );
}

if (failures) {
  process.stderr.write(`\n${failures} test(s) FAILED.\n`);
  process.exit(1);
}
process.stdout.write("\nAll allowlist / reviewer / inline / path / update / thread tests passed.\n");
