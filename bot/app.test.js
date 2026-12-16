"use strict";

const { createBot } = require("./app");

function validEnv() {
  return {
    SLACK_BOT_TOKEN: "xoxb-test-token",
    SLACK_APP_TOKEN: "xapp-test-token",
    GITHUB_TOKEN: "github-test-token",
    GITHUB_REPOSITORY: "owner/repo",
    APPROVER_IDS: "UAPPROVER",
    SLACK_GITHUB_USER_MAP: '{"UAPPROVER":"release-approver"}',
    REQUIRED_CHECKS: "CI tests",
    APPROVAL_TTL_MINUTES: "30",
  };
}

test("bot registers both decision actions and /audit with Socket Mode enabled", () => {
  const registrations = { actions: {}, commands: {}, options: null };
  const app = {
    action: jest.fn((id, handler) => { registrations.actions[id] = handler; }),
    command: jest.fn((name, handler) => { registrations.commands[name] = handler; }),
    error: jest.fn(),
  };
  createBot({
    env: validEnv(),
    appFactory: (options) => {
      registrations.options = options;
      return app;
    },
    githubFactory: () => ({}),
    storeFactory: () => ({}),
  });

  expect(registrations.options.socketMode).toBe(true);
  expect(registrations.options.appToken).toBe("xapp-test-token");
  expect(Object.keys(registrations.actions).sort()).toEqual(["approve_pr", "reject_pr"]);
  expect(registrations.commands["/audit"]).toBeDefined();
});

test("action acknowledges before calling GitHub or Slack work", async () => {
  const events = [];
  let actionHandler;
  const app = {
    action: jest.fn((id, handler) => { if (id === "approve_pr") actionHandler = handler; }),
    command: jest.fn(),
    error: jest.fn(),
  };
  createBot({
    env: validEnv(),
    appFactory: () => app,
    githubFactory: () => ({
      getPullRequest: jest.fn(async () => {
        events.push("github");
        return { state: "open", user: { login: "author" }, base: { ref: "main" }, head: { sha: "a".repeat(40) } };
      }),
      assertRequiredChecksGreen: jest.fn(async () => undefined),
      mergePullRequest: jest.fn(async () => ({ sha: "b".repeat(40) })),
    }),
    storeFactory: () => ({
      claimDecision: () => ({ claimed: true }),
      finishDecision: () => undefined,
      addAudit: () => undefined,
    }),
  });

  await actionHandler({
    ack: jest.fn(async () => { events.push("ack"); }),
    body: {
      user: { id: "UAPPROVER", name: "Reviewer" },
      channel: { id: "C123" },
      message: { ts: String(Date.now() / 1000) },
      actions: [{ value: JSON.stringify({ repo: "owner/repo", pr_number: 7, head_sha: "a".repeat(40) }) }],
    },
    client: { chat: { update: jest.fn(async () => undefined) } },
    respond: jest.fn(async () => undefined),
  });

  expect(events[0]).toBe("ack");
  expect(events).toContain("github");
});

test("/audit acknowledges before reading the store", async () => {
  const events = [];
  let commandHandler;
  const app = {
    action: jest.fn(),
    command: jest.fn((name, handler) => { if (name === "/audit") commandHandler = handler; }),
    error: jest.fn(),
  };
  createBot({
    env: validEnv(),
    appFactory: () => app,
    githubFactory: () => ({}),
    storeFactory: () => ({
      addAudit: () => events.push("audit-write"),
      latestAudit: () => {
        events.push("read");
        return [];
      },
    }),
  });

  await commandHandler({
    ack: jest.fn(async () => { events.push("ack"); }),
    body: { user_id: "UAPPROVER", user_name: "Reviewer" },
    respond: jest.fn(async () => undefined),
  });

  expect(events[0]).toBe("ack");
  expect(events).toContain("read");
});

test.each(["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "GITHUB_TOKEN"])(
  "bot refuses to initialize when %s is missing",
  (tokenName) => {
    const env = validEnv();
    delete env[tokenName];
    const appFactory = jest.fn();

    expect(() => createBot({ env, appFactory })).toThrow(tokenName);
    expect(appFactory).not.toHaveBeenCalled();
  },
);

test("bot rejects malformed identity and check configuration", () => {
  const env = validEnv();
  env.SLACK_GITHUB_USER_MAP = "not-json";
  expect(() => createBot({ env })).toThrow("SLACK_GITHUB_USER_MAP must be valid JSON");
});