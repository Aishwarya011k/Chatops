# Three-minute demo

Practice once with a throwaway commit before presenting.

## 0:00-0:30 - Explain the problem

Show Slack and say:

> Production approval used to require switching tools and finding a ticket.
> This project keeps pipeline runs, approvals, monitoring alerts, and rollback
> in Slack while GitHub Actions enforces the security and deployment checks.

## 0:30-1:00 - Trigger the pipeline

In Slack, run:

```text
/run-pipeline
```

Or push a commit to the default branch. Open GitHub Actions and point out the
Gitleaks, tests, Trivy, GHCR publish, and staging jobs.

## 1:00-1:30 - Show staging and the approval

Open:

```text
https://chatops.example.com/health
```

Then show the Slack approval message. Point out:

- Commit message and author
- PR link
- Passed test count and coverage
- Gitleaks pass
- Trivy critical/high counts
- Staging smoke-test status
- New and replaced production versions

## 1:30-2:00 - Demonstrate the approval

Use an approver account that is not the pusher. Click **Approve**.

Explain that the bridge:

- verifies the Slack signature and workspace
- checks the allow-list
- applies the four-eyes rule
- expires old buttons after 30 minutes
- records an audit entry
- sends a five-minute HMAC-signed production dispatch

Show Slack replace the buttons with:

```text
Approved by <name> at <time> UTC
```

## 2:00-2:30 - Show production and monitoring

Check production:

```bash
curl --fail https://chatops.example.com/health
```

Open Grafana and show request rate, error rate, p95 latency, and availability.

## 2:30-3:00 - Demonstrate rollback

In Slack, run:

```text
/rollback
```

The developer is authorized by the allow-list. GitHub Actions verifies the
signed rollback request and Ansible redeploys the saved previous SHA.

Show `/health` return the previous version, then show the audit log:

```bash
sudo tail -n 20 /var/lib/chatops/bridge/audit.log
```

Finish by stating that a failed production deploy also attempts automatic
restoration of the previous container by Ansible.
