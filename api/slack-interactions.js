"use strict";

const crypto = require("node:crypto");
const { waitUntil } = require("@vercel/functions");
const { Redis } = require("@upstash/redis");
const {
  readRawBody,
  verifySlackSignature,
  SLACK_CLOCK_SKEW_SECONDS,
} = require("./slack-security");

const APPROVAL_WINDOW_SECONDS = 30 * 60;
const DECISION_TTL_SECONDS = 90 * 24 * 60 * 60;
const AUDIT_LIST_KEY = "chatops:approval:audit";
const UPTIME_STATE_KEY = "chatops:uptime:state";
const UPTIME_ROLLBACK_PREFIX = "chatops:uptime:rollback:";
const UPTIME_ROLLBACK_LOCK_PREFIX = "chatops:uptime:rollback-lock:";

class RequestError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

function sendJson(res, statusCode, value) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(value));
}

function parseSlackPayload(rawBody) {
  const encodedPayload = new URLSearchParams(rawBody.toString("utf8")).get("payload");
  if (!encodedPayload) {
    throw new RequestError("Slack payload is missing.");
  }
  try {
    return JSON.parse(encodedPayload);
  } catch (error) {
    throw new RequestError(`Slack payload is invalid JSON: ${error.message}`);
  }
}

function parseButtonValue(action) {
  if (!action || typeof action.value !== "string") {
    throw new RequestError("Approval button value is missing.");
  }
  let value;
  try {
    value = JSON.parse(action.value);
  } catch (error) {
    throw new RequestError(`Approval button value is invalid JSON: ${error.message}`);
  }

  const expectedRepository = process.env.GITHUB_REPOSITORY;
  const prNumber = Number(value.pr_number);
  if (
    !expectedRepository ||
    value.repo !== expectedRepository ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    typeof value.head_sha !== "string" ||
    !/^[0-9a-f]{40}$/.test(value.head_sha)
  ) {
    throw new RequestError("Approval button does not identify a valid PR in this repository.");
  }
  return {
    repo: value.repo,
    prNumber,
    headSha: value.head_sha,
  };
}

function parseRollbackButton(action) {
  if (!action || typeof action.value !== "string") {
    throw new RequestError("Rollback button value is missing.");
  }
  let value;
  try {
    value = JSON.parse(action.value);
  } catch (error) {
    throw new RequestError(`Rollback button value is invalid JSON: ${error.message}`);
  }
  if (
    !value ||
    typeof value.alert_id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value.alert_id,
    )
  ) {
    throw new RequestError("Rollback button does not identify a valid uptime alert.");
  }
  return { alertId: value.alert_id };
}

