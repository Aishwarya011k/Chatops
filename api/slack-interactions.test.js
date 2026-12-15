"use strict";

const crypto = require("node:crypto");
const { Readable } = require("node:stream");

const mockRedisStore = new Map();
const mockAuditLines = [];
const mockWaitUntilTasks = [];

jest.mock("@vercel/functions", () => ({
  waitUntil: (promise) => mockWaitUntilTasks.push(promise),
}));

jest.mock("@upstash/redis", () => ({
  Redis: jest.fn().mockImplementation(() => ({
    get: jest.fn(async (key) => mockRedisStore.get(key) || null),
    set: jest.fn(async (key, value, options = {}) => {
      if (options.nx && mockRedisStore.has(key)) return null;
      mockRedisStore.set(key, value);
      return "OK";
    }),
    del: jest.fn(async (key) => mockRedisStore.delete(key)),
    lpush: jest.fn(async (_key, value) => mockAuditLines.push(value)),
  })),
}));

const handler = require("./slack-interactions");

const SIGNING_SECRET = "unit-test-signing-secret";
const GITHUB_USER = "pr-author";
let pullRequest;
let checkConclusion;
let combinedStatus;
let mergeResponse;
let mockFetch;

function jsonResponse(value, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 400 ? "Request failed" : "OK",
    json: async () => value,
    text: async () => JSON.stringify(value),
  };
}

function slackResponse() {
  return { ok: true, status: 200, text: async () => "ok" };
}

function makePayload({
  action = "approve_pr",
  userId = "UAPPROVER",
  messageTs = String(Date.now() / 1000),
  prNumber = 7,
  headSha = "a".repeat(40),
  repo = "owner/repo",
} = {}) {
  return {
    type: "block_actions",
    user: { id: userId, name: "Reviewer" },
    channel: { id: "C123456" },
    message: { ts: messageTs },
    response_url: "https://hooks.slack.com/actions/test",
    actions: [
      {
        action_id: action,
        value: JSON.stringify({ repo, pr_number: prNumber, head_sha: headSha }),
      },
    ],
  };
}

function makeRollbackPayload({ userId = "UAPPROVER", alertId = "11111111-1111-4111-8111-111111111111" } = {}) {
  const payload = makePayload({ action: "rollback_vercel", userId });
  payload.actions[0].value = JSON.stringify({ alert_id: alertId });
  return payload;
}

function signedRequest(payload, { timestamp = String(Math.floor(Date.now() / 1000)), badSignature = false } = {}) {
  const rawBody = Buffer.from(
    new URLSearchParams({ payload: JSON.stringify(payload) }).toString(),
  );
  const digest = crypto
    .createHmac("sha256", SIGNING_SECRET)
    .update(Buffer.concat([Buffer.from(`v0:${timestamp}:`), rawBody]))
    .digest("hex");
  return {
    req: Object.assign(Readable.from([rawBody]), {
      method: "POST",
      headers: {
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": badSignature ? "v0=bad" : `v0=${digest}`,
      },
    }),
    rawBody,
  };
}

function makeResponse() {
  return {
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value;
    },
    end(body) {
      this.body = body;
      this.finished = true;
    },
  };
}

async function invoke(payload, options) {
  const { req } = signedRequest(payload, options);
  const res = makeResponse();
  await handler(req, res);
  return { req, res };
}

async function drainWaitUntil() {
  while (mockWaitUntilTasks.length) {
    const current = mockWaitUntilTasks.splice(0);
    await Promise.all(current);
  }
}

