import datetime
import hashlib
import hmac
import json
import time
from urllib.parse import urlencode

import pytest

import bridge.app as bridge_module
from bridge.app import create_app


SIGNING_SECRET = "test-slack-signing-secret"
DISPATCH_SECRET = "test-dispatch-hmac-secret"
COMMIT_SHA = "a" * 40
PREVIOUS_SHA = "b" * 40


class FakeResponse:
    def __init__(self, status=204, body=b""):
        self.status = status
        self.body = body

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self, *_args):
        return self.body


def make_app(tmp_path, **overrides):
    config = {
        "TESTING": True,
        "SLACK_SIGNING_SECRET": SIGNING_SECRET,
        "SLACK_BOT_TOKEN": "xoxb-test-token",
        "SLACK_CHANNEL_ID": "CCHATOPS1",
        "SLACK_TEAM_ID": "TCHATOPS1",
        "ALERTMANAGER_WEBHOOK_SECRET": "test-alertmanager-secret",
        "APPROVER_IDS": "UAPPROVER,UAPPROVER2",
        "DEVELOPER_IDS": "UDEVELOPER",
        "GITHUB_SLACK_USER_MAP": {"dev-github": "UAPPROVER"},
        "GITHUB_TOKEN": "github-test-token",
        "GITHUB_OWNER": "example",
        "GITHUB_REPO": "chatops",
        "CHATOPS_DISPATCH_HMAC_SECRET": DISPATCH_SECRET,
        "DEFAULT_BRANCH": "main",
        "GITHUB_API_URL": "https://api.github.test",
        "SLACK_API_URL": "https://slack.test/api",
        "AUDIT_DB_PATH": str(tmp_path / "bridge.sqlite3"),
        "AUDIT_LOG_PATH": str(tmp_path / "audit.jsonl"),
        "PRODUCTION_TAG_FILE": str(tmp_path / "last_deployed_tag"),
    }
    config.update(overrides)
    return create_app(config)


def signed_post(client, path, form, *, timestamp=None, signature=None):
    timestamp = str(timestamp if timestamp is not None else int(time.time()))
    body = urlencode(form).encode()
    digest = hmac.new(
        SIGNING_SECRET.encode(),
        b"v0:" + timestamp.encode() + b":" + body,
        hashlib.sha256,
    ).hexdigest()
    headers = {
        "X-Slack-Request-Timestamp": timestamp,
        "X-Slack-Signature": signature or f"v0={digest}",
        "Content-Type": "application/x-www-form-urlencoded",
    }
    return client.post(path, data=body, headers=headers)


def approval_value(**overrides):
    expiry = (
        datetime.datetime.now(datetime.timezone.utc)
        + datetime.timedelta(minutes=10)
    ).isoformat()
    value = {
        "repository": "example/chatops",
        "operation": "deploy",
        "image_tag": COMMIT_SHA,
        "commit_sha": COMMIT_SHA,
        "trigger_event": "push",
        "github_actor": "dev-github",
        "approval_expires_at": expiry,
    }
    value.update(overrides)
    return value


def interaction_form(user_id, action_id, value, *, message_ts="1710000000.000001"):
    payload = {
        "type": "block_actions",
        "team": {"id": "TCHATOPS1"},
        "user": {"id": user_id, "name": "Test User"},
        "channel": {"id": "CCHATOPS1"},
        "message": {"ts": message_ts},
        "actions": [
            {
                "action_id": action_id,
                "value": json.dumps(value, separators=(",", ":")),
            }
        ],
    }
    return {"payload": json.dumps(payload, separators=(",", ":"))}


def install_fake_apis(monkeypatch, calls):
    def fake_urlopen(api_request, timeout):
        calls.append(api_request)
        if "api.github.test" in api_request.full_url:
            return FakeResponse()
        if "slack.test" in api_request.full_url:
            return FakeResponse(200, b'{"ok":true}')
        raise AssertionError(f"Unexpected URL: {api_request.full_url}")

    monkeypatch.setattr(bridge_module, "urlopen", fake_urlopen)