function getApproverIds() {
  return new Set(
    (process.env.APPROVER_IDS || "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
}

function getSlackGithubUserMap() {
  let mapping;
  try {
    mapping = JSON.parse(process.env.SLACK_GITHUB_USER_MAP || "{}");
  } catch (error) {
    throw new Error(`SLACK_GITHUB_USER_MAP must be valid JSON: ${error.message}`);
  }
  if (!mapping || Array.isArray(mapping) || typeof mapping !== "object") {
    throw new Error("SLACK_GITHUB_USER_MAP must be a JSON object.");
  }
  return mapping;
}

function getRedis() {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    throw new Error("UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are required.");
  }
  return new Redis({ url, token });
}

function getMessageKey(payload) {
  const channelId = payload.channel && payload.channel.id;
  const messageTs = payload.message && payload.message.ts;
  if (!channelId || !messageTs) {
    throw new RequestError("Slack message identity is missing.");
  }
  const digest = crypto
    .createHash("sha256")
    .update(`${channelId}:${messageTs}`)
    .digest("hex");
  return `chatops:approval:decision:${digest}`;
}

function auditRecord({ userId, userName, action, prNumber, result, deploymentId }) {
  const record = {
    user: userId || "unknown",
    user_name: userName || "",
    action: action || "unknown",
    pr: Number.isSafeInteger(prNumber) ? prNumber : null,
    result,
    timestamp: new Date().toISOString(),
  };
  if (deploymentId) record.deployment = deploymentId;
  return record;
}

async function writeAudit(record) {
  const line = JSON.stringify(record);
  console.log(line);
  try {
    await getRedis().lpush(AUDIT_LIST_KEY, line);
  } catch (error) {
    console.error(`Persistent audit write failed: ${error.message}`);
  }
}

function queueAudit(record) {
  waitUntil(writeAudit(record));
}

function getResponseUrl(payload) {
  const responseUrl = payload.response_url;
  let parsed;
  try {
    parsed = new URL(responseUrl);
  } catch {
    throw new RequestError("Slack response_url is invalid.");
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "hooks.slack.com") {
    throw new RequestError("Slack response_url has an unexpected host.");
  }
  return parsed.toString();
}

async function postResponseUrl(responseUrl, body) {
  const response = await fetch(responseUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  if (!response.ok || text.toLowerCase().includes("expired_url")) {
    throw new Error(`Slack response_url failed (${response.status}): ${text.slice(0, 300)}`);
  }
}

async function postEphemeral(responseUrl, text) {
  await postResponseUrl(responseUrl, {
    response_type: "ephemeral",
    replace_original: false,
    text,
  });
}

async function updateOriginal(payload, responseUrl, text) {
  try {
    await postResponseUrl(responseUrl, {
      replace_original: true,
      text,
      blocks: [],
    });
    return;
  } catch (responseUrlError) {
    const channel = payload.channel && payload.channel.id;
    const ts = payload.message && payload.message.ts;
    const token = process.env.SLACK_BOT_TOKEN;
    if (!channel || !ts || !token) {
      throw responseUrlError;
    }

    const response = await fetch("https://slack.com/api/chat.update", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify({ channel, ts, text, blocks: [] }),
      signal: AbortSignal.timeout(10_000),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) {
      throw new Error(
        `Slack message update failed: ${result.error || response.statusText}; ` +
          `response_url: ${responseUrlError.message}`,
      );
    }
  }
}

function githubHeaders() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    throw new Error("GITHUB_TOKEN is not configured.");
  }
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
  };
}

async function githubRequest(repo, path, { method = "GET", body } = {}) {
  const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    method,
    headers: githubHeaders(),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  let result = {};
  if (text) {
    try {
      result = JSON.parse(text);
    } catch {
      result = { message: text };
    }
  }
  if (!response.ok) {
    const detail = result.message || response.statusText || "GitHub API request failed";
    throw new Error(`GitHub API ${response.status}: ${detail}`);
  }
  return result;
}

function vercelApiUrl(path) {
  const url = new URL(path, "https://api.vercel.com");
  if (process.env.VERCEL_TEAM_ID) {
    url.searchParams.set("teamId", process.env.VERCEL_TEAM_ID);
  }
  return url;
}

async function vercelRequest(path, { method = "GET" } = {}) {
  const token = process.env.VERCEL_TOKEN;
  if (!token || !process.env.VERCEL_PROJECT_ID) {
    throw new Error("VERCEL_TOKEN and VERCEL_PROJECT_ID must be configured.");
  }
  const response = await fetch(vercelApiUrl(path), {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(10_000),
  });
  const text = await response.text();
  let result = {};
  if (text) {
    try {
      result = JSON.parse(text);
    } catch {
      result = { message: text };
    }
  }
  if (!response.ok) {
    throw new Error(
      `Vercel API ${response.status}: ${result.error?.message || result.message || response.statusText}`,
    );
  }
  return result;
}

function requiredChecks() {
  const checks = (process.env.REQUIRED_CHECKS || "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (checks.length === 0) {
    throw new Error("REQUIRED_CHECKS must list the required GitHub check names.");
  }
  return checks;
}

