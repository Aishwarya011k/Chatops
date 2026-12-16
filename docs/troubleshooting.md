# Troubleshooting

## No Slack card appears

- Confirm the PR CI workflow completed successfully and all four required job
  names match `REQUIRED_CHECKS` exactly.
- Open **Actions -> Notify Slack for PR approval** and inspect the
  **Post PR approval card** step. The workflow must exist on the default branch.
- Check GitHub Actions secrets `SLACK_BOT_TOKEN` and `SLACK_CHANNEL_ID`, and
  repository variable `REQUIRED_CHECKS`.
- Check that the bot is invited to the channel and that the channel ID is
  correct. Do not paste token values into issue comments or logs.
- The first rollout is bootstrapped by a normal GitHub merge; the new notifier
  cannot notify for the PR that first introduces it.

Paste the failed notifier run URL and the redacted **Post PR approval card**
step output.

## Buttons do nothing

- Confirm the bot process is running and Socket Mode is enabled in the Slack
  app. The app token needs `connections:write`.
- Inspect `docker compose logs --tail=100 slack-bot` or the terminal running
  `node bot/app.js`.
- Confirm both `SLACK_APP_TOKEN` and `SLACK_BOT_TOKEN` are present in the bot
  process environment. Never paste their values.

Paste the bot startup/error log around the click, with IDs redacted if needed.

## Slack reports `not_in_channel`

Invite the bot with `/invite @ChatOps` in the exact channel configured by
`SLACK_CHANNEL_ID`. Confirm it has `chat:write` and reinstall the Slack app after
scope changes.

## Merge returns 403 or 405

- Confirm the fine-grained token is restricted to this repository and has Pull
  requests read/write, Issues read/write, Checks read, Commit statuses read,
  and Metadata read.
- Confirm its owner has write access and is permitted by `main` branch rules.
- A 405 commonly means a required review/check is missing or the branch has a
  merge conflict. Complete required GitHub reviews and resolve conflicts; do
  not bypass branch rules to force a merge.

Paste the redacted bot error and relevant GitHub API status/message.

## Required checks do not match

Set `REQUIRED_CHECKS` to the exact job names shown under the PR's Checks tab:

```text
Gitleaks secret scan,Unit tests and coverage,npm audit,Build and scan image and dependencies
```

Paste the PR Checks job names and the bot's redacted mismatch message.

## Identity mapping is missing or wrong

`SLACK_GITHUB_USER_MAP` must be JSON mapping Slack user IDs to GitHub logins,
for example `{"U012ABC":"github-user"}`. `APPROVER_IDS` must contain the
same Slack ID. The mapping is checked against the PR author; an unmapped or
self-approving user is denied.

Paste the relevant redacted environment variable names and the private denial
text, never the token values.

## Bot disconnects or will not start

- Confirm `SLACK_BOT_TOKEN` begins with `xoxb-`, `SLACK_APP_TOKEN` begins with
  `xapp-`, and all three tokens (`SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`,
  `GITHUB_TOKEN`) are set.
- Check the app-level token has `connections:write` and Socket Mode remains on.
- Restart with `docker compose up -d --force-recreate slack-bot`; inspect
  `docker compose logs --tail=100 slack-bot`.
- Confirm the SQLite volume is mounted at `/data` and writable by the
  container's non-root user.

Paste the startup/disconnect log with secrets removed.

## `/audit` fails

Confirm `commands` and `chat:write` scopes are installed, `/audit` exists in
the Slack app, the bot is running, and the database volume is writable. The
response is private and only IDs in `APPROVER_IDS` are authorized.