# Three-minute Vercel ChatOps demo

Before the demo, open the GitHub PR, GitHub Actions, Vercel production URL, and
the Slack release channel. Use two Slack accounts: a developer and an
authorized approver. For the uptime test, use a non-critical demo deployment
and make sure it has at least two production deployments so rollback is
available.

## 0:00-0:30 - Explain the problem

Say:

> CI results, release approvals, production health, and recovery are easy to
> miss when they live in separate tools. This project puts the approval and
> uptime actions in Slack, while GitHub checks and Vercel enforce the work.

## 0:30-1:00 - Show the PR approval

Show the PR checks and the Vercel preview. In Slack, point out the PR link,
author, commit SHA, preview link, and Approve/Reject buttons. Explain that only
an authorized person other than the PR author can decide.

Click **Approve** with the approver account. Show the message change to
`Approved by <name> ... merging...`, then show the PR merged and the
`Deployed to production` message with the live URL and version.

## 1:00-1:45 - Show uptime alerts

Open **GitHub → Actions → Vercel production uptime → Run workflow**. For a
controlled demo only, temporarily set the repository variable `UPTIME_CHECK_URL`
to a known HTTPS URL that returns 404, such as
`https://<demo-domain>/__demo-intentional-404__`, then run the workflow twice.
The first failed probe is held as a transient; the second posts a DOWN alert.
Show the `Rollback production` button.

Restore `UPTIME_CHECK_URL` to the healthy `/health` endpoint and run the
workflow once. Show the RECOVERED message and the original DOWN message with
its buttons removed. Do not run this test against a production system where a
temporary alert would be disruptive.

## 1:45-2:30 - Demonstrate rollback

For a real rollback demonstration, use a non-critical Vercel project with an
eligible previous production deployment. Have an approver click **Rollback
production** and confirm the Slack dialog. Show `Rollback started by ...` and
verify that Vercel points production to the selected previous deployment.

Unauthorized users receive an ephemeral denial; they cannot change the alert.

## 2:30-3:00 - Show the audit log

In Slack, run `/audit` as an authorized approver. Show the ephemeral list of
the latest ten events, including the rollback actor, target deployment, result,
and timestamp. Explain that events are stored in Upstash under
`chatops:approval:audit` and are also written to Vercel Function Logs.

Finish by noting that the monitor runs every five minutes and alerts after two
consecutive failed checks. GitHub scheduled runs are best-effort and can be
delayed.
