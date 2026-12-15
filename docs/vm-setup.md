# AWS EC2 and HTTPS setup

This setup runs staging and production containers on one AWS EC2 instance. The
Docker bridge listens only on the loopback interface; Caddy terminates HTTPS
and proxies Slack requests to it.

## 1. Create the EC2 instance

Use Amazon Linux 2023 or Ubuntu 24.04 LTS with at least 2 GB RAM.

Create an Ed25519 SSH key pair:

```bash
ssh-keygen -t ed25519 -a 64 -f ~/.ssh/chatops_deploy
```

Add the public key to the instance's authorized keys during launch or configure
it through EC2 Instance Connect.

Set these security group rules:

| Port | Source | Purpose |
| --- | --- | --- |
| 22/tcp | Administrator IP or VPN | SSH deployment access |
| 22/tcp | Temporary GitHub runner `/32` | Added and removed by GitHub Actions through AWS OIDC |
| 80/tcp | `0.0.0.0/0` | HTTP-to-HTTPS redirect |
| 443/tcp | `0.0.0.0/0` | Slack HTTPS bridge |

Do not open ports 5000, 5001, 8080, 9090, 9093, or 3000 publicly.
Do not allow SSH from `0.0.0.0/0`. Create a separate deployment security group
in the same VPC with no inbound rules, attach it to the EC2 instance, and use
its ID as `EC2_DEPLOY_SG_ID`. Keep the existing administrator SSH rule in its
current group. The workflows temporarily add only the current runner's IPv4
`/32` on port 22 and remove the rule after deployment.

In the EC2 console, create the new group in the instance's VPC, leave inbound
rules empty, then select the instance and use **Actions → Security → Change
security groups** to attach it without removing the current group.

Assign a stable public IP or DNS name and create a DNS `A` record for the VM.

## 2. Install Docker and create directories

Ubuntu:

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl docker.io docker-compose-v2
sudo systemctl enable --now docker
sudo usermod -aG docker "$USER"
newgrp docker
```

Create protected state directories:

```bash
sudo install -d -m 0750 /var/lib/chatops/bridge
sudo install -d -m 0750 /var/lib/chatops/production
sudo install -d -m 0750 /var/lib/chatops/staging
sudo install -d -m 0700 /etc/chatops
```

Docker containers run with UID 10001, so provide read/write access for bridge
state without making it world-readable. One safe approach is to bind the bridge
directory and set ownership to UID/GID 10001:

```bash
sudo chown 10001:10001 /var/lib/chatops/bridge
sudo chown 10001:10001 /var/lib/chatops/production
sudo chmod 0750 /var/lib/chatops/production
```

## 3. Create the bridge environment file

```bash
sudo install -m 600 /dev/null /etc/chatops/bridge.env
sudo nano /etc/chatops/bridge.env
```

Example with placeholder values:

```dotenv
SLACK_SIGNING_SECRET=replace-with-slack-signing-secret
SLACK_BOT_TOKEN=xoxb-replace-with-bot-token
SLACK_TEAM_ID=TXXXXXXXX
APPROVER_IDS=UAPPROVER1,UAPPROVER2
DEVELOPER_IDS=UDEVELOPER1,UDEVELOPER2
GITHUB_SLACK_USER_MAP={"octocat":"UAPPROVER1","author@example.com":"UDEVELOPER1"}
GITHUB_TOKEN=github_pat_replace
GITHUB_OWNER=your-github-owner
GITHUB_REPO=your-github-repository
CHATOPS_DISPATCH_HMAC_SECRET=replace-with-random-hmac-secret
DEFAULT_BRANCH=main
PRODUCTION_TAG_FILE=/data/production/last_deployed_tag
AUDIT_DB_PATH=/data/bridge.sqlite3
AUDIT_LOG_PATH=/data/audit.log
```

Generate the HMAC secret with:

```bash
openssl rand -hex 32
```

Store the same value in the GitHub `CHATOPS_DISPATCH_HMAC_SECRET` secret.

Start the bridge image after copying it to the VM:

```bash
docker run -d --name chatops-bridge --restart unless-stopped \
  --env-file /etc/chatops/bridge.env \
  -p 127.0.0.1:8080:8080 \
  --mount type=bind,src=/var/lib/chatops/bridge,dst=/data \
  --mount type=bind,src=/var/lib/chatops/production,dst=/data/production,readonly \
  ghcr.io/your-owner/your-repository/chatops-bridge:local
```

Use the bridge's tagged image or locally built image only through your agreed
registry process. The example name must match the repository.

Verify the loopback listener:

```bash
curl --fail http://127.0.0.1:8080/slack/commands
```

An unsigned request is expected to return HTTP 401.

## 4. Configure HTTPS

Use Caddy for automatic TLS. Install Caddy from its official repository or run
it in Docker:

```bash
sudo docker run -d --name caddy --restart unless-stopped \
  --network host \
  -v /etc/caddy/Caddyfile:/etc/caddy/Caddyfile:ro \
  -v caddy-data:/data \
  -v caddy-config:/config \
  caddy:2-alpine
