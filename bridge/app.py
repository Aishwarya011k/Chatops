import datetime
import hashlib
import hmac
import json
import os
import re
import sqlite3
import time
from pathlib import Path
from typing import Any, Mapping
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlparse
from urllib.request import Request, urlopen

from flask import Flask, jsonify, request


SLACK_ID_PATTERN = re.compile(r"^[A-Z0-9]{2,32}$")
GIT_SHA_PATTERN = re.compile(r"^[0-9a-f]{40}$")
SLACK_MAX_CLOCK_SKEW_SECONDS = 300


class BridgeError(Exception):
    def __init__(
        self,
        message: str,
        *,
        outcome: str,
        status_code: int = 200,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.outcome = outcome
        self.status_code = status_code


class ReplayRequest(Exception):
    pass


def _environment_config() -> dict[str, Any]:
    return {
        "SLACK_SIGNING_SECRET": os.getenv("SLACK_SIGNING_SECRET", ""),
        "SLACK_BOT_TOKEN": os.getenv("SLACK_BOT_TOKEN", ""),
        "SLACK_CHANNEL_ID": os.getenv("SLACK_CHANNEL_ID", ""),
        "SLACK_TEAM_ID": os.getenv("SLACK_TEAM_ID", ""),
        "ALERTMANAGER_WEBHOOK_SECRET": os.getenv("ALERTMANAGER_WEBHOOK_SECRET", ""),
        "ALERTMANAGER_WEBHOOK_SECRET_FILE": os.getenv(
            "ALERTMANAGER_WEBHOOK_SECRET_FILE",
            "/run/secrets/alertmanager_webhook_token",
        ),
        "APPROVER_IDS": os.getenv("APPROVER_IDS", ""),
        "DEVELOPER_IDS": os.getenv("DEVELOPER_IDS", ""),
        "GITHUB_SLACK_USER_MAP": os.getenv("GITHUB_SLACK_USER_MAP", ""),
        "GITHUB_TOKEN": os.getenv("GITHUB_TOKEN", ""),
        "GITHUB_OWNER": os.getenv("GITHUB_OWNER", ""),
        "GITHUB_REPO": os.getenv("GITHUB_REPO", ""),
        "CHATOPS_DISPATCH_HMAC_SECRET": os.getenv(
            "CHATOPS_DISPATCH_HMAC_SECRET", ""
        ),
        "DEFAULT_BRANCH": os.getenv("DEFAULT_BRANCH", "main"),
        "PIPELINE_WORKFLOW": os.getenv("PIPELINE_WORKFLOW", "pipeline.yml"),
        "PRODUCTION_WORKFLOW": os.getenv("PRODUCTION_WORKFLOW", "production.yml"),
        "GITHUB_API_URL": os.getenv("GITHUB_API_URL", "https://api.github.com"),
        "SLACK_API_URL": os.getenv("SLACK_API_URL", "https://slack.com/api"),
        "AUDIT_DB_PATH": os.getenv("AUDIT_DB_PATH", "/data/bridge.sqlite3"),
        "AUDIT_LOG_PATH": os.getenv("AUDIT_LOG_PATH", "/data/audit.log"),
        "PRODUCTION_TAG_FILE": os.getenv(
            "PRODUCTION_TAG_FILE",
            "/data/production/last_deployed_tag",
        ),
        "MAX_CONTENT_LENGTH": 1_000_000,
    }


def _parse_slack_ids(raw: str, setting: str) -> set[str]:
    if not isinstance(raw, str):
        raise RuntimeError(f"{setting} must be a comma-separated list of Slack IDs.")
    values = {value.strip() for value in raw.split(",") if value.strip()}
    if not values:
        raise RuntimeError(f"{setting} must contain at least one Slack user ID.")
    invalid = sorted(value for value in values if not SLACK_ID_PATTERN.fullmatch(value))
    if invalid:
        raise RuntimeError(f"{setting} contains invalid Slack user IDs.")
    return values


def _parse_identity_map(raw: Any) -> dict[str, str]:
    if isinstance(raw, str):
        try:
            mapping = json.loads(raw)
        except json.JSONDecodeError as error:
            raise RuntimeError("GITHUB_SLACK_USER_MAP must be a JSON object.") from error
    else:
        mapping = raw
    if not isinstance(mapping, dict) or not mapping:
        raise RuntimeError("GITHUB_SLACK_USER_MAP must be a non-empty JSON object.")

    normalized: dict[str, str] = {}
    for identity, slack_id in mapping.items():
        if not isinstance(identity, str) or not identity.strip():
            raise RuntimeError("GITHUB_SLACK_USER_MAP has an empty identity key.")
        if not isinstance(slack_id, str) or not SLACK_ID_PATTERN.fullmatch(slack_id):
            raise RuntimeError("GITHUB_SLACK_USER_MAP values must be Slack user IDs.")
        normalized_key = identity.strip().casefold()
        if normalized_key in normalized and normalized[normalized_key] != slack_id:
            raise RuntimeError("GITHUB_SLACK_USER_MAP has conflicting identity keys.")
        normalized[normalized_key] = slack_id
    return normalized


def _validate_https_url(value: str, setting: str) -> None:
    if not isinstance(value, str):
        raise RuntimeError(f"{setting} must be an HTTPS URL.")
    parsed = urlparse(value)
    if parsed.scheme != "https" or not parsed.netloc:
        raise RuntimeError(f"{setting} must be an HTTPS URL.")


def _initialize_database(path: str) -> None:
    database_path = Path(path)
    database_path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    connection = sqlite3.connect(database_path, timeout=5)
    try:
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS slack_replays (
                signature TEXT PRIMARY KEY,
                slack_timestamp INTEGER NOT NULL
            )
            """
        )
        connection.execute(
            """
            CREATE TABLE IF NOT EXISTS message_decisions (
                channel_id TEXT NOT NULL,
                message_ts TEXT NOT NULL,
                action TEXT NOT NULL,
                user_id TEXT NOT NULL,
                build TEXT NOT NULL,
                created_at TEXT NOT NULL,
                outcome TEXT NOT NULL,
                PRIMARY KEY (channel_id, message_ts)
            )
            """
        )
        connection.commit()
    finally:
        connection.close()


def _audit(
    app: Flask,
    *,
    user_id: str,
    user_name: str,
    action: str,
    build: str,
    outcome: str,
) -> None:
    path = Path(app.config["AUDIT_LOG_PATH"])
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    record = {
        "user": user_id[:128] or "unknown",
        "user_name": user_name[:128],
        "action": action[:128],
        "build": build[:128],
        "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "outcome": outcome[:256],
    }
    descriptor = os.open(path, os.O_CREAT | os.O_APPEND | os.O_WRONLY, 0o600)
    try:
        os.write(
            descriptor,
            (json.dumps(record, separators=(",", ":"), ensure_ascii=True) + "\n").encode(),
        )
    finally:
        os.close(descriptor)


def _verify_slack_request(app: Flask, body: bytes) -> tuple[str, int]:
    timestamp = request.headers.get("X-Slack-Request-Timestamp", "")
    supplied_signature = request.headers.get("X-Slack-Signature", "")
    try:
        parsed_timestamp = int(timestamp)
    except ValueError as error:
        raise BridgeError(
            "Missing or invalid Slack request timestamp.",
            outcome="denied:invalid_timestamp",
            status_code=401,
        ) from error

    if abs(int(time.time()) - parsed_timestamp) > SLACK_MAX_CLOCK_SKEW_SECONDS:
        raise BridgeError(
            "Slack request timestamp is outside the allowed time window.",
            outcome="denied:stale_request",
            status_code=401,
        )

    base_string = b"v0:" + timestamp.encode() + b":" + body
    digest = hmac.new(
        app.config["SLACK_SIGNING_SECRET"].encode(),
        base_string,
        hashlib.sha256,
    ).hexdigest()
    expected_signature = f"v0={digest}"
    if not hmac.compare_digest(expected_signature, supplied_signature):
        raise BridgeError(
            "Slack request signature is invalid.",
            outcome="denied:invalid_signature",
            status_code=401,
        )
    return supplied_signature, parsed_timestamp


def _consume_replay_nonce(app: Flask, signature: str, timestamp: int) -> None:
    connection = sqlite3.connect(app.config["AUDIT_DB_PATH"], timeout=5)
    try:
        connection.execute("BEGIN IMMEDIATE")
        connection.execute(
            "DELETE FROM slack_replays WHERE slack_timestamp < ?",
            (int(time.time()) - (SLACK_MAX_CLOCK_SKEW_SECONDS * 2),),
        )
        try:
            connection.execute(
                "INSERT INTO slack_replays (signature, slack_timestamp) VALUES (?, ?)",
                (signature, timestamp),
            )
        except sqlite3.IntegrityError as error:
            connection.rollback()
            raise ReplayRequest from error
        connection.commit()
    finally:
        connection.close()


def _audit_context_from_request() -> tuple[str, str, str, str]:
    if request.path == "/slack/commands":
        return (
            request.form.get("user_id", "unknown"),
            request.form.get("user_name", ""),
            request.form.get("command", "slash_command"),
            request.form.get("text", ""),
        )

    try:
        payload = json.loads(request.form.get("payload", ""))
    except json.JSONDecodeError:
        return "unknown", "", "malformed_interaction", ""
    if not isinstance(payload, dict):
        return "unknown", "", "malformed_interaction", ""
    user = payload.get("user") or {}
    if not isinstance(user, dict):
        user = {}
    actions = payload.get("actions") or []
    if (
        not isinstance(actions, list)
        or not actions
        or not isinstance(actions[0], dict)
    ):
        user_id = user.get("id", "unknown")
        user_name = user.get("name", "")
        return (
            user_id if isinstance(user_id, str) else "unknown",
            user_name if isinstance(user_name, str) else "",
            "interaction",
            "",
        )
    action_id = actions[0].get("action_id", "interaction")
    if not isinstance(action_id, str):
        action_id = "interaction"
    value = {}
    try:
        value = json.loads(actions[0].get("value", "{}"))
    except (json.JSONDecodeError, TypeError):
        value = {}
    if not isinstance(value, dict):
        value = {}
    user_id = user.get("id", "unknown")
    user_name = user.get("name", user.get("username", ""))
    build = value.get("commit_sha", value.get("image_tag", ""))
    return (
        user_id if isinstance(user_id, str) else "unknown",
        user_name if isinstance(user_name, str) else "",
        action_id,
        build if isinstance(build, str) else "",
    )


def _slack_reply(text: str, status_code: int = 200):
    return jsonify(response_type="ephemeral", text=text), status_code


def _parse_interaction() -> dict[str, Any]:
    raw_payload = request.form.get("payload")
    if not raw_payload:
        raise BridgeError(
            "Missing Slack interaction payload.",
            outcome="denied:missing_payload",
            status_code=400,
        )
    try:
        payload = json.loads(raw_payload)
    except json.JSONDecodeError as error:
        raise BridgeError(
            "Slack interaction payload is not valid JSON.",
            outcome="denied:malformed_payload",
            status_code=400,
        ) from error
    if not isinstance(payload, dict):
        raise BridgeError(
            "Slack interaction payload must be a JSON object.",
            outcome="denied:malformed_payload",
            status_code=400,
        )
    return payload


def _require_team(app: Flask, payload: Mapping[str, Any]) -> None:
    team = payload.get("team") or {}
    team_id = team.get("id") if isinstance(team, dict) else None
    team_id = team_id or payload.get("team_id")
    if team_id != app.config["SLACK_TEAM_ID"]:
        raise BridgeError(
            "This Slack workspace is not authorized to use the bridge.",
            outcome="denied:wrong_workspace",
        )


def _user_details(payload: Mapping[str, Any]) -> tuple[str, str]:
    user = payload.get("user") or {}
    if not isinstance(user, dict):
        return "", ""
    user_id = user.get("id", "")
    user_id = user_id if isinstance(user_id, str) else ""
    user_name = user.get("name") or user.get("username") or user_id
    if not isinstance(user_name, str):
        user_name = user_id
    return user_id[:128], user_name[:128]


def _parse_action_value(action: Mapping[str, Any]) -> dict[str, Any]:
    raw_value = action.get("value", "{}")
    try:
        value = (
            json.loads(raw_value)
            if isinstance(raw_value, str)
            else raw_value
        )
    except json.JSONDecodeError as error:
        raise BridgeError(
            "The Slack button has invalid action data.",
            outcome="denied:malformed_action",
            status_code=400,
        ) from error
    if not isinstance(value, dict):
        raise BridgeError(
            "The Slack button action data must be a JSON object.",
            outcome="denied:malformed_action",
            status_code=400,
        )
    return value


def _build_from_value(value: Mapping[str, Any]) -> str:
    return str(value.get("commit_sha") or value.get("image_tag") or "")


def _parse_sha(value: Any, label: str) -> str:
    if not isinstance(value, str) or not GIT_SHA_PATTERN.fullmatch(value):
        raise BridgeError(
            f"{label} must be a full lowercase Git commit SHA.",
            outcome="denied:invalid_build",
        )
    return value


def _parse_approval_expiry(value: Any) -> datetime.datetime:
    if not isinstance(value, str):
        raise BridgeError(
            "Approval expiry is missing; request a fresh approval.",
            outcome="denied:missing_expiry",
        )
    try:
        expiry = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as error:
        raise BridgeError(
            "Approval expiry is invalid; request a fresh approval.",
            outcome="denied:invalid_expiry",
        ) from error
    if expiry.tzinfo is None:
        raise BridgeError(
            "Approval expiry must include a timezone.",
            outcome="denied:invalid_expiry",
        )
    return expiry.astimezone(datetime.timezone.utc)


def _reserve_decision(
    app: Flask,
    *,
    channel_id: str,
    message_ts: str,
    action: str,
    user_id: str,
    build: str,
) -> None:
    connection = sqlite3.connect(app.config["AUDIT_DB_PATH"], timeout=5)
    try:
        connection.execute("BEGIN IMMEDIATE")
        try:
            connection.execute(
                """
                INSERT INTO message_decisions
                    (channel_id, message_ts, action, user_id, build, created_at, outcome)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    channel_id,
                    message_ts,
                    action,
                    user_id,
                    build,
                    datetime.datetime.now(datetime.timezone.utc).isoformat(),
                    "processing",
                ),
            )
        except sqlite3.IntegrityError as error:
            connection.rollback()
            raise BridgeError(
                "This Slack message has already been handled.",
                outcome="denied:already_handled",
            ) from error
        connection.commit()
    finally:
        connection.close()


