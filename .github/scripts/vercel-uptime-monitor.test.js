"use strict";

const {
  STATE_KEY,
  runMonitor,
} = require("./vercel-uptime-monitor");

function response(value, { status = 200, text } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 400 ? "Request failed" : "OK",
    json: async () => value,
    text: async () => text ?? JSON.stringify(value),
  };
}

function fakeRedis(initial = {}) {
  const values = new Map(Object.entries(initial));
  const lists = new Map();
  return {
    values,
    lists,
    get: jest.fn(async (key) => values.get(key) || null),
    set: jest.fn(async (key, value) => {
      values.set(key, value);
      return "OK";
    }),
    lpush: jest.fn(async (key, value) => {
      const entries = lists.get(key) || [];
      entries.unshift(value);
      lists.set(key, entries);
      return entries.length;
    }),
  };
}

function config() {
  return {
    UPTIME_CHECK_URL: "https://app.example.test/health",
    VERCEL_TOKEN: "vercel-token",
    VERCEL_PROJECT_ID: "prj_chatops",
    VERCEL_TEAM_ID: "team_chatops",
    SLACK_BOT_TOKEN: "xoxb-test",
    SLACK_CHANNEL_ID: "C123",
    UPSTASH_REDIS_REST_URL: "https://redis.example.test",
    UPSTASH_REDIS_REST_TOKEN: "redis-token",
  };
}

function mockFetch({ healthStatus = 503 } = {}) {
  const calls = [];
  const fetchImpl = jest.fn(async (input, options = {}) => {
    const url = new URL(input);
    calls.push({ url, options });
    if (url.hostname === "app.example.test") {
      return response({}, { status: healthStatus });
    }
    if (url.hostname === "api.vercel.com" && url.pathname === "/v7/deployments") {
      return response({
        deployments: [
          {
            id: "dpl_previous123",
            projectId: "prj_chatops",
            target: "production",
            readyState: "READY",
            createdAt: 123,
          },
        ],
      });
    }
    if (url.hostname === "slack.com" && url.pathname.endsWith("/chat.postMessage")) {
      return response({ ok: true, ts: "1712345678.000100" });
    }
    if (url.hostname === "slack.com" && url.pathname.endsWith("/chat.update")) {
      return response({ ok: true });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  fetchImpl.calls = calls;
  return fetchImpl;
}

test("posts one DOWN alert after two failed checks with a Vercel rollback button", async () => {
  const redis = fakeRedis();
  const fetchImpl = mockFetch();
  const env = config();

  const first = await runMonitor({
    env,
    redis,
    fetchImpl,
    now: new Date("2026-01-01T00:00:00Z"),
  });
  expect(first).toEqual({ status: "unknown", transition: null });
  expect(fetchImpl.calls.some(({ url }) => url.hostname === "slack.com")).toBe(false);

  const second = await runMonitor({
    env,
    redis,
    fetchImpl,
    now: new Date("2026-01-01T00:05:00Z"),
  });

  expect(second).toEqual({ status: "down", transition: "down" });
  const downMessage = fetchImpl.calls.find(
    ({ url }) => url.hostname === "slack.com" && url.pathname.endsWith("/chat.postMessage"),
  );
  const blocks = JSON.parse(downMessage.options.body).blocks;
  expect(blocks[0].text.text).toContain("DOWN");
  expect(blocks[1].elements[0]).toMatchObject({
    action_id: "rollback_vercel",
    text: { text: "Rollback production" },
  });

  const state = JSON.parse(redis.values.get(STATE_KEY));
  const context = JSON.parse(
    redis.values.get(`chatops:uptime:rollback:${state.alert_id}`),
  );
  expect(context).toMatchObject({
    status: "active",
    project_id: "prj_chatops",
    deployment_id: "dpl_previous123",
  });
  expect(JSON.parse(redis.lists.get("chatops:approval:audit")[0])).toMatchObject({
    action: "uptime_down",
    result: "down_alert_posted",
  });
});

test("does not repeat DOWN alerts while the same outage continues", async () => {
  const previous = {
    status: "down",
    failure_count: 2,
    alert_id: "11111111-1111-4111-8111-111111111111",
    alert_message_ts: "1712345678.000100",
    rollback_deployment_id: "dpl_previous123",
  };
  const redis = fakeRedis({ [STATE_KEY]: JSON.stringify(previous) });
  const fetchImpl = mockFetch();

  const result = await runMonitor({
    env: config(),
    redis,
    fetchImpl,
    now: new Date("2026-01-01T00:10:00Z"),
  });

  expect(result).toEqual({ status: "down", transition: null });
  expect(fetchImpl.calls.some(({ url }) => url.hostname === "slack.com")).toBe(false);
});

test("still alerts DOWN without a rollback button when no previous deployment exists", async () => {
  const redis = fakeRedis();
  const fetchImpl = jest.fn(async (input) => {
    const url = new URL(input);
    if (url.hostname === "app.example.test") return response({}, { status: 503 });
    if (url.hostname === "api.vercel.com") return response({ deployments: [] });
    if (url.hostname === "slack.com") {
      return response({ ok: true, ts: "1712345678.000100" });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const env = config();

  await runMonitor({ env, redis, fetchImpl, now: new Date("2026-01-01T00:00:00Z") });
  await runMonitor({ env, redis, fetchImpl, now: new Date("2026-01-01T00:05:00Z") });

  const downMessage = fetchImpl.mock.calls
    .map(([input, options]) => ({ url: new URL(input), options }))
    .find(({ url }) => url.hostname === "slack.com");
  const blocks = JSON.parse(downMessage.options.body).blocks;
  expect(blocks.some((block) => block.type === "actions")).toBe(false);
  expect(blocks.at(-1).elements[0].text).toContain(
    "No eligible previous production deployment",
  );
});

test("posts RECOVERED and removes the rollback button after a healthy check", async () => {
  const previous = {
    status: "down",
    failure_count: 3,
    alert_id: "11111111-1111-4111-8111-111111111111",
    alert_message_ts: "1712345678.000100",
    rollback_deployment_id: "dpl_previous123",
  };
  const redis = fakeRedis({ [STATE_KEY]: JSON.stringify(previous) });
  const fetchImpl = mockFetch({ healthStatus: 200 });

  const result = await runMonitor({
    env: config(),
    redis,
    fetchImpl,
    now: new Date("2026-01-01T00:15:00Z"),
  });

  expect(result).toEqual({ status: "up", transition: "recovered" });
  const update = fetchImpl.calls.find(
    ({ url }) => url.hostname === "slack.com" && url.pathname.endsWith("/chat.update"),
  );
  expect(JSON.parse(update.options.body)).toMatchObject({
    text: "Resolved — production uptime has recovered.",
    blocks: [],
  });
  const postedMessages = fetchImpl.calls
    .filter(({ url }) => url.hostname === "slack.com" && url.pathname.endsWith("/chat.postMessage"))
    .map(({ options }) => JSON.parse(options.body));
  expect(postedMessages).toHaveLength(1);
  expect(postedMessages[0].text).toContain("RECOVERED");
  expect(JSON.parse(redis.values.get(STATE_KEY))).toMatchObject({
    status: "up",
    failure_count: 0,
  });
  expect(JSON.parse(redis.lists.get("chatops:approval:audit")[0])).toMatchObject({
    action: "uptime_recovered",
    result: "recovery_alert_posted",
  });
});
