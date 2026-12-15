"use strict";

const crypto = require("node:crypto");
const { Readable } = require("node:stream");

const mockEntries = [];
const mockTasks = [];

jest.mock("@vercel/functions", () => ({
  waitUntil: (promise) => mockTasks.push(promise),
}));

jest.mock("@upstash/redis", () => ({
  Redis: jest.fn().mockImplementation(() => ({
    lrange: jest.fn(async () => mockEntries),
    lpush: jest.fn(async (_key, value) => mockEntries.unshift(value)),
  })),
}));

const handler = require("./slack-audit");

function signedRequest(fields, { invalidSignature = false } = {}) {
  const rawBody = Buffer.from(new URLSearchParams(fields).toString());
  const timestamp = String(Math.floor(Date.now() / 1000));
  const digest = crypto
    .createHmac("sha256", process.env.SLACK_SIGNING_SECRET)
    .update(Buffer.concat([Buffer.from(`v0:${timestamp}:`), rawBody]))
    .digest("hex");
  return Object.assign(Readable.from([rawBody]), {
    method: "POST",
    headers: {
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": invalidSignature ? "v0=invalid" : `v0=${digest}`,
    },
  });
}

function makeResponse() {
  return {
    setHeader() {},
    end(body) {
      this.body = body;
      this.finished = true;
    },
  };
}

beforeEach(() => {
  process.env.SLACK_SIGNING_SECRET = "test-signing-secret";
  process.env.APPROVER_IDS = "UAPPROVER";
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.example.test";
  process.env.UPSTASH_REDIS_REST_TOKEN = "redis-token";
  mockEntries.length = 0;
  mockTasks.length = 0;
});

test("authorized /audit shows recent events ephemerally", async () => {
  mockEntries.push(
    JSON.stringify({
      user: "UAPPROVER",
      user_name: "Reviewer",
      action: "rollback_vercel",
      deployment: "dpl_previous123",
      result: "rollback_started",
      timestamp: "2026-12-15T10:00:00.000Z",
    }),
  );
  const req = signedRequest({
    command: "/audit",
    user_id: "UAPPROVER",
    user_name: "Reviewer",
  });
  const res = makeResponse();

  await handler(req, res);

  expect(res.statusCode).toBe(200);
  expect(JSON.parse(res.body)).toMatchObject({
    response_type: "ephemeral",
    text: expect.stringContaining("rollback_vercel — deployment dpl_previous123"),
  });
  expect(mockTasks).toHaveLength(1);
  await Promise.all(mockTasks);
});

test("unauthorized /audit is denied and recorded", async () => {
  const req = signedRequest({
    command: "/audit",
    user_id: "USTRANGER",
    user_name: "Visitor",
  });
  const res = makeResponse();

  await handler(req, res);

  expect(res.statusCode).toBe(200);
  expect(JSON.parse(res.body).text).toBe("You are not allowed to view the audit log.");
  await Promise.all(mockTasks);
  expect(JSON.parse(mockEntries[0])).toMatchObject({
    user: "USTRANGER",
    action: "view_audit_log",
    result: "denied:not_approver",
  });
});

test("bad /audit signature returns 401", async () => {
  const req = signedRequest(
    { command: "/audit", user_id: "UAPPROVER" },
    { invalidSignature: true },
  );
  const res = makeResponse();

  await handler(req, res);

  expect(res.statusCode).toBe(401);
  expect(mockTasks).toHaveLength(0);
});