def _finish_decision(
    app: Flask,
    *,
    channel_id: str,
    message_ts: str,
    outcome: str,
) -> None:
    connection = sqlite3.connect(app.config["AUDIT_DB_PATH"], timeout=5)
    try:
        cursor = connection.execute(
            """
            UPDATE message_decisions
            SET outcome = ?
            WHERE channel_id = ? AND message_ts = ?
            """,
            (outcome, channel_id, message_ts),
        )
        if cursor.rowcount != 1:
            connection.rollback()
            raise RuntimeError("Unable to update the recorded Slack message decision.")
        connection.commit()
    finally:
        connection.close()


def _github_dispatch(
    app: Flask,
    workflow: str,
    payload: Mapping[str, Any],
) -> None:
    owner = quote(app.config["GITHUB_OWNER"], safe="")
    repository = quote(app.config["GITHUB_REPO"], safe="")
    workflow_id = quote(workflow, safe="")
    api_url = app.config["GITHUB_API_URL"].rstrip("/")
    url = f"{api_url}/repos/{owner}/{repository}/actions/workflows/{workflow_id}/dispatches"
    body = json.dumps(payload).encode()
    api_request = Request(
        url,
        data=body,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {app.config['GITHUB_TOKEN']}",
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
        method="POST",
    )
    try:
        with urlopen(api_request, timeout=10) as response:
            if response.status != 204:
                raise BridgeError(
                    f"GitHub returned HTTP {response.status} for workflow dispatch.",
                    outcome="github_dispatch_failed",
                )
    except HTTPError as error:
        raise BridgeError(
            f"GitHub rejected the workflow dispatch (HTTP {error.code}).",
            outcome="github_dispatch_failed",
        ) from error
    except (TimeoutError, URLError) as error:
        raise BridgeError(
            "GitHub could not be reached to start the workflow.",
            outcome="github_dispatch_failed",
        ) from error


