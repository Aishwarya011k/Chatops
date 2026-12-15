# ChatOps-Driven Secure Multi-Stage CI/CD Pipeline

This project will connect GitHub Actions releases, Slack approvals, deployments,
and monitoring feedback. A small Flask API is built as a Docker image, scanned,
published to GHCR, and deployed to staging and production containers on one AWS
EC2 VM. Slack approval and rollback actions will be handled by a secured Flask
bridge.

> **Build status:** All 8 phases are complete. The Flask API and tests, GitHub
> Actions workflows, signed Slack bridge, Ansible deployments, monitoring stack,
> Slack setup, AWS VM/HTTPS setup, architecture, demo, and troubleshooting
> guides are implemented.

## Repository structure

```text
.
├── .github/
│   └── workflows/
│       ├── pipeline.yml              # Push/PR/manual checks, scans, build, staging and approval
│       ├── security-notify.yml       # Trusted Slack notice when Trivy blocks a release
│       └── production.yml            # Signed production deploy/rollback dispatch
├── app/
│   ├── __init__.py
│   └── main.py                       # Flask API and Prometheus metrics endpoint
├── tests/
│   ├── conftest.py
│   ├── test_app.py                   # API and metrics tests
│   └── test_bridge.py                # Slack signature, authorization and dispatch tests
├── bridge/
│   ├── app.py                        # Slack commands and interactive action endpoints
│   ├── requirements.txt
│   └── Dockerfile                    # Non-root bridge service image
├── ansible/
│   ├── ansible.cfg
│   ├── inventory.ini                 # Staging and production groups on the VM
│   ├── deploy.yml
│   └── rollback.yml
├── monitoring/
│   ├── docker-compose.yml            # Prometheus, Alertmanager, and Grafana
│   ├── prometheus/
│   │   ├── prometheus.yml
│   │   └── alerts.yml
│   ├── alertmanager/
│   │   ├── alertmanager.yml
│   │   └── secrets/
│   │       └── slack_webhook_url.example
│   └── grafana/
│       ├── provisioning/
│       │   ├── datasources/prometheus.yml
│       │   └── dashboards/dashboards.yml
│       └── dashboards/chatops.json
├── docs/
│   ├── architecture.md               # Mermaid system diagram
│   ├── slack-setup.md                # Slack app, scopes, commands, interactivity
│   ├── vm-setup.md                   # AWS EC2, SSH, ports, and HTTPS setup
│   ├── demo.md                       # Three-minute walkthrough
│   └── troubleshooting.md
├── .dockerignore
├── .gitignore
├── Dockerfile                        # Minimal, non-root application image
├── pytest.ini                        # Pytest and coverage threshold settings
├── requirements.txt                  # Application and test dependencies
└── README.md
```

## What each part will do

- **`.github/workflows/`** — Run secret scanning, tests, image scanning,
  publishing, staging deployment, and separately dispatched production actions.
- **`app/` and `tests/`** — Provide the sample API and its automated tests.
- **`bridge/`** — Verify Slack requests, enforce roles and approval rules, record
  actions, and ask GitHub Actions to deploy or roll back.
- **`ansible/`** — Deploy a chosen GHCR image tag to the staging or production
  container and check application health.
- **`monitoring/`** — Scrape application metrics, evaluate alerts, send Slack
  notifications, and show a Grafana dashboard.
- **`docs/`** — Explain system architecture, setup, demo steps, and recovery
  from common problems.

## Implementation phases

1. Repository structure — complete
2. Flask app, metrics, and tests — complete
3. GitHub Actions workflows — complete
4. Slack bridge — complete
5. Ansible deployments — complete
6. Monitoring stack — complete
7. Slack and AWS VM setup — complete
8. Demo script and troubleshooting — complete

The project is intentionally being built phase by phase; later phases will add
the deployment playbooks, monitoring, and operator setup documentation.

## Pipeline behavior

- Pushes and pull requests run Gitleaks, pytest with the 80% coverage gate, and
  Trivy scans of dependency manifests and the built image. Trivy blocks the
  release on any HIGH or CRITICAL finding.
- A separate trusted workflow posts Trivy findings to Slack for push/manual
  runs. The untrusted pull-request workflow never receives the Slack token.
- Pull requests are tested and scanned but do not publish or deploy.
- A successful push or manual run on the default branch builds once, scans that
  image, then publishes that same image to GHCR and deploys it to staging. After
  the staging health check, Slack receives the approval request with release
  details.
- Production deploys and rollbacks use `production.yml`. It accepts only a
  short-lived HMAC-signed dispatch from the bridge; deploy tags must match the
  approved commit SHA. Rollback asks Ansible to use the saved previous tag.
- The production signature is HMAC-SHA256 over compact, sorted-key JSON fields
  `operation`, `image_tag`, `commit_sha`, `slack_user_id`, `slack_user_name`,
  and `issued_at`; the workflow rejects signatures older than five minutes.
  Slack approval buttons expire after 30 minutes.