beforeEach(() => {
  process.env.SLACK_SIGNING_SECRET = SIGNING_SECRET;
  process.env.SLACK_BOT_TOKEN = "xoxb-unit-test";
  process.env.APPROVER_IDS = "UAPPROVER";
  process.env.SLACK_GITHUB_USER_MAP = JSON.stringify({ UAPPROVER: "release-approver" });
  process.env.GITHUB_TOKEN = "github-token";
  process.env.GITHUB_REPOSITORY = "owner/repo";
  process.env.REQUIRED_CHECKS = "unit-tests";
  process.env.UPSTASH_REDIS_REST_URL = "https://example.upstash.io";
  process.env.UPSTASH_REDIS_REST_TOKEN = "upstash-token";
  process.env.DEFAULT_BRANCH = "main";
  process.env.VERCEL_TOKEN = "vercel-token";
  process.env.VERCEL_PROJECT_ID = "prj_chatops";
  process.env.VERCEL_TEAM_ID = "team_chatops";

  mockRedisStore.clear();
  mockAuditLines.length = 0;
  mockWaitUntilTasks.length = 0;
  pullRequest = {
    number: 7,
    state: "open",
    merged_at: null,
    user: { login: GITHUB_USER },
    base: { ref: "main" },
    head: { sha: "a".repeat(40) },
  };
  checkConclusion = "success";
  combinedStatus = { state: "success", statuses: [] };
  mergeResponse = { status: 200, body: { merged: true, sha: "b".repeat(40) } };
  mockFetch = jest.fn(async (url, options = {}) => {
    if (url === "https://hooks.slack.com/actions/test") return slackResponse();
    if (url === "https://slack.com/api/chat.update") return jsonResponse({ ok: true });

    const parsed = new URL(url);
    const path = parsed.pathname;
    if (
      parsed.hostname === "api.vercel.com" &&
      path === "/v7/deployments"
    ) {
      return jsonResponse({
        deployments: [
          {
            id: "dpl_previous123",
            projectId: "prj_chatops",
            target: "production",
            readyState: "READY",
          },
        ],
      });
    }
    if (
      parsed.hostname === "api.vercel.com" &&
      path === "/v1/projects/prj_chatops/rollback/dpl_previous123" &&
      options.method === "POST"
    ) {
      return jsonResponse({}, 201);
    }
    if (path === "/repos/owner/repo/pulls/7" && (options.method || "GET") === "GET") {
      return jsonResponse(pullRequest);
    }
    if (path === `/repos/owner/repo/commits/${"a".repeat(40)}/check-runs`) {
      return jsonResponse({
        check_runs: [
          { name: "unit-tests", status: "completed", conclusion: checkConclusion },
        ],
      });
    }
    if (path === `/repos/owner/repo/commits/${"a".repeat(40)}/status`) {
      return jsonResponse(combinedStatus);
    }
    if (path === "/repos/owner/repo/pulls/7/merge") {
      if (mergeResponse.body.merged === true) {
        pullRequest.state = "closed";
        pullRequest.merged_at = "2026-01-01T00:00:00Z";
      }
      return jsonResponse(mergeResponse.body, mergeResponse.status);
    }
    if (path === "/repos/owner/repo/issues/7/comments") {
      return jsonResponse({ id: 99, body: "Rejected by Reviewer via Slack" });
    }
    if (path === "/repos/owner/repo/pulls/7" && options.method === "PATCH") {
      pullRequest.state = "closed";
      return jsonResponse(pullRequest);
    }
    if (path === "/repos/owner/repo/issues/comments/99" && options.method === "DELETE") {
      return jsonResponse({});
    }
    return jsonResponse({ message: `Unhandled mock request: ${options.method || "GET"} ${path}` }, 404);
  });
  global.fetch = mockFetch;
});

test("successful Actions checks pass when there are no legacy commit statuses", async () => {
  combinedStatus = { state: "pending", statuses: [] };
  await invoke(makePayload());
  await drainWaitUntil();

  expect(mockFetch.mock.calls.some(([url]) => url.endsWith("/pulls/7/merge"))).toBe(true);
});

afterEach(() => {
  delete global.fetch;
});

test("valid approve acknowledges immediately, then squashes the unchanged PR", async () => {
  const payload = makePayload();
  const { res } = await invoke(payload);

  expect(res.statusCode).toBe(200);
  expect(JSON.parse(res.body).text).toMatch(/Request received/);
  expect(mockFetch).not.toHaveBeenCalled();

  await drainWaitUntil();
  const mergeCall = mockFetch.mock.calls.find(([url]) => url.endsWith("/pulls/7/merge"));
  expect(mergeCall).toBeDefined();
  expect(JSON.parse(mergeCall[1].body)).toEqual({
    merge_method: "squash",
    sha: "a".repeat(40),
  });
  expect(mockFetch).toHaveBeenCalledWith(
    "https://hooks.slack.com/actions/test",
    expect.objectContaining({
      body: expect.stringContaining("Approved by Reviewer"),
    }),
  );
  expect(mockAuditLines).toHaveLength(1);
  expect(JSON.parse(mockAuditLines[0])).toMatchObject({
    user: "UAPPROVER",
    action: "approve_pr",
    pr: 7,
    result: "approved_merged",
  });
});