def _dispatch_pipeline(app: Flask) -> None:
    _github_dispatch(
        app,
        app.config["PIPELINE_WORKFLOW"],
        {"ref": app.config["DEFAULT_BRANCH"]},
    )


def _dispatch_production(
    app: Flask,
    *,
    operation: str,
    image_tag: str,
    commit_sha: str,
    slack_user_id: str,
    slack_user_name: str,
) -> None:
    issued_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
    signed_fields = {
        "operation": operation,
        "image_tag": image_tag,
        "commit_sha": commit_sha,
        "slack_user_id": slack_user_id,
        "slack_user_name": slack_user_name,
        "issued_at": issued_at,
    }
    canonical = json.dumps(
        signed_fields,
        sort_keys=True,
        separators=(",", ":"),
    ).encode()
    signature = hmac.new(
        app.config["CHATOPS_DISPATCH_HMAC_SECRET"].encode(),
        canonical,
        hashlib.sha256,
    ).hexdigest()
    inputs = {**signed_fields, "signature": signature}
    _github_dispatch(
        app,
        app.config["PRODUCTION_WORKFLOW"],
        {"ref": app.config["DEFAULT_BRANCH"], "inputs": inputs},
    )


def _slack_api(app: Flask, method: str, payload: Mapping[str, Any]) -> dict[str, Any]:
    url = f"{app.config['SLACK_API_URL'].rstrip('/')}/{method}"
    slack_request = Request(
        url,
        data=json.dumps(payload).encode(),
        headers={
            "Authorization": f"Bearer {app.config['SLACK_BOT_TOKEN']}",
            "Content-Type": "application/json; charset=utf-8",
        },
        method="POST",
    )
    try:
        with urlopen(slack_request, timeout=10) as response:
            result = json.load(response)
    except HTTPError as error:
        raise BridgeError(
            f"Slack rejected the message update (HTTP {error.code}).",
            outcome="slack_update_failed",
        ) from error
    except (TimeoutError, URLError) as error:
        raise BridgeError(
            "Slack could not be reached to update the message.",
            outcome="slack_update_failed",
        ) from error
    if not isinstance(result, dict) or not result.get("ok"):
        error_name = result.get("error", "unknown_error") if isinstance(result, dict) else "invalid_response"
        raise BridgeError(
            f"Slack rejected the message update: {error_name}.",
            outcome="slack_update_failed",
        )
    return result


