# Troubleshooting

## Slack shows `invalid_signature`

- Confirm `SLACK_SIGNING_SECRET` exactly matches the Slack app.
- Use HTTPS and preserve the raw POST body.
- Check VM and application clock synchronization.
- Verify the request arrived within five minutes.
- Restart the bridge after changing environment variables.

Useful check:

```bash
docker logs --tail=100 chatops-bridge
```

## Slack shows `already processed`

The replay nonce database rejected the same Slack signature twice.

- Click the button only once.
- Check `/var/lib/chatops/bridge/bridge.sqlite3` is persistent.
- Do not clear the replay database while Slack retries may arrive.

## `not_approver` or `not_developer`

- Copy the exact Slack member ID, not the display name.
- Remove overlapping IDs from `APPROVER_IDS` and `DEVELOPER_IDS`.
- Check `SLACK_TEAM_ID`.
- Restart the bridge after updating environment values.

## Four-eyes approval is denied

- Configure `GITHUB_SLACK_USER_MAP` with the GitHub login and/or commit email.
- Confirm the value uses lowercase? Identity matching is case-insensitive.
- Verify the approval payload contains `github_actor` or commit author identity.
- Use an approver who is not the pusher.

## Approval is expired or cannot be extended

Approval payloads expire after 30 minutes. Request a new successful staging
pipeline run instead of editing the button payload.

## GitHub workflow dispatch fails

Check:

- `GITHUB_TOKEN` has Actions write access to the target repository.
- `GITHUB_OWNER` and `GITHUB_REPO` are correct.
- Workflow names match `pipeline.yml` and `production.yml`.
- `CHATOPS_DISPATCH_HMAC_SECRET` matches the GitHub secret and bridge environment.

Inspect workflow runs under the repository Actions tab.

## SSH or Ansible fails

Test manually:

```bash
ssh -i ~/.ssh/chatops_deploy \
  -o BatchMode=yes \
  -o StrictHostKeyChecking=yes \
  your-user@chatops.example.com
```

Check:

- `DEPLOY_HOST` and `DEPLOY_USER`
- `DEPLOY_KNOWN_HOSTS`
- Private key newline formatting in `DEPLOY_SSH_KEY`
- Security group port 22 source
- Ubuntu account `sudo` access

Run a local playbook syntax check:

```bash
ansible-playbook -i ansible/inventory.ini ansible/deploy.yml --syntax-check
ansible-playbook -i ansible/inventory.ini ansible/rollback.yml --syntax-check
```

## Staging or production health check fails

Check containers:

```bash
docker ps --all
docker logs --tail=100 chatops-staging
docker logs --tail=100 chatops-production
curl --fail http://127.0.0.1:5001/health
curl --fail http://127.0.0.1:5000/health
```

Confirm `/health` returns:

```json
{"status":"ok","version":"<40-character SHA>"}
```

If a production deploy fails, Ansible should try the previous tag. Confirm the
tag files:

```bash
sudo cat /var/lib/chatops/production/last_deployed_tag
sudo cat /var/lib/chatops/production/previous_deployed_tag
```

## GHCR pull denied

- Confirm the package is public or GHCR credentials have read access.
- Confirm the GitHub Actions token or login has package permission.
- Verify the image name is lowercase.
- Pull the exact SHA manually on the VM:

```bash
docker pull ghcr.io/your-owner/your-repository:<40-character-sha>
```

## Prometheus is down or shows no targets

Open `http://127.0.0.1:9090/targets` through an SSH tunnel.

Check:

- The app containers expose port 5000 or 5001.
- `/metrics` is reachable from Docker:

```bash
docker exec monitoring-prometheus-1 wget -qO- http://host.docker.internal:5000/metrics
docker exec monitoring-prometheus-1 wget -qO- http://host.docker.internal:5001/metrics
```

Restart and inspect the stack:

```bash
cd monitoring
docker compose up -d
docker compose logs --tail=100 prometheus
```

## Alertmanager does not notify Slack

- Confirm `/etc/chatops/alertmanager_webhook_token` exists and is mounted into
  both the `alertmanager` and `chatops-bridge` services.
- Confirm `SLACK_BOT_TOKEN` and `SLACK_CHANNEL_ID` in
  `/etc/chatops/bridge.env` belong to the same Slack workspace, and that the
  bot is a member of that channel.
- Inspect both sides of the internal webhook:

  ```bash
  sudo docker compose --env-file /etc/chatops/monitoring.env \
    -f /srv/chatops/monitoring/docker-compose.yml logs --tail=100 alertmanager chatops-bridge
  ```

- An Alertmanager webhook response of `401` means the shared bearer-token file
  is missing or differs between the services.
- A Slack API `not_in_channel` error means the bot must be invited to the
  channel matching `SLACK_CHANNEL_ID`.

## Production rollback button is missing

- A rollback button is shown only for firing production alerts when both a
  current and a previous production SHA are recorded.
- The first production deployment has no previous image, so rollback is not
  available yet.
- Check `/var/lib/chatops/production/last_deployed_tag` and
  `/var/lib/chatops/production/previous_deployed_tag`; the bridge needs
  read-only access to both files.

Use an SSH tunnel to open `http://127.0.0.1:9093`.

## Grafana dashboard is missing

- Check Grafana provisioning logs.
- Confirm Prometheus is healthy at `http://127.0.0.1:9090`.
- Reopen the `ChatOps API` dashboard.
- Confirm datasource UID is `prometheus`.

## Caddy or HTTPS fails

- Confirm DNS points to the EC2 public IP.
- Confirm ports 80 and 443 are open.
- Confirm Caddy route is `reverse_proxy /slack/* 127.0.0.1:8080`.
- Confirm the bridge container is listening on loopback port 8080.
- Inspect Caddy logs.

## Gitleaks or Trivy blocks the pipeline

- Gitleaks: remove the secret and rotate it if it is real.
- Trivy: patch the package or base image, rebuild, and rerun.
- Never weaken the gates to make the pipeline green.
