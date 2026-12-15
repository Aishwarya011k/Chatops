# Architecture

```mermaid
flowchart LR
    Dev[Developer] -->|push or PR| GH[GitHub repository]
    SlackUser[Developer / approver] -->|slash commands / buttons| Slack[Slack]

    GH -->|push / PR / workflow_dispatch| GHA[GitHub Actions]
    GHA -->|Gitleaks| Secret[Secret scan]
    GHA -->|pytest + coverage| Test[Tests]
    GHA -->|Docker build| Build[SHA-tagged image]
    Build -->|Trivy fs + image| Trivy[Security gate]
    Trivy -->|HIGH / CRITICAL none| GHCR[GitHub Container Registry]

    GHA -->|Ansible SSH| VM[AWS EC2 VM]
    GHCR -->|pull exact SHA| VM
    VM -->|staging| Staging[chatops-staging :5001]
    Staging -->|health + version| GHA
    GHA -->|approval Block Kit| Slack

    Slack -->|HTTPS signed interaction| Caddy[Caddy HTTPS]
    Caddy --> Bridge[Flask bridge :8080]
    Bridge -->|verify role / expiry / four-eyes| Bridge
    Bridge -->|signed workflow_dispatch| GHA
    GHA -->|Ansible SSH| VM
    VM -->|production| Prod[chatops-production :5000]

    Prom[Prometheus] -->|scrape /metrics| Staging
    Prom -->|scrape /metrics| Prod
    Prom -->|fire alerts| AM[Alertmanager]
    AM -->|authenticated internal webhook| Bridge
    Bridge -->|Block Kit alert and rollback button| Slack
    Slack -->|signed rollback interaction| Caddy
    Caddy --> Bridge
    Bridge -->|signed workflow_dispatch| GHA
    GHA -->|Ansible rollback| VM

    Grafana[Grafana] -->|Prometheus queries| Prom
```

## Security boundaries

- GitHub Actions performs Gitleaks, tests, and Trivy.
- Pull-request workflows do not receive publishing or Slack secrets.
- The bridge verifies Slack signatures and timestamps on every endpoint.
- Replay requests are rejected using SQLite.
- Approvers and developers are separate allow-lists.
- The approval payload expires after 30 minutes.
- The bridge fails closed when the pusher identity cannot be mapped.
- Production workflow dispatches require a short-lived HMAC signature.
- GHCR credentials and SSH keys exist only in protected CI/VM configuration.
- The bridge and monitoring ports are loopback-only on the VM.
- Caddy provides HTTPS for external Slack requests.