def _escape_slack_text(value: str) -> str:
    return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _update_original_message(
    app: Flask,
    *,
    channel_id: str,
    message_ts: str,
    text: str,
) -> None:
    _slack_api(
        app,
        "chat.update",
        {
            "channel": channel_id,
            "ts": message_ts,
            "text": text,
            "blocks": [
                {
                    "type": "section",
                    "text": {"type": "mrkdwn", "text": _escape_slack_text(text)},
                }
            ],
            "attachments": [],
        },
    )


def _require_user_id(user_id: str) -> None:
    if not SLACK_ID_PATTERN.fullmatch(user_id):
        raise BridgeError(
            "Slack did not provide a valid user ID.",
            outcome="denied:invalid_user",
            status_code=400,
        )


def _require_approver(app: Flask, user_id: str) -> None:
    if user_id not in app.config["APPROVER_ID_SET"]:
        raise BridgeError(
            "Only configured production approvers may approve or reject releases.",
            outcome="denied:not_approver",
        )


def _require_developer(app: Flask, user_id: str) -> None:
    if user_id not in app.config["DEVELOPER_ID_SET"]:
        raise BridgeError(
            "Only configured developers may run pipelines, deploy staging, or roll back.",
            outcome="denied:not_developer",
        )


def _validate_approval_context(app: Flask, value: Mapping[str, Any]) -> str:
    expected_repository = f"{app.config['GITHUB_OWNER']}/{app.config['GITHUB_REPO']}"
    if value.get("repository") != expected_repository:
        raise BridgeError(
            "This approval belongs to a different repository.",
            outcome="denied:wrong_repository",
        )
    if value.get("operation") != "deploy":
        raise BridgeError(
            "This Slack message is not a production deploy approval.",
            outcome="denied:wrong_operation",
        )
    image_tag = _parse_sha(value.get("image_tag"), "image_tag")
    commit_sha = _parse_sha(value.get("commit_sha"), "commit_sha")
    if image_tag != commit_sha:
        raise BridgeError(
            "The image tag does not match the approved commit.",
            outcome="denied:tag_mismatch",
        )
    return commit_sha


def _resolve_pusher_slack_id(app: Flask, value: Mapping[str, Any]) -> str:
    trigger_event = value.get("trigger_event")
    if trigger_event == "push":
        identities = [value.get("github_actor")]
    elif trigger_event == "workflow_dispatch":
        identities = [
            value.get("commit_author_login"),
            value.get("commit_author_email"),
        ]
    else:
        raise BridgeError(
            "Cannot verify who pushed this release; approval is blocked.",
            outcome="denied:unknown_pusher",
        )

    identity_map = app.config["GITHUB_SLACK_USER_MAP"]
    for identity in identities:
        if isinstance(identity, str) and identity.strip():
            slack_id = identity_map.get(identity.strip().casefold())
            if slack_id:
                return slack_id
    raise BridgeError(
        "Cannot map the release pusher to a Slack user; configure the identity map.",
        outcome="denied:unmapped_pusher",
    )


def _approval_expired(value: Mapping[str, Any]) -> bool:
    expiry = _parse_approval_expiry(value.get("approval_expires_at"))
    now = datetime.datetime.now(datetime.timezone.utc)
    if expiry > now + datetime.timedelta(minutes=31):
        raise BridgeError(
            "Approval expiry exceeds the 30-minute release window.",
            outcome="denied:invalid_expiry",
        )
    return now >= expiry


def _read_current_production_tag(app: Flask) -> str:
    path = Path(app.config["PRODUCTION_TAG_FILE"])
    try:
        tag = path.read_text(encoding="utf-8").strip()
    except FileNotFoundError as error:
        raise BridgeError(
            "No current production tag is recorded, so rollback cannot be started.",
            outcome="denied:missing_production_tag",
        ) from error
    except OSError as error:
        raise BridgeError(
            "The production tag state could not be read.",
            outcome="production_tag_read_failed",
        ) from error
    return _parse_sha(tag, "current production tag")


