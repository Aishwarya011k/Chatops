# Architecture

```mermaid
flowchart LR
    Dev[Developer] -->|push branch and open PR| GH[GitHub repository]
    GH -->|pull_request checks| GHA[Existing GitHub Actions CI]
    GHA -->|Gitleaks, tests, Trivy| Gate[Required checks]
    GH -->|preview deployment status| Notify[notify-slack workflow]
    VercelPreview[Vercel preview] -->|HTTPS preview URL| Notify
    Gate --> Notify
    Notify -->|Approve / Reject with repo, PR, head SHA| Slack[Slack]

    Slack -->|signed raw request| API[Vercel /api/slack-interactions]
    API -->|waitUntil background work| Work[Validate and decide]
    API -->|signature, allow-list, four-eyes, expiry| Work
    Work -->|decision lock and JSONL audit| Redis[Upstash Redis + Vercel logs]
    Work -->|read PR and check runs| GH
    Work -->|squash merge or comment and close| GH
    GH -->|merge to main| Main[main]
    Main -->|production deployment| VercelProd[Vercel production]
    VercelProd -->|deployment_status success| Notify
    Notify -->|live URL and version| Slack
    Uptime[GitHub Actions uptime monitor, every 5 minutes] -->|HTTPS health probe| VercelProd
    Uptime -->|state, rollback context, audit| Redis
    Uptime -->|DOWN / RECOVERED, rollback button| Slack
    Slack -->|signed rollback click| API
    API -->|approver check, active-alert check, audit| Redis
    API -->|rollback previous production deployment| VercelAPI[Vercel REST API]
    Slack -->|/audit command| AuditAPI[Vercel /api/slack-audit]
    AuditAPI -->|approver-only recent events| Redis

    subgraph Legacy retained, not used for Slack PR approval
        OldCI[Existing EC2 staging pipeline] --> VM[AWS EC2]
        Flask[Flask bridge] --> VM
        Ansible[Ansible deployment and rollback] --> VM
        Monitoring[Prometheus / Alertmanager / Grafana] --> VM
    end
```

## Security boundaries

- Slack signatures use the exact raw request body and a five-minute timestamp
  window; invalid requests receive HTTP 401.
- The Vercel function acknowledges Slack immediately and uses `waitUntil` from
  `@vercel/functions` for work that must continue after the response.
- Only `APPROVER_IDS` can decide. A Slack-to-GitHub mapping prevents PR authors
  from deciding their own changes.
- The Slack message timestamp expires after 30 minutes; the PR head SHA and
  configured required checks are revalidated before action.
- Upstash Redis provides atomic one-decision-per-message locking and a durable
  audit list. Vercel Function Logs also receive one JSON audit line per click.
- A GitHub Actions schedule probes the configured Vercel health URL every five
  minutes, alerts after two consecutive failures, and posts a recovery notice.
- Rollback button values identify an alert, not an arbitrary deployment. The
  Vercel function checks approver access, active outage state, and the saved
  production rollback candidate before calling Vercel's rollback API.
- `/audit` is a signed Slack slash command restricted to approvers; it returns
  the latest ten audit events ephemerally.
- A least-privilege GitHub token can read checks and merge/close PRs; branch
  protection remains enforced by GitHub.
- The Flask bridge and EC2/Ansible stack are retained but are not used by this
  Vercel PR approval or rollback route. Their Prometheus stack continues to
  describe the retained EC2 app, not Vercel production uptime.
