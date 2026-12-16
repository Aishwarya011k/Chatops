# ChatOps Approval Pipeline

ChatOps turns a GitHub pull request into a Slack approval card. GitHub Actions
runs Gitleaks, Python and bot tests, npm audit, and Trivy. After every required
check passes, a trusted workflow posts PR details and Approve/Reject buttons to
Slack. A Socket Mode bot validates the decision and uses the GitHub API to
squash-merge or comment on and close the PR.

There is no deployment step. "Production" means the change has merged into
`main`. The Flask sample app, its tests, and the root Dockerfile remain in the
repository unchanged and are not deployed by this approval flow.

## Flow

1. A developer opens a PR targeting `main`.
2. GitHub Actions runs Gitleaks, pytest with coverage, Jest bot tests,
   `npm audit`, and Trivy image/dependency scans.
3. After the four required checks succeed, the trusted notifier posts a Slack
   card containing PR details, check results, and Approve/Reject buttons.
4. The bot checks approver membership, author identity, card age, PR state/head
   SHA, required checks, and an atomic SQLite decision lock.
5. Approve squash-merges the PR. Reject comments and closes it. `/audit` shows
   the latest ten events privately to approvers.

The first rollout needs a bootstrap merge: GitHub only runs a `workflow_run`
notifier from the default branch. Review and merge this initial bot PR under the
existing branch rules; subsequent PRs use the Slack approval card.

## Setup

See [Slack setup](docs/slack-setup.md) for bot tokens, fine-grained GitHub
permissions, Slack scopes, branch rules, local execution, and Docker Compose.
The SQLite audit/decision database is persisted in the compose volume.

```bash
npm ci
npm test
python3 -m pip install -r requirements.txt
python3 -m pytest
npm audit --audit-level=low
```

Run the bot locally with `set -a; source .env; set +a; node bot/app.js`, or use
`docker compose up --build -d`. Never commit `.env` or real tokens.

## Repository map

- `.github/workflows/ci.yml` runs CI gates without publishing or deploying.
- `.github/workflows/notify-slack.yml` posts cards after successful PR CI.
- `bot/` contains the Bolt Socket Mode app, GitHub client, SQLite store, and
  unit tests.
- `app/`, `tests/test_app.py`, `tests/conftest.py`, and the root `Dockerfile`
  are the retained sample Flask app and its tests/container.
- `docs/` contains architecture, Slack setup, troubleshooting, and demo notes.

See [Architecture](docs/architecture.md), [Troubleshooting](docs/troubleshooting.md),
and the [four-minute demo](docs/demo.md).