async function assertChecksGreen(repo, headSha) {
  const [checkRuns, combinedStatus] = await Promise.all([
    githubRequest(repo, `/commits/${headSha}/check-runs?per_page=100`),
    githubRequest(repo, `/commits/${headSha}/status`),
  ]);
  const latestByName = new Map();
  const sortedRuns = [...(checkRuns.check_runs || [])].sort((left, right) => {
    const leftTime = Date.parse(left.started_at || left.completed_at || left.created_at || "");
    const rightTime = Date.parse(right.started_at || right.completed_at || right.created_at || "");
    return rightTime - leftTime;
  });
  for (const run of sortedRuns) {
    if (!latestByName.has(run.name)) {
      latestByName.set(run.name, run);
    }
  }

  const failures = [];
  for (const name of requiredChecks()) {
    const run = latestByName.get(name);
    if (!run) {
      failures.push(`${name}: missing`);
    } else if (run.status !== "completed" || run.conclusion !== "success") {
      failures.push(`${name}: ${run.conclusion || run.status}`);
    }
  }
  if ((combinedStatus.statuses || []).length > 0 && combinedStatus.state !== "success") {
    failures.push(`commit statuses: ${combinedStatus.state || "missing"}`);
  }
  if (failures.length) {
    throw new Error(`Required checks are not green (${failures.join("; ")}).`);
  }
}

function getSlackMessageAge(payload) {
  const messageTs = Number(payload.message && payload.message.ts);
  if (!Number.isFinite(messageTs) || messageTs <= 0) {
    throw new Error("The Slack approval message has no valid timestamp.");
  }
  const ageSeconds = Date.now() / 1000 - messageTs;
  if (ageSeconds < -SLACK_CLOCK_SKEW_SECONDS) {
    throw new Error("The Slack approval message timestamp is in the future.");
  }
  return ageSeconds;
}

function formatTime() {
  return new Date().toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

async function updateDecision(redis, key, decision, result) {
  await redis.set(
    key,
    JSON.stringify({ ...decision, result, updated_at: new Date().toISOString() }),
    { ex: DECISION_TTL_SECONDS },
  );
}

function readDecision(value) {
  if (!value) return null;
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return { user_name: "another approver" };
    }
  }
  return value;
}

async function reportFailure(payload, responseUrl, actionName, message) {
  const prefix = actionName === "approve_pr" ? "Approval failed" : "Rejection failed";
  const result =
    actionName === "approve_pr"
      ? `${message}. The PR was not changed.`
      : `${message}. The PR was not closed.`;
  try {
    await updateOriginal(payload, responseUrl, `${prefix}: ${result}`);
  } catch (error) {
    console.error(`Could not update Slack after ${prefix.toLowerCase()}: ${error.message}`);
  }
}

