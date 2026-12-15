# Slack PR approval setup

The active approval flow uses a Vercel function. It does not use the Flask
bridge or EC2 deployment workflow.

## 1. Configure Vercel

In Vercel, open **Dashboard → your project → Settings → Environment Variables**.
Add the private variables below to **Production only**, then redeploy. Do not
expose the GitHub token, Slack secrets, or Redis token to PR Preview builds.

Confirm the Vercel project's configured **Root Directory** contains
`api/slack-interactions.js`. In this checkout that is the repository root. If
your existing app uses a subdirectory as its root, put the function in that
directory's `api/` folder rather than changing the root and breaking the app.
Under **Settings → Environments**, set the Production Branch to `main`.

| Variable | Value |
| --- | --- |
| `SLACK_BOT_TOKEN` | Slack Bot User OAuth token (`xoxb-...`) |
| `SLACK_SIGNING_SECRET` | Slack app signing secret |
| `APPROVER_IDS` | Comma-separated Slack IDs allowed to decide |
| `SLACK_GITHUB_USER_MAP` | JSON mapping Slack IDs to GitHub logins, e.g. `{"U012ABC":"github-approver"}` |
| `GITHUB_TOKEN` | Fine-grained token described below |
| `GITHUB_REPOSITORY` | Exact `owner/repository` name |
| `DEFAULT_BRANCH` | `main` |
| `REQUIRED_CHECKS` | Comma-separated required GitHub check-run names |
| `UPSTASH_REDIS_REST_URL` | Upstash Redis REST URL |
| `UPSTASH_REDIS_REST_TOKEN` | Upstash Redis REST token |
| `VERCEL_TOKEN` | Token permitted to inspect production deployments and request a project rollback |
| `VERCEL_PROJECT_ID` | Vercel project ID |
| `VERCEL_TEAM_ID` | Vercel team ID; omit for a personal account |
| `UPTIME_CHECK_URL` | HTTPS production `/health` URL; used for the deployment confirmation |

Use **Vercel Dashboard → Storage → Create Database → Upstash Redis** (or the
equivalent Upstash Marketplace integration), select this project, and add its
REST URL/token to the Production environment. Redis stores decision locks,
uptime state, rollback alert context, and an audit list named
`chatops:approval:audit`; clicks are also JSON lines in Vercel Function Logs.

Set `REQUIRED_CHECKS` to this comma-separated value in both Vercel and the
GitHub repository variable:

```text
Gitleaks secret scan,Unit tests and coverage,Build and scan image and dependencies,Vercel bridge tests
```

## 2. Create the GitHub token

1. In GitHub, open **Profile picture → Settings → Developer settings →
   Personal access tokens → Fine-grained tokens → Generate new token**.
2. Set the resource owner to the repository owner and **Only select
   repositories** to the ChatOps repository.
3. Grant only:
   - **Pull requests: Read and write** — read PR state and merge/close it.
   - **Issues: Read and write** — add the rejection comment and remove it if
     closing the PR fails.
   - **Checks: Read-only** and **Commit statuses: Read-only** — validate CI.
   - **Metadata: Read-only** — required by GitHub.
4. Generate the token and add it as Vercel `GITHUB_TOKEN`. Do not put it in
   source control or Slack.

The token's GitHub account must have **Write** access to the repository.

## 3. Update Slack Interactivity

1. Open <https://api.slack.com/apps> and select the existing ChatOps app.
2. Open **Interactivity & Shortcuts** and enable interactivity.
3. Set **Request URL** to
   `https://<your-vercel-domain>/api/slack-interactions`.
4. Save and confirm Slack reports that the URL is verified.

Replace the old `https://.../slack/interactions` URL. The old Flask routes and
EC2/Ansible files remain available for legacy operations, but Slack must not
send approval or rollback clicks to them. Remove old EC2 approval/monitoring
messages from the channel; their buttons are not supported by this Vercel route.

The app needs the `chat:write` bot scope for alerts and message updates, and
the `commands` scope for the audit command below. Reinstall the app after
changing scopes. Invite it to the release channel with `/invite @ChatOps`.

Create the audit slash command:

1. In the Slack app, open **Slash Commands → Create New Command**.
2. Set **Command** to `/audit`.
3. Set **Request URL** to `https://<your-vercel-domain>/api/slack-audit`.
4. Add a short description such as “Show recent ChatOps audit events”, save,
   and reinstall the app if Slack asks.

Only IDs in `APPROVER_IDS` can view the latest ten events. The response is
ephemeral, so the log is visible to the presenter but not posted to the channel.

## 4. Configure GitHub Actions

In **Repository → Settings → Secrets and variables → Actions**:

- Keep `SLACK_BOT_TOKEN` and `SLACK_CHANNEL_ID` as repository secrets for
  `notify-slack.yml`.
- Add repository variable `REQUIRED_CHECKS` with the same check names used in
  Vercel.
- No PAT is needed by the notification workflow; it uses the read-only
  `GITHUB_TOKEN` supplied by Actions.

For uptime monitoring, also configure:

- **Repository secrets:** `VERCEL_TOKEN`, `UPSTASH_REDIS_REST_URL`, and
  `UPSTASH_REDIS_REST_TOKEN`.
- **Repository variables:** `UPTIME_CHECK_URL` (the HTTPS production health
  endpoint, e.g. `https://<domain>/health`), `VERCEL_PROJECT_ID`, and
  optionally `VERCEL_TEAM_ID`.
- Add the same `VERCEL_TOKEN`, `VERCEL_PROJECT_ID`, and optional
  `VERCEL_TEAM_ID` to Vercel **Production** environment variables for the
  interactive rollback endpoint.

The `vercel-uptime.yml` workflow probes every five minutes. It declares DOWN
after two consecutive failures and RECOVERED after the next successful check.
GitHub scheduled workflows are best-effort and may be delayed. The monitor
stores state in the existing Upstash database and posts both transitions to
`SLACK_CHANNEL_ID`. The DOWN alert includes a rollback button only when a
previous production deployment is available. The button contains an alert ID,
not a client-selected deployment ID; the Vercel function checks the active
alert and revalidates the deployment before calling Vercel's rollback API.

Create the Vercel token through **Vercel Dashboard → Account/Team Settings →
Tokens → Create Token**. Give it a descriptive name, set an expiry, and scope
it to the team that owns this project. The token owner must be able to list
production deployments and request a project rollback. Use a dedicated account
with only the required team access where possible. Add the token as GitHub
Actions secret `VERCEL_TOKEN` and Vercel Production variable `VERCEL_TOKEN`;
never add it to `.env.example` or a Preview environment.

## 5. Keep `main` protected

In **Repository → Settings → Branches** (or **Rules → Rulesets**), add a rule
for `main`:

- Require pull requests and the CI check names above.
- Keep any required human code review; Slack approval is an additional release
  gate, not a code review.
- Disable force pushes and direct pushes.
- Enable squash merging in **Settings → General → Pull Requests**.
- Ensure the token owner's account has Write access and is not excluded by a
  push restriction. Do not grant a bypass just to make the Slack merge work.

The GitHub API reported that classic branch protection is unavailable for this
private repository on its current plan. If the UI does not offer a ruleset,
upgrade the plan or make the repository public before relying on server-side
branch protection.
