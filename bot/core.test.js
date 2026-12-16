"use strict";

const { createStore } = require("./store");
const { handleAudit, handleDecision } = require("./core");

const HEAD_SHA = "a".repeat(40);
const MERGE_SHA = "b".repeat(40);
const FIXED_NOW = Date.parse("2026-12-16T12:00:00.000Z");

function makeBody({ userId = "UAPPROVER", actionId = "approve_pr", timestamp = FIXED_NOW / 1000, headSha = HEAD_SHA } = {}) {
  return {
    user: { id: userId, name: userId === "UAPPROVER" ? "Reviewer" : "Guest" },
    user_id: userId,
    user_name: userId === "UAPPROVER" ? "Reviewer" : "Guest",
    channel: { id: "C123" },
    message: { ts: String(timestamp) },
    actions: [{ value: JSON.stringify({ repo: "owner/repo", pr_number: 7, head_sha: headSha }) }],
    action_id: actionId,
  };
}

function makeHarness() {
  const store = createStore(":memory:");
  const pullRequest = {
    number: 7,
    state: "open",
    merged_at: null,
    user: { login: "developer" },
    base: { ref: "main" },
    head: { sha: HEAD_SHA },
  };
  const github = {
    getPullRequest: jest.fn(async () => pullRequest),
    assertRequiredChecksGreen: jest.fn(async () => undefined),
    mergePullRequest: jest.fn(async () => ({ merged: true, sha: MERGE_SHA })),
    commentOnPullRequest: jest.fn(async () => ({ id: 21 })),
    closePullRequest: jest.fn(async () => ({ state: "closed", merged_at: null })),
    deleteIssueComment: jest.fn(async () => ({})),
  };
  const client = { chat: { update: jest.fn(async () => ({ ok: true })) } };
  const respond = jest.fn(async () => undefined);
  const config = {
    repository: "owner/repo",
    approverIds: new Set(["UAPPROVER"]),
    slackGithubUserMap: { UAPPROVER: "release-approver" },
    defaultBranch: "main",
    requiredChecks: ["Gitleaks secret scan", "Unit tests and coverage", "npm audit", "Build and scan image and dependencies"],
    approvalTtlMinutes: 30,
  };
  const runDecision = (body = makeBody(), actionId = "approve_pr") =>
    handleDecision({ actionId, body, client, respond, config, github, store, now: () => FIXED_NOW });

  return { store, pullRequest, github, client, respond, config, runDecision };
}

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

test("allowed approver squash-merges the unchanged PR and records the merge", async () => {
  const harness = makeHarness();
  await harness.runDecision();

  expect(harness.github.mergePullRequest).toHaveBeenCalledWith("owner/repo", 7, HEAD_SHA);
  expect(harness.client.chat.update).toHaveBeenCalledWith(expect.objectContaining({
    text: expect.stringContaining(`https://github.com/owner/repo/commit/${MERGE_SHA}`),
    blocks: [],
  }));
  expect(harness.store.latestAudit(1)[0]).toMatchObject({
    user: "UAPPROVER",
    user_name: "Reviewer",
    action: "approve_pr",
    pr: 7,
    result: "approved_merged",
  });
  harness.store.close();
});

test("allowed approver comments and closes a rejected PR without merging", async () => {
  const harness = makeHarness();
  await harness.runDecision(makeBody(), "reject_pr");

  expect(harness.github.commentOnPullRequest).toHaveBeenCalledWith(
    "owner/repo",
    7,
    "Rejected by Reviewer via Slack",
  );
  expect(harness.github.closePullRequest).toHaveBeenCalledWith("owner/repo", 7);
  expect(harness.github.mergePullRequest).not.toHaveBeenCalled();
  expect(harness.store.latestAudit(1)[0].result).toBe("rejected_closed");
  harness.store.close();
});

test("non-approver receives a private denial and cannot call GitHub", async () => {
  const harness = makeHarness();
  await harness.runDecision(makeBody({ userId: "UGUEST" }));

  expect(harness.respond).toHaveBeenCalledWith(expect.objectContaining({
    response_type: "ephemeral",
    text: expect.stringContaining("not allowed"),
  }));
  expect(harness.github.getPullRequest).not.toHaveBeenCalled();
  expect(harness.client.chat.update).not.toHaveBeenCalled();
  expect(harness.store.latestAudit(1)[0].result).toBe("denied:not_approver");
  harness.store.close();
});

test("PR author is denied before checks or merge", async () => {
  const harness = makeHarness();
  harness.config.slackGithubUserMap.UAPPROVER = "developer";
  await harness.runDecision();

  expect(harness.respond).toHaveBeenCalledWith(expect.objectContaining({ text: "You cannot decide on your own change." }));
  expect(harness.github.assertRequiredChecksGreen).not.toHaveBeenCalled();
  expect(harness.github.mergePullRequest).not.toHaveBeenCalled();
  expect(harness.store.latestAudit(1)[0].result).toBe("denied:self_decision");
  harness.store.close();
});

test("unmapped approver is denied without changing the card", async () => {
  const harness = makeHarness();
  delete harness.config.slackGithubUserMap.UAPPROVER;
  await harness.runDecision();

  expect(harness.github.getPullRequest).not.toHaveBeenCalled();
  expect(harness.client.chat.update).not.toHaveBeenCalled();
  expect(harness.store.latestAudit(1)[0].result).toBe("denied:unmapped_github_user");
  harness.store.close();
});

test("expired request is denied privately and leaves the original card unchanged", async () => {
  const harness = makeHarness();
  await harness.runDecision(makeBody({ timestamp: FIXED_NOW / 1000 - 31 * 60 }));

  expect(harness.respond).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("expired") }));
  expect(harness.client.chat.update).not.toHaveBeenCalled();
  expect(harness.github.mergePullRequest).not.toHaveBeenCalled();
  expect(harness.store.latestAudit(1)[0].result).toBe("expired");
  harness.store.close();
});