def _read_previous_production_tag(app: Flask) -> str:
    path = Path(app.config["PRODUCTION_TAG_FILE"]).with_name("previous_deployed_tag")
    try:
        tag = path.read_text(encoding="utf-8").strip()
    except FileNotFoundError as error:
        raise BridgeError(
            "No previous production image is recorded, so rollback cannot be started.",
            outcome="denied:missing_previous_production_tag",
        ) from error
    except OSError as error:
        raise BridgeError(
            "The previous production tag state could not be read.",
            outcome="production_tag_read_failed",
        ) from error
    if tag in {"", "none"}:
        raise BridgeError(
            "No previous production image is recorded, so rollback cannot be started.",
            outcome="denied:missing_previous_production_tag",
        )
    return _parse_sha(tag, "previous production tag")


def _validate_alert_version(value: Mapping[str, Any], current_tag: str) -> None:
    alert_tag = value.get("image_tag") or value.get("commit_sha")
    if alert_tag is None:
        raise BridgeError(
            "The alert has no image version; refresh the alert before rolling back.",
            outcome="denied:missing_alert_version",
        )
    alert_tag = _parse_sha(alert_tag, "alert image tag")
    if alert_tag != current_tag:
        raise BridgeError(
            "This alert is stale; production is running a different image now.",
            outcome="denied:stale_alert",
        )


def _execute_approval(
    app: Flask,
    *,
    action_id: str,
    value: Mapping[str, Any],
    user_id: str,
    user_name: str,
    channel_id: str,
    message_ts: str,
) -> tuple[str, str]:
    _require_approver(app, user_id)
    commit_sha = _validate_approval_context(app, value)
    expired = _approval_expired(value)
    if not expired and action_id == "approve_production":
        pusher_slack_id = _resolve_pusher_slack_id(app, value)
        if pusher_slack_id == user_id:
            raise BridgeError(
                "You cannot approve a release that you pushed.",
                outcome="denied:four_eyes",
            )
    _reserve_decision(
        app,
        channel_id=channel_id,
        message_ts=message_ts,
        action=action_id,
        user_id=user_id,
        build=commit_sha,
    )

    if expired:
        text = f"Approval expired; no deployment was started for {commit_sha[:12]}."
        try:
            _update_original_message(
                app,
                channel_id=channel_id,
                message_ts=message_ts,
                text=text,
            )
        except BridgeError:
            _finish_decision(
                app,
                channel_id=channel_id,
                message_ts=message_ts,
                outcome="expired_message_update_failed",
            )
            raise
        _finish_decision(
            app,
            channel_id=channel_id,
            message_ts=message_ts,
            outcome="expired",
        )
        return text, "expired"

    if action_id == "reject_production":
        text = f"Rejected by {user_name}."
        try:
            _update_original_message(
                app,
                channel_id=channel_id,
                message_ts=message_ts,
                text=text,
            )
        except BridgeError:
            _finish_decision(
                app,
                channel_id=channel_id,
                message_ts=message_ts,
                outcome="rejected_message_update_failed",
            )
            raise
        _finish_decision(
            app,
            channel_id=channel_id,
            message_ts=message_ts,
            outcome="rejected",
        )
        return text, "rejected"

    try:
        _dispatch_production(
            app,
            operation="deploy",
            image_tag=commit_sha,
            commit_sha=commit_sha,
            slack_user_id=user_id,
            slack_user_name=user_name,
        )
    except BridgeError:
        _finish_decision(
            app,
            channel_id=channel_id,
            message_ts=message_ts,
            outcome="github_dispatch_failed",
        )
        raise

    approved_at = datetime.datetime.now(datetime.timezone.utc).strftime(
        "%Y-%m-%d %H:%M:%S UTC"
    )
    text = f"Approved by {user_name} at {approved_at}"
    try:
        _update_original_message(
            app,
            channel_id=channel_id,
            message_ts=message_ts,
            text=text,
        )
    except BridgeError as error:
        _finish_decision(
            app,
            channel_id=channel_id,
            message_ts=message_ts,
            outcome="dispatched_message_update_failed",
        )
        raise BridgeError(
            "GitHub accepted the deployment, but Slack could not update the message. "
            "Do not click again; check the workflow run.",
            outcome="dispatched_message_update_failed",
        ) from error
    _finish_decision(
        app,
        channel_id=channel_id,
        message_ts=message_ts,
        outcome="approved_and_dispatched",
    )
    return text, "approved_and_dispatched"


def _execute_rollback(
    app: Flask,
    *,
    user_id: str,
    user_name: str,
    value: Mapping[str, Any],
    channel_id: str | None = None,
    message_ts: str | None = None,
) -> tuple[str, str, str]:
    _require_developer(app, user_id)
    current_tag = _read_current_production_tag(app)
    if value:
        _validate_alert_version(value, current_tag)
    previous_tag = _read_previous_production_tag(app)
    if previous_tag == current_tag:
        raise BridgeError(
            "The previous production image matches the current image; rollback is unavailable.",
            outcome="denied:invalid_previous_production_tag",
        )
    if channel_id and message_ts:
        _reserve_decision(
            app,
            channel_id=channel_id,
            message_ts=message_ts,
            action="rollback_production",
            user_id=user_id,
            build=current_tag,
        )
    try:
        _dispatch_production(
            app,
            operation="rollback",
            image_tag="",
            commit_sha=current_tag,
            slack_user_id=user_id,
            slack_user_name=user_name,
        )
    except BridgeError:
        if channel_id and message_ts:
            _finish_decision(
                app,
                channel_id=channel_id,
                message_ts=message_ts,
                outcome="github_dispatch_failed",
            )
        raise

    text = f"Rollback started by {user_name} for production image {current_tag[:12]}."
    if channel_id and message_ts:
        try:
            _update_original_message(
                app,
                channel_id=channel_id,
                message_ts=message_ts,
                text=text,
            )
        except BridgeError as error:
            _finish_decision(
                app,
                channel_id=channel_id,
                message_ts=message_ts,
                outcome="rollback_dispatched_message_update_failed",
            )
            raise BridgeError(
                "GitHub accepted the rollback, but Slack could not update the alert. "
                "Do not click again; check the workflow run.",
                outcome="rollback_dispatched_message_update_failed",
            ) from error
        _finish_decision(
            app,
            channel_id=channel_id,
            message_ts=message_ts,
            outcome="rollback_dispatched",
        )
    return text, "rollback_dispatched", current_tag


