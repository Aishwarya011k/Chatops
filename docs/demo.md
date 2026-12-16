# Four-Minute Demo

Before presenting, configure the Slack app and GitHub Actions secrets, start the
bot, and open two demo PRs from the developer account. Have a separate approver
Slack account ready. The initial bot rollout must already be merged to `main`;
the first PR cannot receive a notifier workflow that is not yet on the default
branch.

## 0:00-0:30 - Problem

Say: "Reviews, CI results, and approval decisions are scattered. This pipeline
keeps CI authoritative in GitHub and gives the authorized approver a clear,
auditable decision in Slack. Nothing is deployed; merge to `main` is the end of
this flow."

## 0:30-1:05 - PR and checks

Open the developer PR. Show Gitleaks, Unit tests and coverage, npm audit, and
Build and scan image and dependencies passing. Point out the change summary and
that merge is still gated by GitHub branch rules.

## 1:05-1:35 - Slack card and self-approval denial

Show the card's title, number, author, GitHub link, changed-file count, check
results, and buttons. Click Approve using the PR author's Slack account. Show
the private "You cannot decide on your own change" denial and that the card is
unchanged.

## 1:35-2:25 - Approval by a second person

Have the different authorized approver click Approve. Show the updated message
with the approver, time, "Merged into main," and merge commit link. Refresh the
PR and show its squash-merged state.

## 2:25-3:10 - Reject

Open the second PR and wait for CI. Have the approver click Reject. Show the
rejection comment, closed-but-not-merged PR, and updated Slack message.

## 3:10-3:40 - Audit

Run `/audit` as the approver. Show the latest ten events in the private reply,
including approve, reject, and the denied self-decision.

## 3:40-4:00 - Close

Say: "The bot revalidates the PR head and checks before acting. If the bot is
offline, the PR can still be merged manually in GitHub under the same branch
rules."

## Backup screenshots

- PR checks showing all required jobs green.
- Slack card showing the PR details and Approve/Reject controls.
- Private self-approval denial with the original card unchanged.
- Approved Slack message and merged PR with its merge commit.
- Rejected Slack message, rejection comment, and closed PR.
- Private `/audit` response showing the decision events.