async function processInteraction({
  payload,
  responseUrl,
  actionName,
  userId,
  userName,
  button,
}) {
  let result = "processing_failed";
  let decisionKey;
  let decision;
  let redis;

  try {
    const userMap = getSlackGithubUserMap();
    const githubUser = userMap[userId];
    if (typeof githubUser !== "string" || !githubUser.trim()) {
      await postEphemeral(
        responseUrl,
        "Your Slack account is not mapped to a GitHub user; no action was taken.",
      ).catch((error) => console.error(`Could not send Slack denial: ${error.message}`));
      result = "denied:unmapped_github_user";
      return;
    }

    const pr = await githubRequest(button.repo, `/pulls/${button.prNumber}`);
    if (typeof (pr.user && pr.user.login) !== "string" || !pr.user.login) {
      throw new Error("GitHub did not return the PR author; no action was taken.");
    }
    if (githubUser.trim().toLowerCase() === String(pr.user.login).toLowerCase()) {
      const text =
        actionName === "approve_pr"
          ? "You cannot approve your own change"
          : "You cannot reject your own change";
      await postEphemeral(responseUrl, text).catch((error) =>
        console.error(`Could not send Slack denial: ${error.message}`),
      );
      result = "denied:self_decision";
      return;
    }

    const ageSeconds = getSlackMessageAge(payload);
    if (ageSeconds >= APPROVAL_WINDOW_SECONDS) {
      await updateOriginal(payload, responseUrl, "Expired");
      result = "expired";
      return;
    }

    if (pr.state !== "open" || pr.merged_at) {
      try {
        redis = getRedis();
        decisionKey = getMessageKey(payload);
        const existing = readDecision(await redis.get(decisionKey));
        if (existing) {
          await postEphemeral(
            responseUrl,
            `Already decided by ${existing.user_name || "another approver"}`,
          ).catch((error) =>
            console.error(`Could not send duplicate-click notice: ${error.message}`),
          );
          result = "denied:already_decided";
          return;
        }
      } catch (error) {
        console.error(`Could not check prior Slack decision: ${error.message}`);
      }
      const message = pr.merged_at
        ? "This PR was already merged; no action was taken."
        : "This PR is already closed; no action was taken.";
      await updateOriginal(payload, responseUrl, message);
      result = pr.merged_at ? "pr_already_merged" : "pr_already_closed";
      return;
    }
    if (pr.base.ref !== (process.env.DEFAULT_BRANCH || "main")) {
      await updateOriginal(
        payload,
        responseUrl,
        `This PR does not target ${process.env.DEFAULT_BRANCH || "main"}; no action was taken.`,
      );
      result = "denied:wrong_base_branch";
      return;
    }
    if (pr.head.sha !== button.headSha) {
      await updateOriginal(
        payload,
        responseUrl,
        "This approval is stale because the PR changed. No action was taken.",
      );
      result = "denied:stale_head_sha";
      return;
    }

    await assertChecksGreen(button.repo, button.headSha);

    redis = getRedis();
    decisionKey = getMessageKey(payload);
    const existing = readDecision(await redis.get(decisionKey));
    if (existing) {
      await postEphemeral(
        responseUrl,
        `Already decided by ${existing.user_name || "another approver"}`,
      ).catch((error) => console.error(`Could not send duplicate-click notice: ${error.message}`));
      result = "denied:already_decided";
      return;
    }

    decision = {
      action: actionName,
      user_id: userId,
      user_name: userName,
      pr: button.prNumber,
      result: "processing",
      timestamp: new Date().toISOString(),
    };
    const claimed = await redis.set(decisionKey, JSON.stringify(decision), {
      nx: true,
      ex: DECISION_TTL_SECONDS,
    });
    if (claimed !== "OK") {
      const winner = readDecision(await redis.get(decisionKey));
      await postEphemeral(
        responseUrl,
        `Already decided by ${(winner && winner.user_name) || "another approver"}`,
      ).catch((error) => console.error(`Could not send duplicate-click notice: ${error.message}`));
      result = "denied:already_decided";
      return;
    }

    if (actionName === "approve_pr") {
      const merge = await githubRequest(button.repo, `/pulls/${button.prNumber}/merge`, {
        method: "PUT",
        body: { merge_method: "squash", sha: button.headSha },
      });
      if (merge.merged !== true) {
        throw new Error(merge.message || "GitHub did not merge the PR.");
      }
      result = "approved_merged";
      await updateDecision(redis, decisionKey, decision, result).catch((error) =>
        console.error(`Could not update decision record: ${error.message}`),
      );
      await updateOriginal(
        payload,
        responseUrl,
        `Approved by ${userName} at ${formatTime()}, merging...`,
      ).catch((error) =>
        console.error(`PR merged, but Slack message update failed: ${error.message}`),
      );
      return;
    }

    const comment = await githubRequest(
      button.repo,
      `/issues/${button.prNumber}/comments`,
      {
        method: "POST",
        body: { body: `Rejected by ${userName} via Slack` },
      },
    );
    try {
      await githubRequest(button.repo, `/pulls/${button.prNumber}`, {
        method: "PATCH",
        body: { state: "closed" },
      });
    } catch (closeError) {
      try {
        await githubRequest(button.repo, `/issues/comments/${comment.id}`, {
          method: "DELETE",
        });
      } catch (cleanupError) {
        throw new Error(
          `${closeError.message}; cleanup of the rejection comment also failed: ${cleanupError.message}`,
        );
      }
      throw closeError;
    }

    result = "rejected_closed";
    await updateDecision(redis, decisionKey, decision, result).catch((error) =>
      console.error(`Could not update decision record: ${error.message}`),
    );
    await updateOriginal(
      payload,
      responseUrl,
      `Rejected by ${userName} at ${formatTime()}`,
    ).catch((error) =>
      console.error(`PR closed, but Slack message update failed: ${error.message}`),
    );
  } catch (error) {
    result = `failed:${String(error.message || error).slice(0, 300)}`;
    if (redis && decisionKey && decision) {
      await updateDecision(redis, decisionKey, decision, result).catch((recordError) =>
        console.error(`Could not mark decision failed: ${recordError.message}`),
      );
    }
    await reportFailure(payload, responseUrl, actionName, String(error.message || error));
  } finally {
    await writeAudit(
      auditRecord({
        userId,
        userName,
        action: actionName,
        prNumber: button.prNumber,
        result,
      }),
    );
  }
}