def _post_alertmanager_notification(app: Flask, payload: Mapping[str, Any]) -> str:
    status = payload.get("status")
    alerts = payload.get("alerts")
    if (
        not isinstance(status, str)
        or status not in {"firing", "resolved"}
        or not isinstance(alerts, list)
        or not alerts
    ):
        raise BridgeError(
            "Alertmanager payload must contain a firing/resolved status and alerts.",
            outcome="denied:invalid_alertmanager_payload",
            status_code=400,
        )

    valid_alerts = [alert for alert in alerts if isinstance(alert, dict)]
    if len(valid_alerts) != len(alerts):
        raise BridgeError(
            "Alertmanager payload contains an invalid alert.",
            outcome="denied:invalid_alertmanager_payload",
            status_code=400,
        )

    production_firing_alert = any(
        alert.get("status", status) == "firing"
        and (alert.get("labels") or {}).get("environment") == "production"
        for alert in valid_alerts
        if isinstance(alert.get("labels") or {}, dict)
    )
    production_tag = ""
    rollback_available = False
    if production_firing_alert:
        tag_path = Path(app.config["PRODUCTION_TAG_FILE"])
        try:
            production_tag = tag_path.read_text(encoding="utf-8").strip()
        except FileNotFoundError:
            pass
        except OSError as error:
            raise BridgeError(
                "The production tag state could not be read for the alert.",
                outcome="production_tag_read_failed",
                status_code=500,
            ) from error
        if production_tag:
            production_tag = _parse_sha(production_tag, "current production tag")
            try:
                previous_tag = _read_previous_production_tag(app)
            except BridgeError as error:
                if error.outcome != "denied:missing_previous_production_tag":
                    raise
            else:
                rollback_available = previous_tag != production_tag

    heading = f"*ChatOps monitoring alert: {status.upper()}*"
    blocks: list[dict[str, Any]] = [
        {
            "type": "section",
            "text": {"type": "mrkdwn", "text": heading},
        }
    ]
    fallback_lines = [f"ChatOps monitoring alert: {status.upper()}"]
    for alert in valid_alerts[:10]:
        labels = alert.get("labels") or {}
        annotations = alert.get("annotations") or {}
        if not isinstance(labels, dict) or not isinstance(annotations, dict):
            raise BridgeError(
                "Alertmanager alert labels and annotations must be objects.",
                outcome="denied:invalid_alertmanager_payload",
                status_code=400,
            )
        alert_name = str(labels.get("alertname") or "Unnamed alert")[:128]
        environment = str(labels.get("environment") or "unknown")[:64]
        severity = str(labels.get("severity") or "unspecified")[:32]
        summary = str(annotations.get("summary") or "No summary provided.")[:500]
        description = str(annotations.get("description") or "")[:700]
        text = (
            f"*{_escape_slack_text(alert_name)}* · "
            f"{_escape_slack_text(severity)} · "
            f"{_escape_slack_text(environment)}\n"
            f"{_escape_slack_text(summary)}"
        )
        if description:
            text += f"\n{_escape_slack_text(description)}"
        blocks.append(
            {
                "type": "section",
                "text": {"type": "mrkdwn", "text": text},
            }
        )
        fallback_lines.append(
            f"{alert_name} ({severity}, {environment}): {summary}"
        )

    if len(valid_alerts) > 10:
        blocks.append(
            {
                "type": "context",
                "elements": [
                    {
                        "type": "mrkdwn",
                        "text": f"{len(valid_alerts) - 10} additional alerts omitted.",
                    }
                ],
            }
        )

    if production_tag:
        blocks.append(
            {
                "type": "context",
                "elements": [
                    {
                        "type": "mrkdwn",
                        "text": f"Production image at alert time: `{production_tag}`",
                    }
                ],
            }
        )
        if rollback_available:
            rollback_value = json.dumps(
                {"image_tag": production_tag, "commit_sha": production_tag},
                separators=(",", ":"),
            )
            blocks.append(
                {
                    "type": "actions",
                    "block_id": "monitoring_rollback",
                    "elements": [
                        {
                            "type": "button",
                            "action_id": "rollback_production",
                            "style": "danger",
                            "text": {"type": "plain_text", "text": "Rollback production"},
                            "value": rollback_value,
                        }
                    ],
                }
            )
        else:
            blocks.append(
                {
                    "type": "context",
                    "elements": [
                        {
                            "type": "mrkdwn",
                            "text": "Rollback is unavailable because no previous production image is recorded.",
                        }
                    ],
                }
            )
        fallback_lines.append(f"Production version at alert time: {production_tag}")
    elif production_firing_alert:
        blocks.append(
            {
                "type": "context",
                "elements": [
                    {
                        "type": "mrkdwn",
                        "text": "Rollback is unavailable because no current production image is recorded.",
                    }
                ],
            }
        )

    _slack_api(
        app,
        "chat.postMessage",
        {
            "channel": app.config["SLACK_CHANNEL_ID"],
            "text": "\n".join(fallback_lines)[:3000],
            "blocks": blocks,
        },
    )
    return production_tag