test("changed PR head is privately refused", async () => {
  const harness = makeHarness();
  harness.pullRequest.head.sha = "c".repeat(40);
  await harness.runDecision();

  expect(harness.respond).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("has changed") }));
  expect(harness.client.chat.update).not.toHaveBeenCalled();
  expect(harness.github.mergePullRequest).not.toHaveBeenCalled();
  expect(harness.store.latestAudit(1)[0].result).toBe("denied:stale_or_closed_pr");
  harness.store.close();
});

test("closed or wrongly targeted PR is privately refused", async () => {
  const harness = makeHarness();
  harness.pullRequest.state = "closed";
  await harness.runDecision();

  expect(harness.github.assertRequiredChecksGreen).not.toHaveBeenCalled();
  expect(harness.github.mergePullRequest).not.toHaveBeenCalled();
  expect(harness.store.latestAudit(1)[0].result).toBe("denied:stale_or_closed_pr");
  harness.store.close();
});

test("failed required checks update the card with the reason and do not change the PR", async () => {
  const harness = makeHarness();
  harness.github.assertRequiredChecksGreen.mockRejectedValue(new Error("npm audit: failure"));
  await harness.runDecision();

  expect(harness.client.chat.update).toHaveBeenCalledWith(expect.objectContaining({
    text: expect.stringContaining("npm audit: failure"),
    blocks: [],
  }));
  expect(harness.github.mergePullRequest).not.toHaveBeenCalled();
  expect(harness.github.closePullRequest).not.toHaveBeenCalled();
  expect(harness.store.latestAudit(1)[0].result).toContain("failed:npm audit");
  harness.store.close();
});

test("merge conflict updates the card and leaves the PR untouched", async () => {
  const harness = makeHarness();
  harness.github.mergePullRequest.mockRejectedValue(new Error("Pull Request is not mergeable"));
  await harness.runDecision();

  expect(harness.client.chat.update).toHaveBeenCalledWith(expect.objectContaining({
    text: expect.stringContaining("Pull Request is not mergeable"),
    blocks: [],
  }));
  expect(harness.github.closePullRequest).not.toHaveBeenCalled();
  expect(harness.store.latestAudit(1)[0].result).toContain("failed:Pull Request is not mergeable");
  harness.store.close();
});

test("second click after a decision is denied and cannot perform a second merge", async () => {
  const harness = makeHarness();
  const body = makeBody();
  await harness.runDecision(body);
  await harness.runDecision(body);

  expect(harness.github.mergePullRequest).toHaveBeenCalledTimes(1);
  expect(harness.respond).toHaveBeenCalledWith(expect.objectContaining({
    text: "Already decided by Reviewer.",
  }));
  expect(harness.store.latestAudit(2).map((event) => event.result)).toEqual([
    "denied:already_decided",
    "approved_merged",
  ]);
  harness.store.close();
});

test("atomic SQLite lock lets only one concurrent click merge", async () => {
  const harness = makeHarness();
  const body = makeBody();
  await Promise.all([harness.runDecision(body), harness.runDecision(body)]);

  expect(harness.github.mergePullRequest).toHaveBeenCalledTimes(1);
  expect(harness.store.latestAudit(2).map((event) => event.result).sort()).toEqual([
    "approved_merged",
    "denied:already_decided",
  ]);
  harness.store.close();
});

test("reject close failure removes the rejection comment and reports failure", async () => {
  const harness = makeHarness();
  harness.github.closePullRequest.mockRejectedValue(new Error("GitHub branch rule blocked close"));
  await harness.runDecision(makeBody(), "reject_pr");

  expect(harness.github.deleteIssueComment).toHaveBeenCalledWith("owner/repo", 21);
  expect(harness.client.chat.update).toHaveBeenCalledWith(expect.objectContaining({
    text: expect.stringContaining("GitHub branch rule blocked close"),
  }));
  expect(harness.store.latestAudit(1)[0].result).toContain("failed:GitHub branch rule blocked close");
  harness.store.close();
});

test("approver /audit privately receives the latest ten entries", async () => {
  const harness = makeHarness();
  for (let index = 0; index < 12; index += 1) {
    await harness.store.addAudit({
      user: "UAPPROVER",
      user_name: "Reviewer",
      action: "approve_pr",
      pr: index + 1,
      result: "approved_merged",
      timestamp: new Date(FIXED_NOW + index).toISOString(),
    });
  }
  await handleAudit({
    body: { user_id: "UAPPROVER", user_name: "Reviewer" },
    respond: harness.respond,
    config: harness.config,
    store: harness.store,
    now: () => FIXED_NOW,
  });

  const message = harness.respond.mock.calls[0][0];
  expect(message.response_type).toBe("ephemeral");
  expect(message.text).toContain("PR #12");
  expect(message.text).toContain("PR #3");
  expect(message.text).not.toContain("PR #2 |");
  harness.store.close();
});

test("non-approver /audit is denied privately and recorded", async () => {
  const harness = makeHarness();
  await handleAudit({
    body: { user_id: "UGUEST", user_name: "Guest" },
    respond: harness.respond,
    config: harness.config,
    store: harness.store,
    now: () => FIXED_NOW,
  });

  expect(harness.respond).toHaveBeenCalledWith(expect.objectContaining({
    response_type: "ephemeral",
    text: "You are not allowed to view the audit log.",
  }));
  expect(harness.store.latestAudit(1)[0].result).toBe("denied:not_approver");
  harness.store.close();
});