"use strict";

const crypto = require("node:crypto");
const { Redis } = require("@upstash/redis");

const STATE_KEY = "chatops:uptime:state";
const AUDIT_LIST_KEY = "chatops:approval:audit";
const ROLLBACK_CONTEXT_PREFIX = "chatops:uptime:rollback:";
const ROLLBACK_CONTEXT_TTL_SECONDS = 7 * 24 * 60 * 60;
const DOWN_THRESHOLD = 2;
const HTTP_TIMEOUT_MS = 8_000;

function parseState(value) {
  if (!value) return null;
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function validateConfig(env) {
  const required = [
    "UPTIME_CHECK_URL",
    "VERCEL_TOKEN",
    "VERCEL_PROJECT_ID",
    "SLACK_BOT_TOKEN",
    "SLACK_CHANNEL_ID",
    "UPSTASH_REDIS_REST_URL",
    "UPSTASH_REDIS_REST_TOKEN",
  ];
  const missing = required.filter((name) => !env[name]);
  if (missing.length) {
    throw new Error(`Missing uptime monitor configuration: ${missing.join(", ")}`);
  }
  const checkUrl = new URL(env.UPTIME_CHECK_URL);
  if (checkUrl.protocol !== "https:") {
    throw new Error("UPTIME_CHECK_URL must use HTTPS.");
  }
}

function redisClient(env) {
  return new Redis({
    url: env.UPSTASH_REDIS_REST_URL,
    token: env.UPSTASH_REDIS_REST_TOKEN,
  });
}

async function checkEndpoint(url, fetchImpl) {
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    return {
      healthy: response.status >= 200 && response.status < 300,
      detail: `HTTP ${response.status}`,
    };
  } catch (error) {
    return {
      healthy: false,
      detail: `Request failed: ${String(error.message || error).slice(0, 180)}`,
    };
  }
}

function vercelUrl(path, env) {
  const url = new URL(path, "https://api.vercel.com");
  if (env.VERCEL_TEAM_ID) url.searchParams.set("teamId", env.VERCEL_TEAM_ID);
  return url;
}

async function vercelRequest(path, env, fetchImpl) {
  const response = await fetchImpl(vercelUrl(path, env), {
    headers: {
      Authorization: `Bearer ${env.VERCEL_TOKEN}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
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

async function findRollbackCandidate(env, fetchImpl) {
  const query = new URLSearchParams({
    projectId: env.VERCEL_PROJECT_ID,
    target: "production",
    rollbackCandidate: "true",
    limit: "20",
  });
  const result = await vercelRequest(`/v7/deployments?${query}`, env, fetchImpl);
  const candidates = (result.deployments || []).filter(
    (deployment) =>
      deployment.projectId === env.VERCEL_PROJECT_ID &&
      deployment.target === "production" &&
      deployment.readyState === "READY" &&
      typeof deployment.id === "string" &&
      /^dpl_[A-Za-z0-9]+$/.test(deployment.id),
  );
  candidates.sort(
    (left, right) =>
      Number(right.createdAt || 0) - Number(left.createdAt || 0),
  );
  return candidates[0] || null;
}

async function slackApi(method, body, env, fetchImpl) {
  const response = await fetchImpl(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(`Slack ${method} failed: ${result.error || response.statusText}`);
  }
  return result;
}

async function postDownAlert({ env, fetchImpl, redis, state, detail, candidateId }) {
  const alertId = state.alert_id || crypto.randomUUID();
  const context = {
    status: "active",
    project_id: env.VERCEL_PROJECT_ID,
    deployment_id: candidateId || null,
    alert_id: alertId,
    created_at: state.alert_started_at || new Date().toISOString(),
  };
  if (candidateId) {
    await redis.set(
      `${ROLLBACK_CONTEXT_PREFIX}${alertId}`,
      JSON.stringify(context),
      { ex: ROLLBACK_CONTEXT_TTL_SECONDS },
    );
  }

  const blocks = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          `*DOWN — production uptime check failed*\n` +
          `Endpoint: <${env.UPTIME_CHECK_URL}|Open production>\n` +
          `Result: ${detail}\n` +
          `Failed checks: ${state.failure_count}`,
      },
    },
  ];
  if (candidateId) {
    blocks.push({
      type: "actions",
      block_id: "vercel_uptime_rollback",
      elements: [
        {
          type: "button",
          action_id: "rollback_vercel",
          style: "danger",
          text: { type: "plain_text", text: "Rollback production" },
          value: JSON.stringify({ alert_id: alertId }),
          confirm: {
            title: { type: "plain_text", text: "Roll back production?" },
            text: {
              type: "mrkdwn",
              text: `Point production to previous deployment \`${candidateId}\`?`,
            },
            confirm: { type: "plain_text", text: "Roll back" },
            deny: { type: "plain_text", text: "Cancel" },
          },
        },
      ],
    });
  } else {
    blocks.push({
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: "No eligible previous production deployment is available for rollback.",
        },
      ],
    });
  }

  const result = await slackApi(
    "chat.postMessage",
    {
      channel: env.SLACK_CHANNEL_ID,
      text: "DOWN — production uptime check failed.",
      blocks,
    },
    env,
    fetchImpl,
  );
  return {
    alert_id: alertId,
    alert_message_ts: result.ts,
    rollback_deployment_id: candidateId || null,
  };
}

