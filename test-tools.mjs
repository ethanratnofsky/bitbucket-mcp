#!/usr/bin/env node
/**
 * End-to-end check: spawn server.js over stdio and confirm every tool registers
 * with a valid input schema (this also exercises the zod→JSON-schema conversion,
 * including the diff tool's union/enum params). Also starts copies of the server
 * to check where it finds a team's own protected branches. No Bitbucket calls are made.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));

const EXPECTED = [
  "list_pull_requests",
  "get_pull_request",
  "get_pull_request_comments",
  "get_pull_request_diff",
  "get_pull_request_template",
  "list_repositories",
  "list_branches",
  "list_workspace_members",
  "get_file",
  "list_directory",
  "create_pull_request_comment",
  "update_pull_request_comment",
  "resolve_pull_request_comment",
  "review_pull_request",
  "create_pull_request",
  "update_pull_request",
  "upload_pull_request_image",
  // Added for parity with the Atlassian MCP server's Bitbucket tools.
  "get_repository",
  "get_workspace",
  "list_workspaces",
  "get_branch",
  "list_commits",
  "get_commit",
  "list_commit_pull_requests",
  "list_commit_reports",
  "get_commit_report",
  "list_commit_report_annotations",
  "get_default_reviewers",
  "get_pull_request_mergeability",
  "list_pull_request_tasks",
  "list_workspace_pull_requests",
  "list_my_pull_requests",
  "list_my_review_requests",
  "list_pipelines",
  "get_pipeline",
  "list_pipeline_steps",
  "get_pipeline_step",
  "get_pipeline_step_log",
  "get_pipeline_step_test_report",
  "list_pipeline_step_test_cases",
  "list_environments",
  "get_environment",
  "list_deployments",
  "get_deployment",
  "create_pull_request_task",
  "set_pull_request_task_state",
  "create_branch",
  "create_commit",
  "run_pipeline",
];

// The tools that can change anything in Bitbucket. Every other tool must
// declare itself read-only.
const WRITE_TOOLS = new Set([
  "create_pull_request_comment",
  "update_pull_request_comment",
  "resolve_pull_request_comment",
  "review_pull_request",
  "create_pull_request",
  "update_pull_request",
  "upload_pull_request_image",
  "create_pull_request_task",
  "set_pull_request_task_state",
  "create_branch",
  "create_commit",
  "run_pipeline",
]);

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(here, "server.js")],
  env: {
    ...process.env,
    ATLASSIAN_USER_EMAIL: "test@example.com",
    ATLASSIAN_API_TOKEN: "dummy-token",
    BITBUCKET_PROTECTED_BRANCHES: "qa,preview-*",
  },
});

const client = new Client({ name: "test", version: "0" });
await client.connect(transport);
const { tools } = await client.listTools();
await client.close();

const names = tools.map((t) => t.name).sort();
const missing = EXPECTED.filter((n) => !names.includes(n));
const extra = names.filter((n) => !EXPECTED.includes(n));
const noSchema = tools.filter((t) => !t.inputSchema || typeof t.inputSchema !== "object").map((t) => t.name);
const wrongHint = tools
  .filter((t) => t.annotations?.readOnlyHint !== !WRITE_TOOLS.has(t.name))
  .map((t) => t.name);

/**
 * Whether a JSON-schema string property enforces the workspace/repo slug rule:
 * it must carry a pattern that accepts a normal slug and a {uuid} but rejects
 * a slash, a dot segment, and a pre-encoded payload.
 * @param {object} [prop] - The property's JSON schema.
 * @returns {boolean} true when the pattern behaves like `slug`.
 */
const enforcesSlug = (prop) => {
  if (!prop?.pattern) return false;
  const re = new RegExp(prop.pattern);
  return (
    re.test("acme") &&
    re.test("{504c3b62-8120-4f0c-a7bc-87800b9d6f70}") &&
    !re.test("a/b") &&
    !re.test("..") &&
    !re.test(".") &&
    !re.test("a%2Fb")
  );
};
const unguardedSlug = tools
  .flatMap((t) => ["workspace", "repo"].filter((k) => t.inputSchema?.properties?.[k]).map((k) => [t.name, k]))
  .filter(([name, k]) => !enforcesSlug(tools.find((t) => t.name === name).inputSchema.properties[k]))
  .map(([name, k]) => `${name}.${k}`);

let failures = 0;
/**
 * Record one pass/fail line.
 * @param {boolean} cond - Whether the check passed.
 * @param {string} msg - What was checked (and, on failure, what was wrong).
 * @returns {void}
 */