test("valid reject comments and closes the PR without merging", async () => {
  const { res } = await invoke(makePayload({ action: "reject_pr" }));
  expect(res.statusCode).toBe(200);
  await drainWaitUntil();

  expect(mockFetch.mock.calls.some(([url]) => url.endsWith("/issues/7/comments"))).toBe(true);
  expect(mockFetch.mock.calls.some(([url, options]) =>
    url.endsWith("/pulls/7") && options.method === "PATCH",
  )).toBe(true);
  expect(mockFetch.mock.calls.some(([url]) => url.endsWith("/pulls/7/merge"))).toBe(false);
  expect(mockFetch).toHaveBeenCalledWith(
    "https://hooks.slack.com/actions/test",
    expect.objectContaining({ body: expect.stringContaining("Rejected by Reviewer") }),
  );
});

test("unauthorized clicks are ephemeral, audited, and do not call GitHub", async () => {
  const { res } = await invoke(makePayload({ userId: "USTRANGER" }));
  expect(res.statusCode).toBe(200);
  expect(JSON.parse(res.body)).toMatchObject({
    response_type: "ephemeral",
    text: "You are not allowed to approve",
  });
  await drainWaitUntil();
  expect(mockFetch).not.toHaveBeenCalled();
  expect(JSON.parse(mockAuditLines[0]).result).toBe("denied:not_approver");
});

test("PR authors cannot approve their own change", async () => {
  process.env.SLACK_GITHUB_USER_MAP = JSON.stringify({ UAPPROVER: GITHUB_USER });
  const { res } = await invoke(makePayload());
  expect(res.statusCode).toBe(200);
  await drainWaitUntil();

  expect(mockFetch.mock.calls.some(([url]) => url.endsWith("/pulls/7/merge"))).toBe(false);
  expect(mockFetch.mock.calls.some(([url, options]) =>
    url === "https://hooks.slack.com/actions/test" &&
    options.body.includes("You cannot approve your own change"),
  )).toBe(true);
  expect(mockAuditLines.map(JSON.parse).at(-1).result).toBe("denied:self_decision");
});

test("a second decision gets an ephemeral already-decided message and cannot merge twice", async () => {
  const payload = makePayload();
  await invoke(payload);
  await drainWaitUntil();
  const firstMergeCount = mockFetch.mock.calls.filter(([url]) => url.endsWith("/pulls/7/merge")).length;

  await invoke(payload);
  await drainWaitUntil();
  const secondMergeCount = mockFetch.mock.calls.filter(([url]) => url.endsWith("/pulls/7/merge")).length;
  expect(secondMergeCount).toBe(firstMergeCount);
  expect(mockFetch.mock.calls.some(([url, options]) =>
    url === "https://hooks.slack.com/actions/test" &&
    options.body.includes("Already decided by Reviewer"),
  )).toBe(true);
});

test("expired approval updates the original message and does not change the PR", async () => {
  const oldTs = String(Date.now() / 1000 - 31 * 60);
  await invoke(makePayload({ messageTs: oldTs }));
  await drainWaitUntil();

  expect(mockFetch.mock.calls.some(([url]) => url.endsWith("/pulls/7/merge"))).toBe(false);
  expect(mockFetch.mock.calls.some(([url, options]) =>
    url === "https://hooks.slack.com/actions/test" &&
    options.body.includes('"text":"Expired"') &&
    options.body.includes('"blocks":[]'),
  )).toBe(true);
  expect(mockAuditLines.map(JSON.parse).at(-1).result).toBe("expired");
});

test("failed required checks update Slack and leave the PR untouched", async () => {
  checkConclusion = "failure";
  await invoke(makePayload());
  await drainWaitUntil();

  expect(mockFetch.mock.calls.some(([url]) => url.endsWith("/pulls/7/merge"))).toBe(false);
  expect(mockFetch.mock.calls.some(([url, options]) =>
    url === "https://hooks.slack.com/actions/test" &&
    options.body.includes("Required checks are not green"),
  )).toBe(true);
  expect(mockFetch.mock.calls.some(([url, options]) =>
    url.endsWith("/pulls/7") && options.method === "PATCH",
  )).toBe(false);
});

test("merge conflicts update the Slack message without changing the PR", async () => {
  mergeResponse = {
    status: 405,
    body: { message: "Pull Request is not mergeable" },
  };
  await invoke(makePayload());
  await drainWaitUntil();

  expect(mockFetch.mock.calls.some(([url]) => url.endsWith("/pulls/7/merge"))).toBe(true);
  expect(mockFetch.mock.calls.some(([url, options]) =>
    url === "https://hooks.slack.com/actions/test" &&
    options.body.includes("Pull Request is not mergeable") &&
    options.body.includes("The PR was not changed"),
  )).toBe(true);
  expect(mockFetch.mock.calls.some(([url, options]) =>
    url.endsWith("/pulls/7") && options.method === "PATCH",
  )).toBe(false);
});

