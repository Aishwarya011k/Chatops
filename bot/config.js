"use strict";

const REQUIRED_TOKENS = ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "GITHUB_TOKEN"];

function commaSeparated(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function loadConfig(env = process.env) {
  const missing = REQUIRED_TOKENS.filter((name) => !String(env[name] || "").trim());
  if (missing.length) throw new Error(`Missing required token(s): ${missing.join(", ")}`);
  if (!env.SLACK_BOT_TOKEN.startsWith("xoxb-")) {
    throw new Error("SLACK_BOT_TOKEN must be a Slack bot token beginning with xoxb-.");
  }
  if (!env.SLACK_APP_TOKEN.startsWith("xapp-")) {
    throw new Error("SLACK_APP_TOKEN must be a Socket Mode app token beginning with xapp-.");
  }

  const repository = String(env.GITHUB_REPOSITORY || "").trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error("GITHUB_REPOSITORY must be owner/repository.");
  }

  const approverIds = new Set(commaSeparated(env.APPROVER_IDS));
  if (!approverIds.size) throw new Error("APPROVER_IDS must contain at least one Slack user ID.");

  let slackGithubUserMap;
  try {
    slackGithubUserMap = JSON.parse(env.SLACK_GITHUB_USER_MAP || "{}");
  } catch (error) {
    throw new Error(`SLACK_GITHUB_USER_MAP must be valid JSON: ${error.message}`);
  }
  if (!slackGithubUserMap || Array.isArray(slackGithubUserMap) || typeof slackGithubUserMap !== "object") {
    throw new Error("SLACK_GITHUB_USER_MAP must be a JSON object mapping Slack IDs to GitHub logins.");
  }

  const requiredChecks = commaSeparated(env.REQUIRED_CHECKS);
  if (!requiredChecks.length) throw new Error("REQUIRED_CHECKS must list the required GitHub check names.");

  const approvalTtlMinutes = Number(env.APPROVAL_TTL_MINUTES || 30);
  if (!Number.isFinite(approvalTtlMinutes) || approvalTtlMinutes <= 0) {
    throw new Error("APPROVAL_TTL_MINUTES must be a positive number.");
  }

  return {
    slackBotToken: env.SLACK_BOT_TOKEN,
    slackAppToken: env.SLACK_APP_TOKEN,
    githubToken: env.GITHUB_TOKEN,
    repository,
    approverIds,
    slackGithubUserMap,
    defaultBranch: String(env.DEFAULT_BRANCH || "main").trim(),
    requiredChecks,
    approvalTtlMinutes,
    auditDbPath: env.AUDIT_DB_PATH,
  };
}

module.exports = { loadConfig };