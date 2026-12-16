"use strict";

const API_ROOT = "https://api.github.com";

function createGithubClient(token) {
  if (!token) throw new Error("GITHUB_TOKEN is required.");

  async function request(repo, endpoint, { method = "GET", body } = {}) {
    const response = await fetch(`${API_ROOT}/repos/${repo}${endpoint}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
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
      throw new Error(`GitHub API ${response.status}: ${result.message || response.statusText}`);
    }
    return result;
  }

  return {
    getPullRequest(repo, prNumber) {
      return request(repo, `/pulls/${prNumber}`);
    },
    async assertRequiredChecksGreen(repo, headSha, requiredChecks) {
      const [checkResult, statusResult] = await Promise.all([
        request(repo, `/commits/${headSha}/check-runs?per_page=100`),
        request(repo, `/commits/${headSha}/status`),
      ]);
      const latestChecks = new Map();
      for (const check of [...(checkResult.check_runs || [])].sort((left, right) => {
        const leftTime = Date.parse(left.started_at || left.completed_at || left.created_at || "");
        const rightTime = Date.parse(right.started_at || right.completed_at || right.created_at || "");
        return rightTime - leftTime;
      })) {
        if (!latestChecks.has(check.name)) latestChecks.set(check.name, check);
      }
      const latestStatuses = new Map();
      for (const status of [...(statusResult.statuses || [])].sort((left, right) =>
        Date.parse(right.updated_at || right.created_at || "") -
        Date.parse(left.updated_at || left.created_at || ""),
      )) {
        if (!latestStatuses.has(status.context)) latestStatuses.set(status.context, status);
      }

      const failures = [];
      for (const name of requiredChecks) {
        const check = latestChecks.get(name);
        const status = latestStatuses.get(name);
        if (check) {
          if (check.status !== "completed" || check.conclusion !== "success") {
            failures.push(`${name}: ${check.conclusion || check.status}`);
          }
        } else if (!status || status.state !== "success") {
          failures.push(`${name}: ${status ? status.state : "missing"}`);
        }
      }
      if (failures.length) {
        const error = new Error(`Required checks are not green (${failures.join("; ")}).`);
        error.code = "REQUIRED_CHECKS_FAILED";
        throw error;
      }
    },
    mergePullRequest(repo, prNumber, headSha) {
      return request(repo, `/pulls/${prNumber}/merge`, {
        method: "PUT",
        body: { merge_method: "squash", sha: headSha },
      }).then((result) => {
        if (result.merged !== true || !result.sha) {
          throw new Error(result.message || "GitHub did not merge the PR.");
        }
        return result;
      });
    },
    commentOnPullRequest(repo, prNumber, body) {
      return request(repo, `/issues/${prNumber}/comments`, { method: "POST", body: { body } });
    },
    async closePullRequest(repo, prNumber) {
      const result = await request(repo, `/pulls/${prNumber}`, {
        method: "PATCH",
        body: { state: "closed" },
      });
      if (result.state !== "closed" || result.merged_at) {
        throw new Error("GitHub did not close the PR without merging it.");
      }
      return result;
    },
    deleteIssueComment(repo, commentId) {
      return request(repo, `/issues/comments/${commentId}`, { method: "DELETE" });
    },
  };
}

module.exports = { createGithubClient };