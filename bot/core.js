"use strict";

const crypto = require("node:crypto");

function parseButton(value, config) {
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("This approval card is invalid.");
  }
  const prNumber = Number(parsed.pr_number);
  if (
    parsed.repo !== config.repository ||
    !Number.isSafeInteger(prNumber) ||
    prNumber < 1 ||
    typeof parsed.head_sha !== "string" ||
    !/^[0-9a-f]{40}$/.test(parsed.head_sha)
  ) {
    throw new Error("This approval card does not identify a valid PR.");
  }
  return { repo: parsed.repo, prNumber, headSha: parsed.head_sha };
}

function cardKey(body) {
  const channel = body.channel && body.channel.id;
  const timestamp = body.message && body.message.ts;
  if (!channel || !timestamp) throw new Error("The Slack card identity is missing.");
  return crypto.createHash("sha256").update(`${channel}:${timestamp}`).digest("hex");
}

function auditRecord({ userId, userName, action, prNumber, result, timestamp }) {
  return {
    user: userId || "unknown",
    user_name: userName || "",
    action,
    pr: Number.isSafeInteger(prNumber) ? prNumber : null,
    result,
    timestamp: new Date(timestamp).toISOString(),
  };
}

async function replyPrivately(respond, text) {
  if (typeof respond === "function") {
    await respond({ response_type: "ephemeral", text });
  }
}

async function updateCard(client, body, text) {
  const channel = body.channel && body.channel.id;
  const ts = body.message && body.message.ts;
  if (!channel || !ts) throw new Error("The Slack message identity is missing.");
  await client.chat.update({ channel, ts, text, blocks: [] });
}

function formatTime(timestamp) {
  return new Date(timestamp).toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
}

function decisionLabel(actionId) {
  return actionId === "approve_pr" ? "Approval" : "Rejection";
}

async function writeAudit(store, record) {
  await store.addAudit(record);
  console.log(JSON.stringify(record));
}

