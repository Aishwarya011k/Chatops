"use strict";

const { createGithubClient } = require("./github");

const CHECKS = ["Gitleaks secret scan", "Unit tests and coverage", "npm audit"];

function response(value, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 400 ? "Request failed" : "OK",
    text: async () => JSON.stringify(value),
  };
}

afterEach(() => {
  delete global.fetch;
});

test("required checks pass only when every named check run completed successfully", async () => {
  global.fetch = jest.fn(async (url) => {
    if (url.endsWith("/check-runs?per_page=100")) {
      return response({
        check_runs: CHECKS.map((name) => ({ name, status: "completed", conclusion: "success" })),
      });
    }
    return response({ state: "pending", statuses: [] });
  });
  const github = createGithubClient("github-token");

  await expect(github.assertRequiredChecksGreen("owner/repo", "a".repeat(40), CHECKS)).resolves.toBeUndefined();
  expect(global.fetch).toHaveBeenCalledTimes(2);
});

test("failed or missing required checks are reported by exact check name", async () => {
  global.fetch = jest.fn(async (url) => {
    if (url.endsWith("/check-runs?per_page=100")) {
      return response({
        check_runs: [
          { name: CHECKS[0], status: "completed", conclusion: "success" },
          { name: CHECKS[1], status: "completed", conclusion: "failure" },
        ],
      });
    }
    return response({ state: "success", statuses: [] });
  });
  const github = createGithubClient("github-token");

  await expect(github.assertRequiredChecksGreen("owner/repo", "a".repeat(40), CHECKS))
    .rejects.toThrow("Unit tests and coverage: failure; npm audit: missing");
});

test("merge uses GitHub squash mode and the card's exact head SHA", async () => {
  global.fetch = jest.fn(async () => response({ merged: true, sha: "b".repeat(40) }));
  const github = createGithubClient("github-token");
  const result = await github.mergePullRequest("owner/repo", 12, "a".repeat(40));

  expect(result.sha).toBe("b".repeat(40));
  expect(global.fetch).toHaveBeenCalledWith(
    "https://api.github.com/repos/owner/repo/pulls/12/merge",
    expect.objectContaining({
      method: "PUT",
      body: JSON.stringify({ merge_method: "squash", sha: "a".repeat(40) }),
    }),
  );
});