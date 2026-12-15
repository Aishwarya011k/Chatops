import base64
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from urllib.parse import urlsplit


GITHUB_API = "https://api.github.com"
SLACK_API = "https://slack.com/api"
CHECK_POLL_SECONDS = 10
CHECK_POLL_ATTEMPTS = 30


def api_request(url, token, *, method="GET", body=None, slack=False):
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {token}",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    if slack:
        headers = {
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json; charset=utf-8",
        }
    if body is not None:
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(
        url,
        data=None if body is None else json.dumps(body).encode(),
        headers=headers,
        method=method,
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            data = response.read()
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {error.code} from {url}: {detail[:500]}") from error
    if not data:
        return {}
    return json.loads(data)


def github_get(path):
    token = os.environ.get("GITHUB_TOKEN", "")
    if not token:
        raise RuntimeError("GITHUB_TOKEN is unavailable.")
    return api_request(f"{GITHUB_API}{path}", token)


def open_pr_for_sha(repo, sha, default_branch):
    encoded_repo = urllib.parse.quote(repo, safe="/")
    associated_prs = github_get(f"/repos/{encoded_repo}/commits/{sha}/pulls")
    return next(
        (
            candidate
            for candidate in associated_prs
            if candidate.get("state") == "open"
            and candidate.get("head", {}).get("sha") == sha
            and candidate.get("base", {}).get("ref") == default_branch
        ),
        None,
    )


def vercel_preview_url(repo, pr_number, inspector_url):
    encoded_repo = urllib.parse.quote(repo, safe="/")
    comments = github_get(
        f"/repos/{encoded_repo}/issues/{pr_number}/comments?per_page=100"
    )
    for comment in reversed(comments):
        if comment.get("user", {}).get("login") != "vercel[bot]":
            continue
        body = comment.get("body", "")
        for line in body.splitlines():
            if not line.startswith("[vc]: "):
                continue
            parts = line.split(":", maxsplit=2)
            if len(parts) != 3:
                continue
            encoded_payload = parts[2].strip()
            padding = "=" * (-len(encoded_payload) % 4)
            try:
                metadata = json.loads(
                    base64.b64decode(
                        encoded_payload + padding,
                        altchars=b"-_",
                        validate=True,
                    )
                )
            except (ValueError, UnicodeDecodeError):
                continue
            if not isinstance(metadata, dict):
                continue
            projects = metadata.get("projects", [])
            if not isinstance(projects, list):
                continue
            for project in projects:
                if not isinstance(project, dict):
                    continue
                if project.get("inspectorUrl") != inspector_url:
                    continue
                preview_url = project.get("previewUrl", "")
                parsed = urlsplit(preview_url)
                if parsed.scheme == "https" and parsed.netloc:
                    return preview_url
    raise RuntimeError(
        f"Vercel preview URL for PR #{pr_number} was not found in its deployment comment."
    )


def check_status(repo, sha, required):
    encoded_repo = urllib.parse.quote(repo, safe="/")
    check_runs = github_get(
        f"/repos/{encoded_repo}/commits/{sha}/check-runs?per_page=100"
    )
    combined = github_get(f"/repos/{encoded_repo}/commits/{sha}/status")
    latest = {}
    sorted_runs = sorted(
        check_runs.get("check_runs", []),
        key=lambda run: run.get("started_at") or run.get("completed_at") or run.get("created_at") or "",
        reverse=True,
    )
    for run in sorted_runs:
        latest.setdefault(run.get("name"), run)

    missing_or_failed = []
    for name in required:
        run = latest.get(name)
        if not run:
            missing_or_failed.append(f"{name}: missing")
        elif run.get("status") != "completed" or run.get("conclusion") != "success":
            missing_or_failed.append(
                f"{name}: {run.get('conclusion') or run.get('status')}"
            )
    if combined.get("statuses") and combined.get("state") != "success":
        missing_or_failed.append(
            f"commit statuses: {combined.get('state', 'missing')}"
        )
    return not missing_or_failed, missing_or_failed


def wait_for_checks(repo, sha, required):
    for attempt in range(CHECK_POLL_ATTEMPTS):
        passed, failures = check_status(repo, sha, required)
        if passed:
            return
        if any(
            not item.endswith(": missing")
            and not item.endswith(": queued")
            and not item.endswith(": in_progress")
            and not item.endswith(": pending")
            for item in failures
        ):
            raise RuntimeError(
                "Required checks failed: " + "; ".join(failures)
            )
        if attempt + 1 < CHECK_POLL_ATTEMPTS:
            time.sleep(CHECK_POLL_SECONDS)
    raise RuntimeError(
        "Required checks did not finish in time: " + "; ".join(failures)
    )


def slack_escape(value):
    return str(value).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def post_slack(text, blocks):
    token = os.environ.get("SLACK_BOT_TOKEN", "")
    channel = os.environ.get("SLACK_CHANNEL_ID", "")
    if not token or not channel:
        raise RuntimeError("SLACK_BOT_TOKEN and SLACK_CHANNEL_ID are required.")
    response = api_request(
        f"{SLACK_API}/chat.postMessage",
        token,
        method="POST",
        body={"channel": channel, "text": text, "blocks": blocks},
        slack=True,
    )
    if not response.get("ok"):
        raise RuntimeError(f"Slack rejected the message: {response.get('error')}")


def notify_preview(event, repo, pr=None):
    deployment = event.get("deployment") or {}
    status = event.get("deployment_status") or {}
    environment = str(deployment.get("environment", "")).lower()
    if "preview" not in environment:
        print(f"Skipping non-preview deployment environment: {environment or 'unknown'}")
        return

    sha = deployment.get("sha", "")
    if len(sha) != 40 or any(character not in "0123456789abcdef" for character in sha):
        raise RuntimeError("Vercel preview deployment has no valid commit SHA.")

    preview_url = status.get("environment_url") or status.get("target_url")
    if not isinstance(preview_url, str) or not preview_url.startswith("https://"):
        raise RuntimeError("Vercel preview deployment has no HTTPS environment URL.")

    default_branch = os.environ.get("DEFAULT_BRANCH", "main")
    if pr is None:
        pr = open_pr_for_sha(repo, sha, default_branch)
    if not pr:
        print("No open PR for this preview SHA; no approval message was posted.")
        return

    required = [
        item.strip()
        for item in os.environ.get("REQUIRED_CHECKS", "").split(",")
        if item.strip()
    ]
    if not required:
        raise RuntimeError("The REQUIRED_CHECKS repository variable is empty.")
    wait_for_checks(repo, sha, required)

    button_value = json.dumps(
        {"repo": repo, "pr_number": pr["number"], "head_sha": sha},
        separators=(",", ":"),
    )
    if len(button_value) > 2000:
        raise RuntimeError("Slack button value exceeds 2,000 characters.")

    title = slack_escape(pr.get("title", "Pull request"))
    author = slack_escape(pr.get("user", {}).get("login", "unknown"))
    message = (
        "*PR approval required*\n"
        f"*PR:* <{pr['html_url']}|#{pr['number']} — {title}>\n"
        f"*Author:* `{author}`\n"
        f"*Commit:* `{sha[:12]}`\n"
        f"*Vercel preview:* <{preview_url}|Open preview>\n"
        f"*Required checks:* {len(required)}/{len(required)} passed"
    )
    post_slack(
        "PR approval required after CI and Vercel preview succeeded.",
        [
            {"type": "section", "text": {"type": "mrkdwn", "text": message}},
            {
                "type": "actions",
                "block_id": "pr_approval",
                "elements": [
                    {
                        "type": "button",
                        "action_id": "approve_pr",
                        "style": "primary",
                        "text": {"type": "plain_text", "text": "Approve & merge"},
                        "value": button_value,
                    },
                    {
                        "type": "button",
                        "action_id": "reject_pr",
                        "style": "danger",
                        "text": {"type": "plain_text", "text": "Reject PR"},
                        "value": button_value,
                    },
                ],
            },
        ],
    )
    print(f"Posted PR #{pr['number']} approval buttons for {sha[:12]}.")


def notify_production(event, repo):
    deployment = event.get("deployment") or {}
    status = event.get("deployment_status") or {}
    environment = str(deployment.get("environment", "")).lower()
    if "production" not in environment:
        print(f"Skipping non-production deployment environment: {environment or 'unknown'}")
        return

    sha = deployment.get("sha", "")
    production_url = status.get("environment_url") or status.get("target_url")
    if len(sha) != 40 or any(character not in "0123456789abcdef" for character in sha):
        raise RuntimeError("Vercel production deployment has no valid commit SHA.")
    if not isinstance(production_url, str) or not production_url.startswith("https://"):
        raise RuntimeError("Vercel production deployment has no HTTPS environment URL.")

    post_slack(
        "Deployed to production.",
        [
            {
                "type": "section",
                "text": {
                    "type": "mrkdwn",
                    "text": (
                        "*Deployed to production*\n"
                        f"*URL:* <{production_url}|Open live site>\n"
                        f"*Version:* `{sha}`\n"
                        f"*Repository:* `{slack_escape(repo)}`"
                    ),
                },
            }
        ],
    )
    print(f"Posted production deployment confirmation for {sha[:12]}.")


def notify_vercel_status(event, repo):
    if event.get("context") != "Vercel" or event.get("state") != "success":
        print("Skipping non-successful or non-Vercel commit status.")
        return

    sha = event.get("sha", "")
    if len(sha) != 40 or any(character not in "0123456789abcdef" for character in sha):
        raise RuntimeError("Vercel status has no valid commit SHA.")

    target_url = event.get("target_url", "")
    parsed_target = urlsplit(target_url)
    if parsed_target.scheme != "https" or parsed_target.hostname not in {
        "vercel.com",
        "www.vercel.com",
    }:
        raise RuntimeError("Vercel status has no valid deployment details URL.")

    default_branch = os.environ.get("DEFAULT_BRANCH", "main")
    pr = open_pr_for_sha(repo, sha, default_branch)
    if pr:
        preview_url = vercel_preview_url(repo, pr["number"], target_url)
        notify_preview(
            {
                "deployment": {"environment": "Preview", "sha": sha},
                "deployment_status": {
                    "state": "success",
                    "environment_url": preview_url,
                },
            },
            repo,
            pr=pr,
        )
        return

    encoded_repo = urllib.parse.quote(repo, safe="/")
    encoded_branch = urllib.parse.quote(default_branch, safe="")
    reference = github_get(
        f"/repos/{encoded_repo}/git/ref/heads/{encoded_branch}"
    )
    if reference.get("object", {}).get("sha") != sha:
        print("Vercel status is not for the current default-branch commit; skipping.")
        return

    production_url = os.environ.get("UPTIME_CHECK_URL", "")
    parsed_production = urlsplit(production_url)
    if parsed_production.scheme != "https" or not parsed_production.netloc:
        raise RuntimeError(
            "UPTIME_CHECK_URL must be configured as the HTTPS production health URL."
        )
    notify_production(
        {
            "deployment": {"environment": "Production", "sha": sha},
            "deployment_status": {
                "state": "success",
                "environment_url": production_url,
            },
        },
        repo,
    )


def main():
    event_path = os.environ.get("GITHUB_EVENT_PATH")
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    if not event_path or not repo:
        raise RuntimeError("GITHUB_EVENT_PATH and GITHUB_REPOSITORY are required.")
    with open(event_path, encoding="utf-8") as event_file:
        event = json.load(event_file)

    notify_vercel_status(event, repo)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"Deployment notification failed: {error}", file=sys.stderr)
        raise