def _process_interaction(
    app: Flask,
    payload: Mapping[str, Any],
    *,
    user_id: str,
    user_name: str,
    action_id: str,
    value: Mapping[str, Any],
) -> tuple[str, str, str]:
    _require_team(app, payload)
    _require_user_id(user_id)
    channel = payload.get("channel") or {}
    message = payload.get("message") or {}
    channel_id = channel.get("id") if isinstance(channel, dict) else None
    message_ts = message.get("ts") if isinstance(message, dict) else None
    if not isinstance(channel_id, str) or not channel_id:
        raise BridgeError(
            "Slack did not provide a channel for this action.",
            outcome="denied:missing_channel",
            status_code=400,
        )
    if not isinstance(message_ts, str) or not message_ts:
        raise BridgeError(
            "Slack did not provide a message timestamp for this action.",
            outcome="denied:missing_message",
            status_code=400,
        )

    if action_id in {"approve_production", "reject_production"}:
        text, outcome = _execute_approval(
            app,
            action_id=action_id,
            value=value,
            user_id=user_id,
            user_name=user_name,
            channel_id=channel_id,
            message_ts=message_ts,
        )
        return text, outcome, _build_from_value(value)
    if action_id in {"rollback_production", "rollback"}:
        text, outcome, current_tag = _execute_rollback(
            app,
            user_id=user_id,
            user_name=user_name,
            value=value,
            channel_id=channel_id,
            message_ts=message_ts,
        )
        return text, outcome, current_tag
    raise BridgeError(
        "Unsupported Slack action.",
        outcome="denied:unsupported_action",
    )


def _process_command(
    app: Flask,
    payload: Mapping[str, Any],
    *,
    user_id: str,
    user_name: str,
    command: str,
    text: str,
) -> tuple[str, str, str]:
    _require_team(app, payload)
    _require_user_id(user_id)
    if command not in {"/run-pipeline", "/deploy", "/rollback"}:
        raise BridgeError(
            "Unknown command. Use /run-pipeline, /deploy, or /rollback.",
            outcome="denied:unknown_command",
        )
    _require_developer(app, user_id)
    if text.strip():
        raise BridgeError(
            f"Use {command} without arguments.",
            outcome="denied:unexpected_arguments",
        )

    if command in {"/run-pipeline", "/deploy"}:
        _dispatch_pipeline(app)
        message = (
            "Pipeline started; staging deployment will run after the checks pass."
            if command == "/deploy"
            else "Pipeline started on the default branch."
        )
        return message, "pipeline_dispatched", app.config["DEFAULT_BRANCH"]

    message, outcome, build = _execute_rollback(
        app,
        user_id=user_id,
        user_name=user_name,
        value={},
    )
    return message, outcome, build


