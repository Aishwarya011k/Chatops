# Slack Socket Mode Setup

The PR approval bot runs locally or in Docker and connects to Slack with Socket
Mode. It needs no public URL, serverless function, or tunnel.

## Bot environment

Copy the keys from `.env.example` into the ignored root `.env` file and set
real values. Do not overwrite an existing `.env` without preserving its
secrets. The bot requires:

| Variable | Purpose |
| --- | --- |
| `SLACK_BOT_TOKEN` | Bot User OAuth token (`xoxb-...`) |
| `SLACK_APP_TOKEN` | Socket Mode app token (`xapp-...`) with `connections:write` |
| `APPROVER_IDS` | Comma-separated Slack IDs allowed to decide |
| `SLACK_GITHUB_USER_MAP` | JSON mapping Slack IDs to GitHub logins |
| `GITHUB_TOKEN` | Fine-grained token for this repository only |
| `GITHUB_REPOSITORY` | Repository as `owner/name` |
| `DEFAULT_BRANCH` | Target branch; defaults to `main` |
| `REQUIRED_CHECKS` | Comma-separated exact GitHub check names |
| `APPROVAL_TTL_MINUTES` | Card age limit; defaults to `30` |

The GitHub token needs **Pull requests: Read and write**, **Issues: Read and
write**, **Checks: Read-only**, **Commit statuses: Read-only**, and **Metadata:
Read-only**. Limit it to this repository. Its owner must have write access and
be allowed to merge under the repository's rules.

The SQLite database defaults to `data/chatops.sqlite`. The compose service
mounts a persistent named volume at `/data` and sets `AUDIT_DB_PATH` there.

## GitHub Actions

Under **Repository → Settings → Secrets and variables → Actions**, configure:

| Kind | Name | Value |
| --- | --- | --- |
| Secret | `SLACK_BOT_TOKEN` | The Slack bot token (`xoxb-...`) |
| Secret | `SLACK_CHANNEL_ID` | Channel where approval cards are posted |
| Variable | `REQUIRED_CHECKS` | `Gitleaks secret scan,Unit tests and coverage,npm audit,Build and scan image and dependencies` |

Each check name must match its GitHub Actions job name exactly. Branch rules
should require all four checks before merge.

After the bot is working, remove the old Vercel/Upstash configuration:

- GitHub secrets: `VERCEL_TOKEN`, `UPSTASH_REDIS_REST_URL`, and
  `UPSTASH_REDIS_REST_TOKEN`.
- GitHub variables: `VERCEL_PROJECT_ID`, `VERCEL_TEAM_ID`, and
  `UPTIME_CHECK_URL`.
- Vercel environment variables: those same Vercel/Upstash names, plus the old
  `SLACK_SIGNING_SECRET` and any bot/GitHub credentials stored there.

Keep `SLACK_BOT_TOKEN` and `SLACK_CHANNEL_ID` in GitHub Actions. The bot's
`GITHUB_TOKEN`, approver list, and identity map belong only in its local `.env`
or the bot host's protected environment.

## Slack app

1. In **Basic Information → App-Level Tokens**, create a token with
   `connections:write`; store it as `SLACK_APP_TOKEN`.
2. Turn **Socket Mode** on.
3. Keep **Interactivity & Shortcuts** enabled. Do not set a Request URL.
4. Add bot scopes `chat:write`, `commands`, and `users:read` in
   **OAuth & Permissions**, then reinstall the app.
5. Create the `/audit` slash command. Socket Mode routes it to the running bot;
   no Request URL is needed.
6. Invite the bot to the approval channel with `/invite @ChatOps`.

Socket Mode delivers authenticated events over the app-token WebSocket, so
there is no public HTTP endpoint or HTTP request signature to verify.

## Branch protection

Protect `main` with required pull requests and the four CI checks above. Enable
squash merging and disable force pushes. Ensure the fine-grained token's owner
has write access and is not excluded by an actor restriction. Slack approval is
not a GitHub code review, so any required human GitHub review must still be
completed separately. If a private-repository plan does not offer branch
protection or rulesets, upgrade the plan or make the repository public before
relying on server-side merge gates; otherwise GitHub cannot enforce the CI
requirements for manual merges.

## Run the bot

Without Docker, from the repository root:

```bash
npm ci
set -a
source .env
set +a
node bot/app.js
```

With Docker Compose:

```bash
docker compose up --build -d
docker compose logs -f slack-bot
```

The bot refuses to start if a required Slack or GitHub token is missing or has
the wrong Slack token type. Keep `.env` private and never commit real tokens.

## Demo PR

Open a small PR from the developer account after the bot and Actions secrets
are configured. Wait for all four required checks to pass; the notifier then
posts the approval card in the configured Slack channel. Leave the PR open for
the approval demo.