```

Create `/etc/caddy/Caddyfile`:

```caddy
chatops.example.com {
    reverse_proxy /slack/* 127.0.0.1:8080

    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options nosniff
        Referrer-Policy no-referrer
    }

    log
}
```

DNS must resolve to the VM before Caddy starts. Caddy requests and renews
Let's Encrypt certificates automatically.

Test HTTPS:

```bash
curl --fail --head https://chatops.example.com/slack/commands
```

## 5. SSH key configuration

Use a dedicated Ed25519 key for GitHub Actions. Put the private key only in
`DEPLOY_SSH_KEY`; put the server public host key only in `DEPLOY_KNOWN_HOSTS`.

Generate the deployment public key on GitHub Actions by setting the private key
secret and derive the known-hosts entry from the VM:

```bash
ssh-keyscan -H chatops.example.com
```

Copy the exact result to `DEPLOY_KNOWN_HOSTS`.

Restrict the deployment account:

- The account may use `sudo` for Docker and `/var/lib/chatops`.
- It should not be allowed to modify unrelated system services.
- Restrict SSH by key and security group.

### Configure GitHub Actions cloud access

GitHub-hosted runners use short-lived AWS credentials via OIDC; no AWS access
key is stored in GitHub and no runner needs to run on your computer.

1. In AWS IAM, if it does not already exist, add an OpenID Connect provider
   with URL `https://token.actions.githubusercontent.com` and audience
   `sts.amazonaws.com`.
2. Create an IAM role trusted only for this repository's default branch. This
   repository uses GitHub's immutable OIDC subject format because it was
   created after July 15, 2026. Use this trust policy, replacing the account
   ID if needed:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Principal": {
         "Federated": "arn:aws:iam::ACCOUNT_ID:oidc-provider/token.actions.githubusercontent.com"
       },
       "Action": "sts:AssumeRoleWithWebIdentity",
       "Condition": {
         "StringEquals": {
           "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
           "token.actions.githubusercontent.com:sub": "repo:Aishwarya011k@192900687/Chatops@1497306691:ref:refs/heads/main"
         }
       }
     }]
   }
   ```

3. Give the role permission to inspect security-group rules and manage ingress
   only on the dedicated deployment security group. Replace `REGION`,
   `ACCOUNT_ID`, and `DEPLOY_SECURITY_GROUP_ID`:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Action": "ec2:DescribeSecurityGroupRules",
         "Resource": "*"
       },
       {
         "Effect": "Allow",
         "Action": [
           "ec2:AuthorizeSecurityGroupIngress",
           "ec2:RevokeSecurityGroupIngress"
         ],
         "Resource": "arn:aws:ec2:REGION:ACCOUNT_ID:security-group/DEPLOY_SECURITY_GROUP_ID"
       }
     ]
   }
   ```

4. In GitHub repository **Settings → Secrets and variables → Actions →
   Variables**, add:

   | Variable | Value |
   | --- | --- |
   | `AWS_DEPLOY_ROLE_ARN` | ARN of the IAM role |
   | `AWS_REGION` | Region containing the EC2 instance |
   | `EC2_DEPLOY_SG_ID` | ID of the dedicated deployment security group |

The staging and production deploy jobs serialize access to this rule. If a
workflow is interrupted, check the dedicated security group and remove any
stale `chatops-gha-*` inbound rule.

## 6. Health checks

The GitHub Actions workflows run staging and production `/health` checks over
the configured SSH connection. Keep application ports 5000 and 5001 closed in
the EC2 security group; no public health URL variables are required.

## 7. Start monitoring

Run the monitoring stack bound to loopback:

```bash
cd /srv/chatops/monitoring
GRAFANA_ADMIN_PASSWORD='replace-with-long-random-password' docker compose up -d
```

Create the Slack webhook file from its example and restrict permissions:

```bash
install -d -m 700 alertmanager/secrets
install -m 600 /dev/null alertmanager/secrets/slack_webhook_url
printf '%s\n' 'https://hooks.slack.com/services/replace' \
  > alertmanager/secrets/slack_webhook_url
```

Grafana and monitoring ports remain local-only. Use SSH tunneling for access:

```bash
ssh -L 3000:127.0.0.1:3000 -i ~/.ssh/chatops_deploy your-deployment-user@chatops.example.com
```

Open `http://127.0.0.1:3000`.

## 8. Ongoing operations

```bash
docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'
docker logs --tail=100 chatops-bridge
docker logs --tail=100 chatops-production
sudo cat /var/lib/chatops/production/last_deployed_tag
sudo cat /var/lib/chatops/production/previous_deployed_tag
sudo tail -n 100 /var/lib/chatops/bridge/audit.log
```

Back up `/var/lib/chatops/bridge/bridge.sqlite3` and
`/var/lib/chatops/bridge/audit.log` securely. Restrict access to the audit
records and review them regularly.