test("closed PRs get a friendly message and are not changed", async () => {
  pullRequest.state = "closed";
  await invoke(makePayload());
  await drainWaitUntil();

  expect(mockFetch.mock.calls.some(([url]) => url.endsWith("/pulls/7/merge"))).toBe(false);
  expect(mockFetch.mock.calls.some(([url, options]) =>
    url === "https://hooks.slack.com/actions/test" &&
    options.body.includes("This PR is already closed"),
  )).toBe(true);
});

test("a changed PR head makes the approval stale", async () => {
  pullRequest.head.sha = "b".repeat(40);
  await invoke(makePayload());
  await drainWaitUntil();

  expect(mockFetch.mock.calls.some(([url]) => url.endsWith("/pulls/7/merge"))).toBe(false);
  expect(mockFetch.mock.calls.some(([url, options]) =>
    url === "https://hooks.slack.com/actions/test" &&
    options.body.includes("This approval is stale"),
  )).toBe(true);
});

test("authorized uptime rollback calls Vercel and records the deployment in audit", async () => {
  const alertId = "11111111-1111-4111-8111-111111111111";
  mockRedisStore.set(
    `chatops:uptime:rollback:${alertId}`,
    JSON.stringify({
      status: "active",
      project_id: "prj_chatops",
      deployment_id: "dpl_previous123",
    }),
  );
  mockRedisStore.set(
    "chatops:uptime:state",
    JSON.stringify({ status: "down", alert_id: alertId }),
  );

  await invoke(makeRollbackPayload({ alertId }));
  await drainWaitUntil();

  expect(mockFetch.mock.calls.some(([url, options]) =>
    new URL(url).pathname === "/v1/projects/prj_chatops/rollback/dpl_previous123" &&
    options.method === "POST",
  )).toBe(true);
  expect(mockFetch).toHaveBeenCalledWith(
    "https://hooks.slack.com/actions/test",
    expect.objectContaining({ body: expect.stringContaining("Rollback started by Reviewer") }),
  );
  expect(JSON.parse(mockAuditLines.at(-1))).toMatchObject({
    user: "UAPPROVER",
    action: "rollback_vercel",
    deployment: "dpl_previous123",
    result: "rollback_started",
  });
});

test("unauthorized uptime rollback is denied and audited", async () => {
  const { res } = await invoke(makeRollbackPayload({ userId: "USTRANGER" }));
  expect(mockFetch).not.toHaveBeenCalled();
  expect(JSON.parse(res.body)).toMatchObject({
    response_type: "ephemeral",
    text: "You are not allowed to roll back",
  });
  await drainWaitUntil();
  expect(JSON.parse(mockAuditLines.at(-1)).result).toBe("denied:not_approver");
});

test("stale uptime rollback buttons cannot roll back after recovery", async () => {
  const alertId = "11111111-1111-4111-8111-111111111111";
  mockRedisStore.set(
    `chatops:uptime:rollback:${alertId}`,
    JSON.stringify({
      status: "active",
      project_id: "prj_chatops",
      deployment_id: "dpl_previous123",
    }),
  );
  mockRedisStore.set("chatops:uptime:state", JSON.stringify({ status: "up" }));

  await invoke(makeRollbackPayload({ alertId }));
  await drainWaitUntil();

  expect(mockFetch.mock.calls.some(([url]) => new URL(url).hostname === "api.vercel.com")).toBe(false);
  expect(mockFetch.mock.calls.some(([url, options]) =>
    url === "https://hooks.slack.com/actions/test" &&
    options.body.includes("expired or no longer active"),
  )).toBe(true);
  expect(JSON.parse(mockAuditLines.at(-1)).result).toBe("denied:stale_rollback_alert");
});

test("bad Slack signatures return 401 before any work is queued", async () => {
  const { req } = signedRequest(makePayload(), { badSignature: true });
  const res = makeResponse();
  await handler(req, res);

  expect(res.statusCode).toBe(401);
  expect(mockFetch).not.toHaveBeenCalled();
  expect(mockWaitUntilTasks).toHaveLength(1);
});

test("Slack timestamps older than five minutes return 401", async () => {
  const staleTimestamp = String(Math.floor(Date.now() / 1000) - 301);
  const { req } = signedRequest(makePayload(), { timestamp: staleTimestamp });
  const res = makeResponse();
  await handler(req, res);

  expect(res.statusCode).toBe(401);
  expect(mockFetch).not.toHaveBeenCalled();
});