async function processVercelRollback({
  payload,
  responseUrl,
  userId,
  userName,
  button,
}) {
  let result = "rollback_failed";
  let deploymentId;
  let redis;
  let lockKey;
  let lockAcquired = false;

  try {
    redis = getRedis();
    const alertKey = `${UPTIME_ROLLBACK_PREFIX}${button.alertId}`;
    const context = readDecision(await redis.get(alertKey));
    const state = readDecision(await redis.get(UPTIME_STATE_KEY));
    deploymentId = context && context.deployment_id;
    if (
      !context ||
      context.status !== "active" ||
      context.project_id !== process.env.VERCEL_PROJECT_ID ||
      !state ||
      state.status !== "down" ||
      state.alert_id !== button.alertId
    ) {
      await postEphemeral(
        responseUrl,
        "This rollback alert is expired or no longer active.",
      ).catch((error) => console.error(`Could not send stale-alert notice: ${error.message}`));
      result = "denied:stale_rollback_alert";
      return;
    }

    if (typeof deploymentId !== "string" || !/^dpl_[A-Za-z0-9]+$/.test(deploymentId)) {
      throw new Error("The alert does not contain a valid Vercel deployment ID.");
    }

    lockKey = `${UPTIME_ROLLBACK_LOCK_PREFIX}${button.alertId}`;
    const lock = {
      user_id: userId,
      user_name: userName,
      deployment_id: deploymentId,
      result: "processing",
      timestamp: new Date().toISOString(),
    };
    const acquired = await redis.set(lockKey, JSON.stringify(lock), {
      nx: true,
      ex: 24 * 60 * 60,
    });
    if (acquired !== "OK") {
      const previous = readDecision(await redis.get(lockKey));
      await postEphemeral(
        responseUrl,
        `Rollback already started by ${(previous && previous.user_name) || "another approver"}`,
      ).catch((error) => console.error(`Could not send duplicate notice: ${error.message}`));
      result = "denied:rollback_already_started";
      return;
    }
    lockAcquired = true;

    const projectId = process.env.VERCEL_PROJECT_ID;
    const query = new URLSearchParams({
      projectId,
      target: "production",
      rollbackCandidate: "true",
      limit: "20",
    });
    const candidates = await vercelRequest(`/v7/deployments?${query}`);
    const isCandidate = (candidates.deployments || []).some(
      (candidate) =>
        candidate.id === deploymentId &&
        candidate.projectId === projectId &&
        candidate.readyState === "READY",
    );
    if (!isCandidate) {
      throw new Error("The saved deployment is no longer an eligible production rollback target.");
    }

    const description = new URLSearchParams({
      description: `Slack uptime rollback by ${userName}`,
    });
    const rollbackPath =
      `/v1/projects/${encodeURIComponent(projectId)}/rollback/` +
      `${encodeURIComponent(deploymentId)}?${description}`;
    await vercelRequest(rollbackPath, { method: "POST" });

    result = "rollback_started";
    await redis
      .set(
        alertKey,
        JSON.stringify({ ...context, status: "rollback_started", started_by: userId }),
        { ex: 7 * 24 * 60 * 60 },
      )
      .catch((error) =>
        console.error(`Vercel rollback started, but alert state update failed: ${error.message}`),
      );
    await redis
      .set(
        lockKey,
        JSON.stringify({ ...lock, result, updated_at: new Date().toISOString() }),
        { ex: 24 * 60 * 60 },
      )
      .catch((error) =>
        console.error(`Vercel rollback started, but decision update failed: ${error.message}`),
      );
    await updateOriginal(
      payload,
      responseUrl,
      `Rollback started by ${userName} at ${formatTime()} for deployment ${deploymentId}.`,
    ).catch((error) =>
      console.error(`Vercel rollback started, but Slack update failed: ${error.message}`),
    );
  } catch (error) {
    result = `failed:${String(error.message || error).slice(0, 300)}`;
    if (lockAcquired && redis && lockKey) {
      await redis.del(lockKey).catch((deleteError) =>
        console.error(`Could not release failed rollback lock: ${deleteError.message}`),
      );
    }
    await postEphemeral(
      responseUrl,
      `Rollback failed: ${String(error.message || error).slice(0, 250)}. The deployment was not changed.`,
    ).catch((postError) =>
      console.error(`Could not send rollback failure notice: ${postError.message}`),
    );
  } finally {
    await writeAudit(
      auditRecord({
        userId,
        userName,
        action: "rollback_vercel",
        prNumber: null,
        result,
        deploymentId,
      }),
    );
  }
}