async function finishRecovery({ env, fetchImpl, redis, state }) {
  const previous = state.pending_recovery;
  if (previous.alert_message_ts) {
    try {
      await slackApi(
        "chat.update",
        {
          channel: env.SLACK_CHANNEL_ID,
          ts: previous.alert_message_ts,
          text: "Resolved — production uptime has recovered.",
          blocks: [],
        },
        env,
        fetchImpl,
      );
    } catch (error) {
      console.error(`Could not resolve the original DOWN message: ${error.message}`);
    }
  }

  await slackApi(
    "chat.postMessage",
    {
      channel: env.SLACK_CHANNEL_ID,
      text: "RECOVERED — production uptime check is healthy.",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text:
              `*RECOVERED — production is responding*\n` +
              `Endpoint: <${env.UPTIME_CHECK_URL}|Open production>\n` +
              `Result: ${state.detail}`,
          },
        },
      ],
    },
    env,
    fetchImpl,
  );

  await redis.set(
    STATE_KEY,
    JSON.stringify({
      status: "up",
      failure_count: 0,
      last_checked_at: state.last_checked_at,
      detail: state.detail,
      rollback_deployment_id: state.rollback_deployment_id || null,
    }),
  );
  await writeMonitorAudit(redis, {
    action: "uptime_recovered",
    result: "recovery_alert_posted",
    endpoint: env.UPTIME_CHECK_URL,
    detail: state.detail,
  });
}

async function writeMonitorAudit(redis, { action, result, endpoint, detail }) {
  const record = {
    user: "github-actions",
    user_name: "Vercel uptime monitor",
    action,
    endpoint,
    detail,
    result,
    timestamp: new Date().toISOString(),
  };
  const line = JSON.stringify(record);
  try {
    await redis.lpush(AUDIT_LIST_KEY, line);
    console.log(line);
  } catch (error) {
    console.error(`Could not persist uptime audit event: ${error.message}`);
  }
}

async function runMonitor({
  env = process.env,
  redis = redisClient(env),
  fetchImpl = fetch,
  now = new Date(),
} = {}) {
  validateConfig(env);
  const check = await checkEndpoint(env.UPTIME_CHECK_URL, fetchImpl);
  const previous = parseState(await redis.get(STATE_KEY));
  const checkedAt = now.toISOString();

  let candidateId = previous?.rollback_deployment_id || null;
  try {
    const candidate = await findRollbackCandidate(env, fetchImpl);
    candidateId = candidate?.id || null;
  } catch (error) {
    console.error(`Could not refresh rollback candidate: ${error.message}`);
  }

  if (check.healthy) {
    if (previous?.status === "down" || previous?.pending_recovery) {
      const pendingRecovery = previous.pending_recovery || {
        alert_id: previous.alert_id,
        alert_message_ts: previous.alert_message_ts || null,
      };
      const recoveryState = {
        status: "up",
        failure_count: 0,
        last_checked_at: checkedAt,
        detail: check.detail,
        rollback_deployment_id: candidateId,
        pending_recovery: pendingRecovery,
      };
      await redis.set(STATE_KEY, JSON.stringify(recoveryState));
      await finishRecovery({
        env,
        fetchImpl,
        redis,
        state: recoveryState,
      });
      return { status: "up", transition: "recovered" };
    }

    await redis.set(
      STATE_KEY,
      JSON.stringify({
        status: "up",
        failure_count: 0,
        last_checked_at: checkedAt,
        detail: check.detail,
        rollback_deployment_id: candidateId,
      }),
    );
    console.log("Uptime check healthy; no state transition.");
    return { status: "up", transition: null };
  }

  const failureCount = Number(previous?.failure_count || 0) + 1;
  const isDown = previous?.status === "down" || failureCount >= DOWN_THRESHOLD;
  if (!isDown) {
    await redis.set(
      STATE_KEY,
      JSON.stringify({
        status: previous?.status || "unknown",
        failure_count: failureCount,
        last_checked_at: checkedAt,
        detail: check.detail,
        rollback_deployment_id: candidateId,
      }),
    );
    console.log(`Uptime check failed once; waiting for ${DOWN_THRESHOLD} consecutive failures.`);
    return { status: previous?.status || "unknown", transition: null };
  }

  const downState = {
    status: "down",
    failure_count: failureCount,
    last_checked_at: checkedAt,
    detail: check.detail,
    rollback_deployment_id: candidateId,
    alert_id: previous?.alert_id || crypto.randomUUID(),
    alert_started_at: previous?.alert_started_at || checkedAt,
    alert_message_ts: previous?.alert_message_ts || null,
  };

  if (!downState.alert_message_ts) {
    await redis.set(STATE_KEY, JSON.stringify(downState));
    const posted = await postDownAlert({
      env,
      fetchImpl,
      redis,
      state: downState,
      detail: check.detail,
      candidateId,
    });
    await redis.set(STATE_KEY, JSON.stringify({ ...downState, ...posted }));
    await writeMonitorAudit(redis, {
      action: "uptime_down",
      result: "down_alert_posted",
      endpoint: env.UPTIME_CHECK_URL,
      detail: check.detail,
    });
    console.log(`Posted DOWN alert ${downState.alert_id}.`);
    return { status: "down", transition: "down" };
  }

  await redis.set(STATE_KEY, JSON.stringify(downState));
  console.log("Uptime check remains down; no duplicate alert posted.");
  return { status: "down", transition: null };
}

if (require.main === module) {
  runMonitor().catch((error) => {
    console.error(`Uptime monitor failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  DOWN_THRESHOLD,
  STATE_KEY,
  checkEndpoint,
  findRollbackCandidate,
  runMonitor,
};
