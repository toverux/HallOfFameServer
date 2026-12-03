---
name: hof-deploy
description: Deploy develop to staging, and with "production" to prod, health-checking each.
argument-hint: '[production]'
disable-model-invocation: true
---

# Deploy

Coolify deploys on GitHub's webhook: a push to `develop` deploys staging, a push to `main` deploys prod.
`deploy.sh` pushes, waits for each deployment, and runs the server's health check, a screenshot upload that deletes itself; with `production` it also waits for a green CI run, then fast-forwards `main` to `develop`.
Pushing `main` is the go-ahead for prod: the `production` argument carries it.

1. Check the `mcp__coolify__*` tools are in your tool list, deferred ones included.
   When they are absent, stop and ask the user to connect the Coolify MCP; the script reads its token from `~/.claude.json` too.
2. Run `.agents/skills/hof-deploy/deploy.sh $ARGUMENTS` from the repo root in the background, and wait for its notification.
   It deploys the committed `develop`; it prints each step and stops at the first `FAILED:` line.
3. On a failed deployment, read its build log with `get_deployment` (`include_log_summary: true`) and report the cause.
   On a failed health check or CI run, report the script's message; leave prod untouched.
4. For each environment it deployed, read the container's logs with `get_logs` (staging `dk00gc40ksoosw8gog0sw8g4`, prod `bk4sk40wgcwc4k0gc8skwogw`) and report any `ERROR` or `WARN` line since startup.
   Done when every deployed environment passed its health check and its logs are accounted for.