const line = (cond, msg) => {
  if (cond) process.stdout.write(`  ok   ${msg}\n`);
  else {
    failures++;
    process.stdout.write(`  FAIL ${msg}\n`);
  }
};

process.stdout.write(`registered ${tools.length} tools\n`);
line(missing.length === 0, `all expected tools present${missing.length ? ` (missing: ${missing.join(", ")})` : ""}`);
line(extra.length === 0, `no unexpected tools${extra.length ? ` (extra: ${extra.join(", ")})` : ""}`);
line(noSchema.length === 0, `every tool has an input schema${noSchema.length ? ` (missing: ${noSchema.join(", ")})` : ""}`);
line(wrongHint.length === 0, `every tool's readOnlyHint matches whether it writes${wrongHint.length ? ` (wrong: ${wrongHint.join(", ")})` : ""}`);
line(unguardedSlug.length === 0, `every workspace/repo input enforces the slug rule${unguardedSlug.length ? ` (missing: ${unguardedSlug.join(", ")})` : ""}`);
const mergeOrDecline = names.filter((n) => /merge_pull|decline|merge_request/.test(n));
line(mergeOrDecline.length === 0, `no tool can merge or decline a pull request${mergeOrDecline.length ? ` (found: ${mergeOrDecline.join(", ")})` : ""}`);

const guarded = ["create_branch", "create_commit", "run_pipeline"];
const unnamed = guarded.filter((n) => !/\(main, .*\bqa, preview-\*.*, release\/\*\)/.test(tools.find((t) => t.name === n)?.description ?? ""));
line(unnamed.length === 0, `every guarded tool's description lists the team's own protected branches${unnamed.length ? ` (missing: ${unnamed.join(", ")})` : ""}`);

/**
 * Load a copy of server.js that has its own .env file beside it, and ask it which branches are protected.
 * @param {string | undefined} envFile - The .env file's text; undefined for no file.
 * @param {string | undefined} variable - BITBUCKET_PROTECTED_BRANCHES as an MCP client would pass it.
 * @param {string[]} branches - The branch names to ask about.
 * @returns {{ status: number | null, answer: string, stderr: string }} the exit code, one true/false for each branch, and the error output.
 */
const askCopy = (envFile, variable, branches) => {
  const dir = mkdtempSync(join(tmpdir(), "bbmcp-env-"));
  try {
    copyFileSync(join(here, "server.js"), join(dir, "server.js"));
    copyFileSync(join(here, "package.json"), join(dir, "package.json"));
    symlinkSync(join(here, "node_modules"), join(dir, "node_modules"), "dir");
    if (envFile !== undefined) writeFileSync(join(dir, ".env"), envFile);
    const code = `const { isProtectedBranch } = await import(${JSON.stringify(pathToFileURL(join(dir, "server.js")).href)}); process.stdout.write(${JSON.stringify(branches)}.map(isProtectedBranch).join());`;
    const env = { ...process.env, ATLASSIAN_USER_EMAIL: "test@example.com", ATLASSIAN_API_TOKEN: "dummy-token" };
    delete env.BITBUCKET_PROTECTED_BRANCHES;
    if (variable !== undefined) env.BITBUCKET_PROTECTED_BRANCHES = variable;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: tmpdir(), env, encoding: "utf8" });
    return { status: run.status, answer: run.stdout, stderr: run.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const ASKED = ["main", "qa", "preview-7", "feature/x"];
line(askCopy(undefined, undefined, ASKED).answer === "true,false,false,false", "without a list only the common names are protected");
line(askCopy("BITBUCKET_PROTECTED_BRANCHES=qa,preview-*\n", undefined, ASKED).answer === "true,true,true,false", "a list in .env holds when the client sets only the credentials");
line(askCopy("BITBUCKET_PROTECTED_BRANCHES=qa\n", "preview-*", ASKED).answer === "true,true,true,false", "the client's list and the one in .env add up");
line(askCopy("BITBUCKET_PROTECTED_BRANCHES=\n", "", ASKED).answer === "true,false,false,false", "an empty list leaves the common names protected");
const typo = askCopy("BITBUCKET_PROTECTED_BRANCHES=qa preview-*\n", undefined, ASKED);
line(typo.status === 1 && typo.stderr.includes("is not a branch name"), "an entry that can't be a branch name stops the server");

if (failures) {
  process.stderr.write(`\n${failures} tool-registration check(s) FAILED.\n`);
  process.exit(1);
}
process.stdout.write("\nAll tools registered with valid schemas.\n");