function unverifiedAudit(action, result) {
  return auditRecord({
    userId: "unknown",
    userName: "",
    action,
    prNumber: null,
    result,
  });
}

async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { text: "Method not allowed." });
    return;
  }

  let rawBody;
  let payload;
  try {
    rawBody = await readRawBody(req);
    verifySlackSignature(rawBody, req.headers || {});
    payload = parseSlackPayload(rawBody);
  } catch (error) {
    const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 400;
    if (statusCode === 401) {
      queueAudit(unverifiedAudit("slack_interaction", "denied:invalid_signature_or_timestamp"));
    }
    sendJson(res, statusCode, { text: error.message || "Invalid Slack request." });
    return;
  }

  const actions = payload.actions;
  const action = Array.isArray(actions) && actions.length === 1 ? actions[0] : null;
  const actionName = action && action.action_id;
  const userId = payload.user && payload.user.id;
  const userName =
    (payload.user && (payload.user.name || payload.user.username)) || userId || "Slack user";
  const prNumber = action && (() => {
    try {
      return Number(JSON.parse(action.value).pr_number);
    } catch {
      return null;
    }
  })();

  if (!["approve_pr", "reject_pr", "rollback_vercel"].includes(actionName)) {
    queueAudit(
      auditRecord({
        userId,
        userName,
        action: actionName || "unknown",
        prNumber,
        result: "denied:unsupported_action",
      }),
    );
    sendJson(res, 200, {
      response_type: "ephemeral",
      text: "This action is no longer supported. Use a current PR approval message.",
    });
    return;
  }

  if (!userId || !getApproverIds().has(userId)) {
    queueAudit(
      auditRecord({
        userId,
        userName,
        action: actionName,
        prNumber,
        result: "denied:not_approver",
      }),
    );
    sendJson(res, 200, {
      response_type: "ephemeral",
      text: actionName === "approve_pr"
        ? "You are not allowed to approve"
        : actionName === "reject_pr"
          ? "You are not allowed to reject"
          : "You are not allowed to roll back",
    });
    return;
  }

  let button;
  let responseUrl;
  try {
    button = actionName === "rollback_vercel"
      ? parseRollbackButton(action)
      : parseButtonValue(action);
    responseUrl = getResponseUrl(payload);
  } catch (error) {
    queueAudit(
      auditRecord({
        userId,
        userName,
        action: actionName,
        prNumber,
        result: `denied:${String(error.message || error).slice(0, 200)}`,
      }),
    );
    sendJson(res, 200, {
      response_type: "ephemeral",
      text: "This approval request is invalid. No action was taken.",
    });
    return;
  }

  const backgroundWork = new Promise((resolve) => {
    setImmediate(() => {
      resolve(
        actionName === "rollback_vercel"
          ? processVercelRollback({
              payload,
              responseUrl,
              userId,
              userName: String(userName).slice(0, 128),
              button,
            })
          : processInteraction({
              payload,
              responseUrl,
              actionName,
              userId,
              userName: String(userName).slice(0, 128),
              button,
            }),
      );
    });
  });
  waitUntil(backgroundWork);
  sendJson(res, 200, {
    response_type: "ephemeral",
    text: "Request received. Checking the PR now.",
  });
}

module.exports = handler;
module.exports.verifySlackSignature = verifySlackSignature;