async function handleDecision({
  actionId,
  body,
  client,
  respond,
  config,
  github,
  store,
  now = Date.now,
}) {
  const userId = body.user && body.user.id;
  const userName = String((body.user && (body.user.name || body.user.username)) || userId || "Slack user").slice(0, 128);
  let prNumber = null;
  let result = "failed:unknown";
  let lockKey;
  let lockClaimed = false;
  let button;

  try {
    if (!userId || !config.approverIds.has(userId)) {
      result = "denied:not_approver";
      await replyPrivately(respond, "You are not allowed to approve or reject pull requests.");
      return;
    }

    try {
      const rawValue = body.actions && body.actions[0] && body.actions[0].value;
      button = parseButton(rawValue, config);
      prNumber = button.prNumber;
    } catch (error) {
      result = "denied:invalid_card";
      await replyPrivately(respond, error.message);
      return;
    }

    const githubLogin = config.slackGithubUserMap[userId];
    if (typeof githubLogin !== "string" || !githubLogin.trim()) {
      result = "denied:unmapped_github_user";
      await replyPrivately(respond, "Your Slack account is not mapped to GitHub; no action was taken.");
      return;
    }

    const pullRequest = await github.getPullRequest(button.repo, button.prNumber);
    const authorLogin = pullRequest.user && pullRequest.user.login;
    if (typeof authorLogin !== "string" || !authorLogin) {
      throw new Error("GitHub did not return the PR author; no action was taken.");
    }
    if (authorLogin.toLowerCase() === githubLogin.trim().toLowerCase()) {
      result = "denied:self_decision";
      await replyPrivately(respond, "You cannot decide on your own change.");
      return;
    }

    const messageTs = Number(body.message && body.message.ts);
    const ageMs = now() - messageTs * 1000;
    if (!Number.isFinite(messageTs) || messageTs <= 0 || ageMs >= config.approvalTtlMinutes * 60_000) {
      result = "expired";
      await replyPrivately(respond, "This approval request has expired.");
      return;
    }

    if (ageMs < 0) {
      result = "denied:invalid_card_time";
      await replyPrivately(respond, "This approval card has an invalid timestamp.");
      return;
    }

    if (
      pullRequest.state !== "open" ||
      pullRequest.merged_at ||
      !pullRequest.base ||
      pullRequest.base.ref !== config.defaultBranch ||
      !pullRequest.head ||
      pullRequest.head.sha !== button.headSha
    ) {
      result = "denied:stale_or_closed_pr";
      await replyPrivately(respond, "The PR is closed, targets another branch, or has changed; no action was taken.");
      return;
    }

    try {
      await github.assertRequiredChecksGreen(button.repo, button.headSha, config.requiredChecks);
    } catch (error) {
      error.updateCard = true;
      throw error;
    }

    lockKey = cardKey(body);
    const claim = store.claimDecision(lockKey, {
      user_id: userId,
      user_name: userName,
      action: actionId,
      pr: button.prNumber,
      result: "processing",
      timestamp: new Date(now()).toISOString(),
    });
    if (!claim.claimed) {
      result = "denied:already_decided";
      await replyPrivately(respond, `Already decided by ${claim.decision.user_name || "another approver"}.`);
      return;
    }
    lockClaimed = true;

    try {
      if (actionId === "approve_pr") {
        const merge = await github.mergePullRequest(button.repo, button.prNumber, button.headSha);
        result = "approved_merged";
        try {
          store.finishDecision(lockKey, result);
        } catch (error) {
          console.error(`PR merged, but decision store update failed: ${error.message}`);
        }
        const commitLink = `https://github.com/${button.repo}/commit/${merge.sha}`;
        await updateCard(
          client,
          body,
          `Approved by ${userName} at ${formatTime(now())}. Merged into ${config.defaultBranch}.\n${commitLink}`,
        ).catch((error) => console.error(`PR merged, but Slack message update failed: ${error.message}`));
      } else {
        const comment = await github.commentOnPullRequest(
          button.repo,
          button.prNumber,
          `Rejected by ${userName} via Slack`,
        );
        try {
          await github.closePullRequest(button.repo, button.prNumber);
        } catch (closeError) {
          if (comment && comment.id) {
            try {
              await github.deleteIssueComment(button.repo, comment.id);
            } catch (cleanupError) {
              throw new Error(`${closeError.message}; rejection comment cleanup failed: ${cleanupError.message}`);
            }
          }
          throw closeError;
        }
        result = "rejected_closed";
        try {
          store.finishDecision(lockKey, result);
        } catch (error) {
          console.error(`PR closed, but decision store update failed: ${error.message}`);
        }
        await updateCard(client, body, `Rejected by ${userName} at ${formatTime(now())}.`)
          .catch((error) => console.error(`PR closed, but Slack message update failed: ${error.message}`));
      }
    } catch (error) {
      result = `failed:${String(error.message || error).slice(0, 300)}`;
      store.finishDecision(lockKey, result);
      const actionLabel = decisionLabel(actionId);
      await updateCard(
        client,
        body,
        `${actionLabel} failed: ${error.message || error}. No merge or close was completed.`,
      ).catch((updateError) => console.error(`Slack update failed: ${updateError.message}`));
    }
  } catch (error) {
    result = `failed:${String(error.message || error).slice(0, 300)}`;
    if (lockClaimed && lockKey) {
      try {
        store.finishDecision(lockKey, result);
      } catch (storeError) {
        console.error(`Decision store update failed: ${storeError.message}`);
      }
    }
    if (error.updateCard) {
      await updateCard(
        client,
        body,
        `${decisionLabel(actionId)} failed: ${error.message}. No merge or close was completed.`,
      ).catch((updateError) => console.error(`Slack update failed: ${updateError.message}`));
    } else {
      await replyPrivately(respond, "Unable to verify this PR; no action was taken.").catch((replyError) =>
        console.error(`Private Slack reply failed: ${replyError.message}`),
      );
    }
  } finally {
    try {
      await writeAudit(
        store,
        auditRecord({
          userId,
          userName,
          action: actionId,
          prNumber,
          result,
          timestamp: now(),
        }),
      );
    } catch (error) {
      console.error(`Audit write failed: ${error.message}`);
    }
  }
}

function formatAuditRecord(record) {
  const actor = record.user_name || record.user || "unknown";
  const target = record.pr ? `PR #${record.pr}` : "";
  return [record.timestamp, record.action, target, record.result, `by ${actor}`]
    .filter(Boolean)
    .join(" | ")
    .slice(0, 300);
}

async function handleAudit({ body, respond, config, store, now = Date.now }) {
  const userId = body.user_id || "";
  const userName = String(body.user_name || userId || "Slack user").slice(0, 128);
  const result = userId && config.approverIds.has(userId) ? "viewed" : "denied:not_approver";
  const record = auditRecord({
    userId,
    userName,
    action: "view_audit_log",
    prNumber: null,
    result,
    timestamp: now(),
  });

  try {
    if (result !== "viewed") {
      await writeAudit(store, record);
      await replyPrivately(respond, "You are not allowed to view the audit log.");
      return;
    }
    const entries = store.latestAudit(10);
    const text = entries.length
      ? `Latest audit events\n${entries.map(formatAuditRecord).join("\n")}`
      : "The audit log is empty.";
    await writeAudit(store, record);
    await replyPrivately(respond, text.slice(0, 2800));
  } catch (error) {
    console.error(`Audit command failed: ${error.message}`);
    await replyPrivately(respond, "Audit log is temporarily unavailable.");
  }
}

module.exports = { handleAudit, handleDecision };