- The approval payload includes the commit author's GitHub login and the
  workflow actor/event. The bridge resolves the person who pushed/authored the
  release to a Slack user and fails closed if it cannot establish that identity
  before applying the four-eyes rule.
- The production version shown in the approval comes from
  `/var/lib/chatops/production/last_deployed_tag` on the VM. The Ansible phase
  will create and update this state file; the bridge reads it to guard rollback
  against stale monitoring alerts.

The workflows expect these GitHub Actions secrets: `SLACK_BOT_TOKEN`,
`SLACK_CHANNEL_ID`, `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY`,
`DEPLOY_KNOWN_HOSTS`, and `CHATOPS_DISPATCH_HMAC_SECRET`. Deployment also uses
the GitHub Actions variables `AWS_DEPLOY_ROLE_ARN`, `AWS_REGION`, and
`EC2_DEPLOY_SG_ID` to obtain short-lived AWS credentials through OIDC and
temporarily allow only the current hosted runner's `/32` address on SSH. The
rule is removed after deployment; do not open SSH to `0.0.0.0/0`. Health checks
run over SSH on the VM so the application ports do not need public exposure.
The bridge uses the same HMAC secret as the production workflow. See
[`docs/vm-setup.md`](docs/vm-setup.md#configure-github-actions-cloud-access)
for the AWS role setup.

## GitHub Secrets and Variables

| Secret or variable | Purpose |
| --- | --- |
| `SLACK_BOT_TOKEN` | Slack bot token used to post and update messages |
| `SLACK_CHANNEL_ID` | Release approval channel ID |
| `DEPLOY_HOST` | VM public IP or DNS name |
| `DEPLOY_USER` | Dedicated SSH deployment account |
| `DEPLOY_SSH_KEY` | Private Ed25519 deployment key |
| `DEPLOY_KNOWN_HOSTS` | Exact SSH server host keys |
| `CHATOPS_DISPATCH_HMAC_SECRET` | Shared production workflow dispatch signature |
| `AWS_DEPLOY_ROLE_ARN` | AWS IAM role assumed by GitHub Actions using OIDC |
| `AWS_REGION` | AWS region containing the EC2 security group |
| `EC2_DEPLOY_SG_ID` | Dedicated security group for temporary runner SSH access |

## Run the app and tests

Install the Python dependencies, run the tests, and start the API locally:

```bash
python -m pip install -r requirements.txt
python -m pytest
python -m flask --app app.main:create_app run --host 0.0.0.0 --port 5000
```

Set `APP_VERSION` to the image tag when running a release image. The API exposes
`GET /health`, `GET /items`, and `GET /metrics`. Pytest enforces at least 80%
coverage for the `app` package.

Build and run the non-root container:

```bash
docker build -t chatops-api:local .
docker run --rm -p 5000:5000 -e APP_VERSION=local chatops-api:local
```

## Slack bridge

The bridge handles signed Slack slash commands and button clicks. It checks
workspace and user roles, blocks self-approval, expires approval buttons after
30 minutes, prevents replay, records a JSON Lines audit log, and signs
production workflow-dispatch requests. Its persistent SQLite database also
prevents handling one approval message more than once.

Configure these values as environment variables (or in a protected,
uncommitted environment file on the VM):

| Variable | Purpose |
| --- | --- |
| `SLACK_SIGNING_SECRET` | Verify Slack request signatures. |
| `SLACK_BOT_TOKEN` | Update the original approval/alert message. |
| `SLACK_TEAM_ID` | Accept requests only from this Slack workspace. |
| `APPROVER_IDS` | Comma-separated Slack IDs allowed to approve/reject. |
| `DEVELOPER_IDS` | Comma-separated Slack IDs allowed to run pipelines/deploy staging/rollback. |
| `GITHUB_SLACK_USER_MAP` | JSON mapping GitHub usernames/emails to Slack IDs for the four-eyes check. |
| `GITHUB_TOKEN` | Fine-grained GitHub token with Actions write access to this repository. |
| `GITHUB_OWNER`, `GITHUB_REPO` | Repository receiving workflow dispatches. |
| `CHATOPS_DISPATCH_HMAC_SECRET` | Shared with the production workflow secret. |
| `DEFAULT_BRANCH` | Workflow dispatch branch; defaults to `main`. |
| `PIPELINE_WORKFLOW`, `PRODUCTION_WORKFLOW` | Workflow file names; default to `pipeline.yml` and `production.yml`. |
| `PRODUCTION_TAG_FILE` | File containing the current production SHA; defaults to `/data/production/last_deployed_tag`. |
| `AUDIT_DB_PATH`, `AUDIT_LOG_PATH` | Persistent replay/decision database and audit log paths under `/data`. |

`GITHUB_API_URL` and `SLACK_API_URL` default to GitHub and Slack's HTTPS APIs.
The approver and developer lists must be non-empty and disjoint. Never put
tokens in this README or commit the bridge environment file.

Build the bridge image from the repository root:

```bash
docker build -f bridge/Dockerfile -t chatops-bridge:local .
```

On the VM, store the environment file with restricted permissions and publish
the container only on localhost. A TLS reverse proxy or secure tunnel should
expose the `/slack/interactions` and `/slack/commands` endpoints over HTTPS:

```bash
docker run -d --name chatops-bridge --restart unless-stopped \
  --env-file /etc/chatops/bridge.env \
  -p 127.0.0.1:8080:8080 \
  --mount type=bind,src=/var/lib/chatops/bridge,dst=/data \
  --mount type=bind,src=/var/lib/chatops/production,dst=/data/production,readonly \
  chatops-bridge:local
```

The VM setup phase will create these directories and configure HTTPS routing.
Do not expose port 8080 directly to the internet.

## Ansible deployments

The playbooks deploy two containers with separate host ports on the same VM:

| Environment | Container | Host port |
| --- | --- | --- |
| Staging | `chatops-staging` | 5001 |
| Production | `chatops-production` | 5000 |

The deployment inventory uses `DEPLOY_HOST` and `DEPLOY_USER` supplied by
GitHub Actions. Run a syntax check locally:

```bash
ansible-playbook -i ansible/inventory.ini ansible/deploy.yml --syntax-check \
  --limit staging \
  -e ansible_host=127.0.0.1 -e ansible_user=ubuntu \
  -e image_tag=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  -e image_ref=ghcr.io/example/chatops:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  -e ghcr_repository=example/chatops -e ghcr_username=github \
  -e ghcr_token=use-a-github-secret

ansible-playbook -i ansible/inventory.ini ansible/rollback.yml --syntax-check \
  --limit production \
  -e ansible_host=127.0.0.1 -e ansible_user=ubuntu \
  -e ghcr_repository=example/chatops -e ghcr_username=github \
  -e ghcr_token=use-a-github-secret
```

`deploy.yml` logs in to GHCR, pulls the exact image artifact that Trivy scanned,
removes and replaces the named container, checks `/health`, and verifies that
the returned version equals the requested commit SHA.

Production state is stored under `/var/lib/chatops/production`:

- `last_deployed_tag` contains the currently running production tag.
- `previous_deployed_tag` contains the tag restored or replaced on deploy.

If a production deploy fails or returns unhealthy, the playbook tries to restart
the previous tag and then fails the workflow. `rollback.yml` reads
`previous_deployed_tag`, pulls that image, replaces production, checks `/health`,
and swaps the current and previous tag files after success.

## Monitoring stack

Prometheus scrapes staging on port 5001 and production on port 5000. The
Docker Compose stack exposes local-only ports for Prometheus (`9090`),
Alertmanager (`9093`), and Grafana (`3000`). Grafana is provisioned with
Prometheus and the ChatOps request, error, latency, and availability dashboard.

Create the Slack webhook secret before starting the stack:

```bash
install -d -m 700 monitoring/alertmanager/secrets
cp monitoring/alertmanager/secrets/slack_webhook_url.example \
  monitoring/alertmanager/secrets/slack_webhook_url
chmod 600 monitoring/alertmanager/secrets/slack_webhook_url
```

Replace the placeholder in `slack_webhook_url` with the Slack incoming webhook
URL. This file is ignored by Git. Replace `chatops.example.com` in
`alerts.yml` and `alertmanager.yml` with the HTTPS hostname used by the bridge
and Slack.

Start and inspect the monitoring stack:

```bash
cd monitoring
GRAFANA_ADMIN_PASSWORD='use-a-long-random-password' docker compose up -d
docker compose ps
docker compose logs --tail=50 alertmanager
```

The alert rules cover:

- `ChatOpsAppDown`: `up == 0` for 1 minute.
- `ChatOpsErrorRateHigh`: HTTP 4xx/5xx error rate above 5% for 2 minutes.
- `ChatOpsLatencyHigh`: p95 request latency above 1 second for 2 minutes.

Alertmanager sends firing and resolved notices to Slack. The Slack notice
contains a Rollback production action that links to the HTTPS bridge hostname.
For an actual executable Slack rollback button, Alertmanager should forward to
the Slack bridge or an HTTPS Slack app action endpoint; the bridge already
enforces developer authorization and dispatches the signed rollback workflow.

## Slack and VM setup

Detailed setup instructions are provided in:

- [Slack app setup](/home/osl/Documents/devops/docs/slack-setup.md)
- [AWS EC2 and HTTPS setup](/home/osl/Documents/devops/docs/vm-setup.md)

Use [.env.example](/home/osl/Documents/devops/.env.example) only as an offline
template. Copy it to `/etc/chatops/bridge.env` on the VM and replace every
placeholder. Never commit a real environment file or SSH private key.

## Architecture, demo, and troubleshooting

- [Architecture diagram](/home/osl/Documents/devops/docs/architecture.md)
- [Three-minute demo script](/home/osl/Documents/devops/docs/demo.md)
- [Troubleshooting guide](/home/osl/Documents/devops/docs/troubleshooting.md)
