import importlib.util
import json
from pathlib import Path


SCRIPT_PATH = (
    Path(__file__).resolve().parents[1]
    / ".github"
    / "scripts"
    / "vercel-deployment-notify.py"
)
SPEC = importlib.util.spec_from_file_location("vercel_deployment_notify", SCRIPT_PATH)
NOTIFIER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(NOTIFIER)


def test_preview_notification_buttons_contain_only_pr_identity(monkeypatch):
    repo = "owner/repo"
    sha = "a" * 40
    event = {
        "deployment": {"environment": "Preview", "sha": sha},
        "deployment_status": {
            "state": "success",
            "environment_url": "https://preview.example.test",
        },
    }
    pr = {
        "number": 12,
        "state": "open",
        "head": {"sha": sha},
        "base": {"ref": "main"},
        "title": "Sample PR",
        "html_url": "https://github.com/owner/repo/pull/12",
        "user": {"login": "developer"},
    }
    sent = []

    monkeypatch.setenv("DEFAULT_BRANCH", "main")
    monkeypatch.setenv("REQUIRED_CHECKS", "unit-tests")
    monkeypatch.setattr(NOTIFIER, "github_get", lambda _path: [pr])
    monkeypatch.setattr(NOTIFIER, "wait_for_checks", lambda *_args: None)
    monkeypatch.setattr(
        NOTIFIER,
        "post_slack",
        lambda text, blocks: sent.append((text, blocks)),
    )

    NOTIFIER.notify_preview(event, repo)

    assert len(sent) == 1
    elements = sent[0][1][1]["elements"]
    assert [button["action_id"] for button in elements] == ["approve_pr", "reject_pr"]
    for button in elements:
        assert json.loads(button["value"]) == {
            "repo": repo,
            "pr_number": 12,
            "head_sha": sha,
        }


def test_production_notification_includes_live_url_and_version(monkeypatch):
    sha = "b" * 40
    event = {
        "deployment": {"environment": "Production", "sha": sha},
        "deployment_status": {
            "state": "success",
            "environment_url": "https://live.example.test",
        },
    }
    sent = []
    monkeypatch.setattr(
        NOTIFIER,
        "post_slack",
        lambda text, blocks: sent.append((text, blocks)),
    )

    NOTIFIER.notify_production(event, "owner/repo")

    assert sent[0][0] == "Deployed to production."
    message = sent[0][1][0]["text"]["text"]
    assert "https://live.example.test" in message
    assert sha in message


def test_required_checks_pass_without_legacy_commit_statuses(monkeypatch):
    def github_get(path):
        if path.endswith("/check-runs?per_page=100"):
            return {
                "check_runs": [
                    {"name": "unit-tests", "status": "completed", "conclusion": "success"}
                ]
            }
        return {"state": "pending", "statuses": []}

    monkeypatch.setattr(NOTIFIER, "github_get", github_get)

    passed, failures = NOTIFIER.check_status("owner/repo", "a" * 40, ["unit-tests"])

    assert passed is True
    assert failures == []
