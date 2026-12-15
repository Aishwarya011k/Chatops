"use strict";

const { waitUntil } = require("@vercel/functions");
const { Redis } = require("@upstash/redis");
const { readRawBody, verifySlackSignature } = require("./slack-security");

const AUDIT_LIST_KEY = "chatops:approval:audit";

function sendJson(res, statusCode, value) {
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(value));
}

function approvers() {
  return new Set(
    (process.env.APPROVER_IDS || "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
}

async function auditLine(record) {
  const line = JSON.stringify(record);
  console.log(line);
  try {
    const url = process.env.UPSTASH_REDIS_REST_URL;
    const token = process.env.UPSTASH_REDIS_REST_TOKEN;
    if (!url || !token) throw new Error("Audit storage is not configured.");
    await new Redis({ url, token }).lpush(AUDIT_LIST_KEY, line);
  } catch (error) {
    console.error(`Persistent audit write failed: ${error.message}`);
  }
}

function formatEntry(value) {
  let record = value;
  if (typeof value === "string") {
    try {
      record = JSON.parse(value);
    } catch {
      return value.slice(0, 250);
    }
  }
  const actor = record.user_name || record.user || "unknown";
  const target = record.pr
    ? `PR #${record.pr}`
    : record.deployment
      ? `deployment ${record.deployment}`
      : record.endpoint
        ? record.endpoint
        : "";
  const time = String(record.timestamp || "").replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  return [
    time,
    record.action || "action",
    target,
    record.result || "unknown",
    `by ${actor}`,
  ]
    .filter(Boolean)
    .join(" — ")
    .slice(0, 300);
}

async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    sendJson(res, 405, { response_type: "ephemeral", text: "Method not allowed." });
    return;
  }

  let form;
  let rawBody;
  try {
    rawBody = await readRawBody(req);
    verifySlackSignature(rawBody, req.headers || {});
    form = new URLSearchParams(rawBody.toString("utf8"));
  } catch (error) {
    sendJson(
      res,
      Number.isInteger(error.statusCode) ? error.statusCode : 400,
      { response_type: "ephemeral", text: error.message || "Invalid Slack request." },
    );
    return;
  }

  const userId = form.get("user_id") || "";
  const userName = (form.get("user_name") || userId || "Slack user").slice(0, 128);
  if (form.get("command") !== "/audit") {
    sendJson(res, 200, { response_type: "ephemeral", text: "Use the /audit command." });
    return;
  }
  if (!userId || !approvers().has(userId)) {
    waitUntil(
      auditLine({
        user: userId || "unknown",
        user_name: userName,
        action: "view_audit_log",
        result: "denied:not_approver",
        timestamp: new Date().toISOString(),
      }),
    );
    sendJson(res, 200, {
      response_type: "ephemeral",
      text: "You are not allowed to view the audit log.",
    });
    return;
  }

  try {
    const url = process.env.UPSTASH_REDIS_REST_URL;
    const token = process.env.UPSTASH_REDIS_REST_TOKEN;
    if (!url || !token) throw new Error("Audit storage is not configured.");
    const rows = await new Redis({ url, token }).lrange(AUDIT_LIST_KEY, 0, 9);
    const lines = rows.map(formatEntry);
    const text = lines.length
      ? `*Latest audit events*\n${lines.map((line) => `• ${line}`).join("\n")}`
      : "The audit log is empty.";
    waitUntil(
      auditLine({
        user: userId,
        user_name: userName,
        action: "view_audit_log",
        result: "viewed",
        timestamp: new Date().toISOString(),
      }),
    );
    sendJson(res, 200, {
      response_type: "ephemeral",
      text: text.slice(0, 2800),
    });
  } catch (error) {
    console.error(`Audit log lookup failed: ${error.message}`);
    sendJson(res, 500, {
      response_type: "ephemeral",
      text: "Audit log is temporarily unavailable. Check the Vercel function logs.",
    });
  }
}

module.exports = handler;