def read_audit(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


def test_approval_dispatches_signed_deploy_and_removes_buttons(tmp_path, monkeypatch):
    app = make_app(tmp_path)
    client = app.test_client()
    calls = []
    install_fake_apis(monkeypatch, calls)

    response = signed_post(
        client,
        "/slack/interactions",
        interaction_form(
            "UAPPROVER2",
            "approve_production",
            approval_value(),
        ),
    )

    assert response.status_code == 200
    assert response.json["text"].startswith("Approved by Test User at ")
    assert len(calls) == 2
    dispatch = json.loads(calls[0].data)
    assert dispatch["ref"] == "main"
    inputs = dispatch["inputs"]
    signed_fields = {
        key: inputs[key]
        for key in (
            "operation",
            "image_tag",
            "commit_sha",
            "slack_user_id",
            "slack_user_name",
            "issued_at",
        )
    }
    canonical = json.dumps(
        signed_fields,
        sort_keys=True,
        separators=(",", ":"),
    ).encode()
    expected = hmac.new(
        DISPATCH_SECRET.encode(),
        canonical,
        hashlib.sha256,
    ).hexdigest()
    assert inputs["operation"] == "deploy"
    assert inputs["image_tag"] == COMMIT_SHA
    assert hmac.compare_digest(inputs["signature"], expected)

    updated_message = json.loads(calls[1].data)
    assert updated_message["channel"] == "CCHATOPS1"
    assert updated_message["ts"] == "1710000000.000001"
    assert updated_message["blocks"][0]["type"] == "section"
    assert all(block["type"] != "actions" for block in updated_message["blocks"])
    audit = read_audit(tmp_path / "audit.jsonl")
    assert audit[-1]["outcome"] == "approved_and_dispatched"
    assert audit[-1]["build"] == COMMIT_SHA


def test_four_eyes_denial_does_not_consume_approval(tmp_path, monkeypatch):
    client = make_app(tmp_path).test_client()
    calls = []
    install_fake_apis(monkeypatch, calls)
    value = approval_value()

    first = signed_post(
        client,
        "/slack/interactions",
        interaction_form("UAPPROVER", "approve_production", value),
    )
    assert "cannot approve a release that you pushed" in first.json["text"]
    assert calls == []

    second = signed_post(
        client,
        "/slack/interactions",
        interaction_form("UAPPROVER2", "approve_production", value),
    )
    assert second.json["text"].startswith("Approved by Test User at ")
    assert len(calls) == 2
    audit = read_audit(tmp_path / "audit.jsonl")
    assert any(item["outcome"] == "denied:four_eyes" for item in audit)


def test_unauthorized_user_is_denied_and_audited(tmp_path):
    client = make_app(tmp_path).test_client()
    response = signed_post(
        client,
        "/slack/interactions",
        interaction_form("UDEVELOPER", "approve_production", approval_value()),
    )

    assert "Only configured production approvers" in response.json["text"]
    audit = read_audit(tmp_path / "audit.jsonl")
    assert audit[-1]["user"] == "UDEVELOPER"
    assert audit[-1]["outcome"] == "denied:not_approver"


def test_approver_cannot_run_developer_pipeline(tmp_path):
    client = make_app(tmp_path).test_client()
    response = signed_post(
        client,
        "/slack/commands",
        {
            "command": "/run-pipeline",
            "user_id": "UAPPROVER2",
            "user_name": "Approver",
            "team_id": "TCHATOPS1",
            "text": "",
        },
    )

    assert "Only configured developers" in response.json["text"]
    assert read_audit(tmp_path / "audit.jsonl")[-1]["outcome"] == "denied:not_developer"


def test_replayed_slack_request_is_not_processed_twice(tmp_path, monkeypatch):
    client = make_app(tmp_path).test_client()
    calls = []
    install_fake_apis(monkeypatch, calls)
    form = interaction_form("UAPPROVER2", "reject_production", approval_value())
    timestamp = int(time.time())

    first = signed_post(
        client,
        "/slack/interactions",
        form,
        timestamp=timestamp,
    )
    second = signed_post(
        client,
        "/slack/interactions",
        form,
        timestamp=timestamp,
    )

    assert first.status_code == 200
    assert second.json["text"] == "This Slack request was already processed."
    assert len(calls) == 1
    assert read_audit(tmp_path / "audit.jsonl")[-1]["outcome"] == "denied:replayed_request"


def test_expired_approval_updates_message_without_dispatch(tmp_path, monkeypatch):
    client = make_app(tmp_path).test_client()
    calls = []
    install_fake_apis(monkeypatch, calls)
    expired = (
        datetime.datetime.now(datetime.timezone.utc)
        - datetime.timedelta(seconds=1)
    ).isoformat()

    response = signed_post(
        client,
        "/slack/interactions",
        interaction_form(
            "UAPPROVER2",
            "approve_production",
            approval_value(approval_expires_at=expired),
        ),
    )

    assert "Approval expired" in response.json["text"]
    assert len(calls) == 1
    assert "chat.update" in calls[0].full_url
    assert read_audit(tmp_path / "audit.jsonl")[-1]["outcome"] == "expired"


def test_approval_expiry_cannot_be_extended_past_release_window(tmp_path, monkeypatch):
    client = make_app(tmp_path).test_client()
    calls = []
    install_fake_apis(monkeypatch, calls)
    extended = (
        datetime.datetime.now(datetime.timezone.utc)
        + datetime.timedelta(hours=2)
    ).isoformat()

    response = signed_post(
        client,
        "/slack/interactions",
        interaction_form(
            "UAPPROVER2",
            "approve_production",
            approval_value(approval_expires_at=extended),
        ),
    )

    assert "exceeds the 30-minute release window" in response.json["text"]
    assert calls == []
    assert read_audit(tmp_path / "audit.jsonl")[-1]["outcome"] == "denied:invalid_expiry"


def test_invalid_signature_is_denied_and_logged(tmp_path):
    client = make_app(tmp_path).test_client()
    response = signed_post(
        client,
        "/slack/commands",
        {"command": "/run-pipeline", "user_id": "UDEVELOPER"},
        signature="v0=invalid",
    )

    assert response.status_code == 401
    assert "signature is invalid" in response.json["text"]
    assert read_audit(tmp_path / "audit.jsonl")[-1]["outcome"] == "denied:invalid_signature"


def test_stale_slack_request_timestamp_is_rejected(tmp_path):
    client = make_app(tmp_path).test_client()
    response = signed_post(
        client,
        "/slack/commands",
        {"command": "/run-pipeline", "user_id": "UDEVELOPER"},
        timestamp=int(time.time()) - 301,
    )

    assert response.status_code == 401
    assert "outside the allowed time window" in response.json["text"]
    assert read_audit(tmp_path / "audit.jsonl")[-1]["outcome"] == "denied:stale_request"


def test_developer_command_dispatches_pipeline_and_audits(tmp_path, monkeypatch):
    client = make_app(tmp_path).test_client()
    calls = []
    install_fake_apis(monkeypatch, calls)
    response = signed_post(
        client,
        "/slack/commands",
        {
            "command": "/run-pipeline",
            "user_id": "UDEVELOPER",
            "user_name": "Developer",
            "team_id": "TCHATOPS1",
            "text": "",
        },
    )

    assert response.json["text"] == "Pipeline started on the default branch."
    assert len(calls) == 1
    assert json.loads(calls[0].data) == {"ref": "main"}
    assert read_audit(tmp_path / "audit.jsonl")[-1]["outcome"] == "pipeline_dispatched"


def test_rollback_command_dispatches_saved_production_tag(tmp_path, monkeypatch):
    client = make_app(tmp_path).test_client()
    (tmp_path / "last_deployed_tag").write_text(PREVIOUS_SHA)
    (tmp_path / "previous_deployed_tag").write_text(COMMIT_SHA)
    calls = []
    install_fake_apis(monkeypatch, calls)

    response = signed_post(
        client,
        "/slack/commands",
        {
            "command": "/rollback",
            "user_id": "UDEVELOPER",
            "user_name": "Developer",
            "team_id": "TCHATOPS1",
            "text": "",
        },
    )

    assert "Rollback started" in response.json["text"]
    dispatch = json.loads(calls[0].data)
    assert dispatch["inputs"]["operation"] == "rollback"
    assert dispatch["inputs"]["commit_sha"] == PREVIOUS_SHA
    assert dispatch["inputs"]["image_tag"] == ""


def test_stale_alert_rollback_is_denied(tmp_path, monkeypatch):
    client = make_app(tmp_path).test_client()
    (tmp_path / "last_deployed_tag").write_text(COMMIT_SHA)
    calls = []
    install_fake_apis(monkeypatch, calls)

    response = signed_post(
        client,
        "/slack/interactions",
        interaction_form(
            "UDEVELOPER",
            "rollback_production",
            {"image_tag": PREVIOUS_SHA},
        ),
    )

    assert "This alert is stale" in response.json["text"]
    assert calls == []
    assert read_audit(tmp_path / "audit.jsonl")[-1]["outcome"] == "denied:stale_alert"


def test_alertmanager_posts_production_rollback_button(tmp_path, monkeypatch):
    client = make_app(tmp_path).test_client()
    (tmp_path / "last_deployed_tag").write_text(COMMIT_SHA)
    (tmp_path / "previous_deployed_tag").write_text(PREVIOUS_SHA)
    calls = []
    install_fake_apis(monkeypatch, calls)

    response = client.post(
        "/alertmanager/webhook",
        json={
            "status": "firing",
            "alerts": [
                {
                    "labels": {
                        "alertname": "ChatOpsErrorRateHigh",
                        "environment": "production",
                        "severity": "warning",
                    },
                    "annotations": {
                        "summary": "Production error rate is high.",
                        "description": "Error rate is above the configured limit.",
                    },
                }
            ],
        },
        headers={"Authorization": "Bearer test-alertmanager-secret"},
    )

    assert response.status_code == 200
    assert len(calls) == 1
    message = json.loads(calls[0].data)
    assert message["channel"] == "CCHATOPS1"
    rollback = message["blocks"][-1]
    assert rollback["type"] == "actions"
    button = rollback["elements"][0]
    assert button["action_id"] == "rollback_production"
    assert json.loads(button["value"]) == {
        "image_tag": COMMIT_SHA,
        "commit_sha": COMMIT_SHA,
    }
    interaction = signed_post(
        client,
        "/slack/interactions",
        interaction_form(
            "UDEVELOPER",
            button["action_id"],
            json.loads(button["value"]),
        ),
    )
    assert interaction.status_code == 200
    assert "Rollback started" in interaction.json["text"]
    assert len(calls) == 3
    dispatch = json.loads(calls[1].data)
    assert dispatch["inputs"]["operation"] == "rollback"
    assert dispatch["inputs"]["commit_sha"] == COMMIT_SHA
    updated_message = json.loads(calls[2].data)
    assert updated_message["channel"] == "CCHATOPS1"
    assert all(block["type"] != "actions" for block in updated_message["blocks"])
    audit = read_audit(tmp_path / "audit.jsonl")
    assert audit[-1]["outcome"] == "rollback_dispatched"
    assert audit[-1]["build"] == COMMIT_SHA


def test_alertmanager_rejects_bad_token_and_audits(tmp_path, monkeypatch):
    client = make_app(tmp_path).test_client()
    calls = []
    install_fake_apis(monkeypatch, calls)

    response = client.post(
        "/alertmanager/webhook",
        json={"status": "firing", "alerts": []},
        headers={"Authorization": "Bearer wrong-token"},
    )

    assert response.status_code == 401
    assert calls == []
    audit = read_audit(tmp_path / "audit.jsonl")
    assert audit[-1]["outcome"] == "denied:invalid_alertmanager_token"


def test_alertmanager_omits_rollback_when_production_tag_is_missing(tmp_path, monkeypatch):
    client = make_app(tmp_path).test_client()
    calls = []
    install_fake_apis(monkeypatch, calls)

    response = client.post(
        "/alertmanager/webhook",
        json={
            "status": "firing",
            "alerts": [
                {
                    "labels": {"environment": "production"},
                    "annotations": {"summary": "Application down."},
                }
            ],
        },
        headers={"Authorization": "Bearer test-alertmanager-secret"},
    )

    assert response.status_code == 200
    message = json.loads(calls[0].data)
    assert all(block["type"] != "actions" for block in message["blocks"])


def test_rollback_command_without_previous_tag_does_not_dispatch(tmp_path, monkeypatch):
    client = make_app(tmp_path).test_client()
    (tmp_path / "last_deployed_tag").write_text(COMMIT_SHA)
    calls = []
    install_fake_apis(monkeypatch, calls)

    response = signed_post(
        client,
        "/slack/commands",
        {
            "command": "/rollback",
            "user_id": "UDEVELOPER",
            "user_name": "Developer",
            "team_id": "TCHATOPS1",
            "text": "",
        },
    )

    assert "No previous production image is recorded" in response.json["text"]
    assert calls == []
    assert read_audit(tmp_path / "audit.jsonl")[-1]["outcome"] == (
        "denied:missing_previous_production_tag"
    )


def test_create_app_requires_separate_roles_and_valid_settings(tmp_path):
    with pytest.raises(RuntimeError, match="must be separate"):
        make_app(tmp_path, DEVELOPER_IDS="UAPPROVER")


def test_create_app_reads_alertmanager_webhook_secret_file(tmp_path):
    secret_file = tmp_path / "alertmanager_webhook_token"
    secret_file.write_text("test-secret-from-mounted-file\n")

    app = make_app(
        tmp_path,
        ALERTMANAGER_WEBHOOK_SECRET="",
        ALERTMANAGER_WEBHOOK_SECRET_FILE=str(secret_file),
    )

    assert app.config["ALERTMANAGER_WEBHOOK_SECRET"] == "test-secret-from-mounted-file"