def create_app(config: Mapping[str, Any] | None = None) -> Flask:
    app = Flask(__name__)
    app.config.update(_environment_config())
    if config:
        app.config.update(config)

    if not app.config["ALERTMANAGER_WEBHOOK_SECRET"]:
        secret_path = Path(app.config["ALERTMANAGER_WEBHOOK_SECRET_FILE"])
        try:
            app.config["ALERTMANAGER_WEBHOOK_SECRET"] = secret_path.read_text(
                encoding="utf-8"
            ).strip()
        except FileNotFoundError:
            pass
        except OSError as error:
            raise RuntimeError("Could not read the Alertmanager webhook secret file.") from error

    required_settings = (
        "SLACK_SIGNING_SECRET",
        "SLACK_BOT_TOKEN",
        "SLACK_CHANNEL_ID",
        "SLACK_TEAM_ID",
        "ALERTMANAGER_WEBHOOK_SECRET",
        "GITHUB_TOKEN",
        "GITHUB_OWNER",
        "GITHUB_REPO",
        "CHATOPS_DISPATCH_HMAC_SECRET",
    )
    missing = [
        setting
        for setting in required_settings
        if not isinstance(app.config.get(setting), str) or not app.config[setting].strip()
    ]
    if missing:
        raise RuntimeError("Missing required bridge settings: " + ", ".join(missing))

    approver_ids = _parse_slack_ids(app.config.get("APPROVER_IDS", ""), "APPROVER_IDS")
    developer_ids = _parse_slack_ids(app.config.get("DEVELOPER_IDS", ""), "DEVELOPER_IDS")
    if approver_ids & developer_ids:
        raise RuntimeError("Approver and developer Slack ID lists must be separate.")
    app.config["APPROVER_ID_SET"] = approver_ids
    app.config["DEVELOPER_ID_SET"] = developer_ids
    app.config["GITHUB_SLACK_USER_MAP"] = _parse_identity_map(
        app.config.get("GITHUB_SLACK_USER_MAP", "")
    )
    if (
        not isinstance(app.config["SLACK_TEAM_ID"], str)
        or not SLACK_ID_PATTERN.fullmatch(app.config["SLACK_TEAM_ID"])
    ):
        raise RuntimeError("SLACK_TEAM_ID is invalid.")
    if (
        not isinstance(app.config["SLACK_CHANNEL_ID"], str)
        or not re.fullmatch(r"[CG][A-Z0-9]{2,31}", app.config["SLACK_CHANNEL_ID"])
    ):
        raise RuntimeError("SLACK_CHANNEL_ID is invalid.")
    _validate_https_url(app.config["GITHUB_API_URL"], "GITHUB_API_URL")
    _validate_https_url(app.config["SLACK_API_URL"], "SLACK_API_URL")
    _initialize_database(app.config["AUDIT_DB_PATH"])

    @app.before_request
    def verify_slack_request():
        if request.path not in {"/slack/interactions", "/slack/commands"}:
            return None

        body = request.get_data(cache=True)
        try:
            signature, timestamp = _verify_slack_request(app, body)
        except BridgeError as error:
            _audit(
                app,
                user_id="unknown",
                user_name="",
                action="slack_request",
                build="",
                outcome=error.outcome,
            )
            return _slack_reply(error.message, error.status_code)
        try:
            _consume_replay_nonce(app, signature, timestamp)
        except ReplayRequest:
            user_id, user_name, action, build = _audit_context_from_request()
            _audit(
                app,
                user_id=user_id,
                user_name=user_name,
                action=action,
                build=build,
                outcome="denied:replayed_request",
            )
            return _slack_reply("This Slack request was already processed.")
        if request.method != "POST":
            user_id, user_name, action, build = _audit_context_from_request()
            _audit(
                app,
                user_id=user_id,
                user_name=user_name,
                action=action,
                build=build,
                outcome="denied:invalid_method",
            )
            return _slack_reply("Slack bridge endpoints accept POST requests only.", 405)
        return None

    @app.post("/slack/interactions")
    def slack_interactions():
        try:
            payload = _parse_interaction()
        except BridgeError as error:
            _audit(
                app,
                user_id="unknown",
                user_name="",
                action="malformed_interaction",
                build="",
                outcome=error.outcome,
            )
            return _slack_reply(error.message, error.status_code)

        user_id, user_name = _user_details(payload)
        actions = payload.get("actions") or []
        if not isinstance(actions, list) or len(actions) != 1 or not isinstance(actions[0], dict):
            _audit(
                app,
                user_id=user_id,
                user_name=user_name,
                action="malformed_interaction",
                build="",
                outcome="denied:invalid_action_count",
            )
            return _slack_reply("Expected one Slack button action.", 400)
        action = actions[0]
        action_id = str(action.get("action_id", "unknown"))
        try:
            value = _parse_action_value(action)
        except BridgeError as error:
            _audit(
                app,
                user_id=user_id,
                user_name=user_name,
                action=action_id,
                build="",
                outcome=error.outcome,
            )
            return _slack_reply(error.message, error.status_code)
        build = _build_from_value(value)
        _audit(
            app,
            user_id=user_id,
            user_name=user_name,
            action=action_id,
            build=build,
            outcome="received",
        )
        try:
            message, outcome, build = _process_interaction(
                app,
                payload,
                user_id=user_id,
                user_name=user_name,
                action_id=action_id,
                value=value,
            )
        except BridgeError as error:
            _audit(
                app,
                user_id=user_id,
                user_name=user_name,
                action=action_id,
                build=build,
                outcome=error.outcome,
            )
            return _slack_reply(error.message, error.status_code)
        _audit(
            app,
            user_id=user_id,
            user_name=user_name,
            action=action_id,
            build=build,
            outcome=outcome,
        )
        return _slack_reply(message)

    @app.post("/slack/commands")
    def slack_commands():
        user_id = request.form.get("user_id", "")
        user_name = request.form.get("user_name", user_id)
        command = request.form.get("command", "")
        text = request.form.get("text", "")
        _audit(
            app,
            user_id=user_id,
            user_name=user_name,
            action=command or "slash_command",
            build="",
            outcome="received",
        )
        try:
            message, outcome, build = _process_command(
                app,
                {
                    "team_id": request.form.get("team_id", ""),
                },
                user_id=user_id,
                user_name=user_name,
                command=command,
                text=text,
            )
        except BridgeError as error:
            _audit(
                app,
                user_id=user_id,
                user_name=user_name,
                action=command or "slash_command",
                build="",
                outcome=error.outcome,
            )
            return _slack_reply(error.message, error.status_code)
        _audit(
            app,
            user_id=user_id,
            user_name=user_name,
            action=command,
            build=build,
            outcome=outcome,
        )
        return _slack_reply(message)

    @app.post("/alertmanager/webhook")
    def alertmanager_webhook():
        expected = f"Bearer {app.config['ALERTMANAGER_WEBHOOK_SECRET']}"
        supplied = request.headers.get("Authorization", "")
        if not hmac.compare_digest(supplied, expected):
            _audit(
                app,
                user_id="alertmanager",
                user_name="",
                action="alertmanager_notification",
                build="",
                outcome="denied:invalid_alertmanager_token",
            )
            return jsonify(error="Unauthorized."), 401
        if not request.is_json:
            _audit(
                app,
                user_id="alertmanager",
                user_name="",
                action="alertmanager_notification",
                build="",
                outcome="denied:invalid_alertmanager_content_type",
            )
            return jsonify(error="Expected an Alertmanager JSON payload."), 415
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            _audit(
                app,
                user_id="alertmanager",
                user_name="",
                action="alertmanager_notification",
                build="",
                outcome="denied:invalid_alertmanager_payload",
            )
            return jsonify(error="Invalid Alertmanager JSON payload."), 400
        try:
            production_tag = _post_alertmanager_notification(app, payload)
        except BridgeError as error:
            _audit(
                app,
                user_id="alertmanager",
                user_name="",
                action="alertmanager_notification",
                build="",
                outcome=error.outcome,
            )
            status_code = error.status_code
            if status_code == 200:
                status_code = (
                    502 if error.outcome.startswith("slack_") else
                    400 if error.outcome.startswith("denied:") else 500
                )
            return jsonify(error=error.message), status_code
        except (TimeoutError, URLError):
            _audit(
                app,
                user_id="alertmanager",
                user_name="",
                action="alertmanager_notification",
                build="",
                outcome="slack_notification_failed",
            )
            return jsonify(error="Slack notification failed."), 502
        _audit(
            app,
            user_id="alertmanager",
            user_name="",
            action="alertmanager_notification",
            build=production_tag,
            outcome="notification_posted",
        )
        return jsonify(status="ok"), 200

    return app
