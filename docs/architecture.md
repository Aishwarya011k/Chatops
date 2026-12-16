# Architecture

```mermaid
flowchart LR
    Dev[Developer] --> PR[Pull request to main]
    PR --> CI[GitHub Actions CI]
    CI --> Gates[Gitleaks / pytest + coverage / Jest / npm audit / Trivy]
    Gates -->|all required checks pass| Notify[Trusted workflow_run notifier]
    Notify -->|PR card with SHA and buttons| Slack[Slack channel]
    Slack -->|Socket Mode event| Bot[Slack Bolt bot]
    Bot --> Validate[Authorize / identify author / TTL / PR SHA / checks]
    Validate --> Lock[(SQLite atomic decision lock)]
    Validate -->|read PR and checks| GH[GitHub API]
    Lock -->|Approve: squash merge| GH
    Lock -->|Reject: comment and close| GH
    GH --> Main[main]
    Bot -->|audit every action| Audit[(SQLite audit events)]
    Slack -->|/audit command| Bot
    Bot -->|private latest ten events| Slack

    Sample[Retained Flask sample app] -. separate, no deployment .-> Repo[Repository]
```

## Trust boundaries

- The notifier runs from `workflow_run` after CI completes. It does not check
  out or execute PR code; Slack secrets are not exposed to pull-request jobs.
- The bot connects over Slack Socket Mode using `SLACK_APP_TOKEN` and
  `SLACK_BOT_TOKEN`. There is no public HTTP endpoint or request-signature
  validation.
- Every decision rechecks approver membership, the Slack-to-GitHub identity
  mapping, TTL, PR open state, base branch, head SHA, and required checks.
- A SQLite transaction claims one decision per Slack card. Audit events and
  decision locks use the same persistent database volume.
- The bot's fine-grained GitHub token is limited to this repository. GitHub
  branch rules remain the final merge gate; Slack approval is not a GitHub code
  review.
- A successful approval means only "merged into `main`." No deployment,
  preview, uptime monitor, or rollback is part of this system.