# Slack app setup

Create one Slack app for the ChatOps workspace.

## 1. Create the app

1. Open <https://api.slack.com/apps> and choose **Create New App**.
2. Choose **From scratch**.
3. Name it `ChatOps`.
4. Select the team/workspace that will receive pipeline and alert messages.
5. Record the workspace/team ID from the Slack app settings or workspace URL.
   It is used as `SLACK_TEAM_ID`.

## 2. Add bot scopes

Under **OAuth & Permissions**, add these Bot Token Scopes:

| Scope | Use |
| --- | --- |
| `commands` | Slash commands |
| `chat:write` | Post and update approval/alert messages |

Install or reinstall the app to the workspace. Copy the **Bot User OAuth
Token** beginning with `xoxb-` to `SLACK_BOT_TOKEN`. The token must remain in
GitHub Secrets or the VM environment file, never in Git.

## 3. Add the signing secret

Under **Basic Information > App Credentials**, copy the **Signing Secret**.
Set it as `SLACK_SIGNING_SECRET` on the bridge.

The bridge verifies:

- `X-Slack-Request-Timestamp`
- `X-Slack-Signature`
- A five-minute clock window
- A replay nonce stored in SQLite

## 4. Enable Interactivity

Under **Interactivity & Shortcuts**:

1. Enable interactivity.
2. Set Request URL to:
   `https://chatops.example.com/slack/interactions`
3. Slack should show a successful URL verification event.

Block Kit buttons use `approve_production`, `reject_production`, and
`rollback_production` action IDs.

## 5. Add slash commands

Under **Slash Commands**, create:

| Command | Request URL | Purpose |
| --- | --- | --- |
| `/run-pipeline` | `https://chatops.example.com/slack/commands` | Start the pipeline |
| `/deploy` | `https://chatops.example.com/slack/commands` | Run the pipeline and staging deploy |
| `/rollback` | `https://chatops.example.com/slack/commands` | Roll back production |

Use the same HTTPS request URL for all three commands. Slack sends the command
name in the signed form payload.

## 6. Configure channel access

Invite the bot to the release channel:

```text
/invite @ChatOps
```

Copy the channel ID and set it as `SLACK_CHANNEL_ID` both in GitHub Actions and
the bridge environment file. The pipeline and bridge use `chat.postMessage` to
post release approvals and monitoring alerts. Alertmanager does not need a
Slack incoming webhook: it sends a bearer-authenticated webhook to the bridge,
which posts a Block Kit message with an authorized rollback action.

## 7. Configure GitHub and Slack identities

Add Slack IDs and a GitHub-to-Slack identity JSON object to the bridge:

```text
APPROVER_IDS=U01APPROVER,U02APPROVER
DEVELOPER_IDS=U01DEVELOPER,U02DEVELOPER
GITHUB_SLACK_USER_MAP={"octocat":"U01DEVELOPER","author@example.com":"U01DEVELOPER"}
```

Approver and developer lists must not overlap.

- Approvers may approve or reject production.
- Developers may run pipelines, deploy staging, and roll back.
- The pusher/commit author cannot approve their own deployment.
- Invalid or unmapped identities are denied.

## 8. GitHub Secrets and Variables

Configure repository secrets:

| GitHub Secret | Purpose |
| --- | --- |
| `SLACK_BOT_TOKEN` | Post and update Slack messages |
| `SLACK_CHANNEL_ID` | Release approval channel |
| `DEPLOY_HOST` | VM public IP or DNS name |
| `DEPLOY_USER` | SSH account permitted to run Docker and sudo |
| `DEPLOY_SSH_KEY` | Private Ed25519 deployment key |
| `DEPLOY_KNOWN_HOSTS` | Exact SSH host key |
| `CHATOPS_DISPATCH_HMAC_SECRET` | Production workflow dispatch signature |

No Slack, GitHub, SSH, or webhook secret belongs in source control.
