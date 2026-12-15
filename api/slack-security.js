"use strict";

const crypto = require("node:crypto");

const MAX_BODY_BYTES = 1024 * 1024;
const SLACK_CLOCK_SKEW_SECONDS = 5 * 60;

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        reject(Object.assign(new Error("Request body is too large."), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

function verifySlackSignature(rawBody, headers, nowSeconds = Math.floor(Date.now() / 1000)) {
  const secret = process.env.SLACK_SIGNING_SECRET;
  const timestamp = headers["x-slack-request-timestamp"];
  const signature = headers["x-slack-signature"];
  const parsedTimestamp = Number(timestamp);

  if (!secret) {
    throw Object.assign(new Error("SLACK_SIGNING_SECRET is not configured."), {
      statusCode: 500,
    });
  }
  if (
    !/^\d+$/.test(String(timestamp || "")) ||
    !Number.isSafeInteger(parsedTimestamp) ||
    Math.abs(nowSeconds - parsedTimestamp) > SLACK_CLOCK_SKEW_SECONDS
  ) {
    throw Object.assign(new Error("Slack request timestamp is invalid or expired."), {
      statusCode: 401,
    });
  }

  const base = Buffer.concat([
    Buffer.from(`v0:${timestamp}:`, "utf8"),
    rawBody,
  ]);
  const expected = Buffer.from(
    `v0=${crypto.createHmac("sha256", secret).update(base).digest("hex")}`,
    "utf8",
  );
  const received = Buffer.from(String(signature || ""), "utf8");
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
    throw Object.assign(new Error("Slack request signature is invalid."), { statusCode: 401 });
  }
}

module.exports = {
  readRawBody,
  verifySlackSignature,
  SLACK_CLOCK_SKEW_SECONDS,
};
