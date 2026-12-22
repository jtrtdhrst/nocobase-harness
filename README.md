# nocobase-harness

MCP server and end-to-end harness for the NocoBase v3 application. The root Dockerfile builds the HTTP harness image from `main`; the Coolify application `nocobase-harness` builds and deploys every merge to `main` through its GitHub webhook, and the `E2E live` workflow validates the deployed commit automatically.

## Deployment contract

| Item | Value |
| --- | --- |
| Repository | `jtrtdhrst/nocobase-harness` |
| Build ref | `main` |
| Build context | repository root |
| Dockerfile | `/Dockerfile` |
| Container port | `3000` |
| MCP endpoint | `/mcp` (Streamable HTTP) |
| Health endpoint | `/healthz` (reports the deployed `commit` from `SOURCE_COMMIT`) |
| Process | `node dist/index.js` |
| Public endpoint | `https://nocobase-harness.kompaszbiorek.pl/mcp` (Cloudflare tunnel to Coolify Traefik) |

Coolify injects `SOURCE_COMMIT` into the runtime container, so `/healthz` identifies exactly which `main` commit is live. The `E2E live` workflow waits for that commit and only then probes the MCP tools; a deployment that never reaches the merged commit fails the workflow.

Coolify container hostnames include a deploy timestamp and change on every redeploy. Never point `NOCOBASE_URL` at a generated container hostname; use a stable URL instead: the NocoBase application's custom network alias (`http://nocobase-v3-beta:13000` with alias `nocobase-v3-beta` in Coolify) or the stable Cloudflare hostname `https://nocobase-git-hooks.kompaszbiorek.pl`. Both survive NocoBase redeploys.

## NocoBase WSL resource limits

NocoBase Studio, its runner sessions and the local Coolify stack share one WSL VM. Without limits, concurrent runner sessions spawn local MCP children (Studio CLI bridge, LSP, Playwright), fill the VM memory and crash `dockerd`/WSL, which also drops the local MCP bridges. Keep these guardrails on the Windows/WSL host:

- `%USERPROFILE%\.wslconfig`: cap the VM at 8 GB with a 4 GB swap and gradual memory reclaim, then apply with `wsl --shutdown`:

  ```ini
  [wsl2]
  memory=8GB
  processors=4
  swap=4GB
  networkingMode=mirrored
  localhostForwarding=true
  vmIdleTimeout=-1

  [experimental]
  autoMemoryReclaim=gradual
  ```

- OpenCode configs loaded by runner sessions must not define `mcp.servers`; keep only `$schema`, `model` and `small_model` (do not change the models). Remove the `mcp` key from every config that applies to runner work directories:
  - `~/.config/opencode/opencode.json` (default runner)
  - `~/.config/opencode-iceman/opencode/opencode.json` (`XDG_CONFIG_HOME` is `~/.config/opencode-iceman` for the Iceman runner)
  - `~/.nocobase-runner-work/nb-studio/opencode.json` and `~/.nocobase-runner-work-iceman/nb-studio/opencode.json` (project-level configs discovered by OpenCode when a task starts inside `PM-*.task`)

- Cap runner concurrency in NocoBase Studio (the runner heartbeat reports these slots, so local runner settings cannot lower them). Use the Studio API token from `~/.nocobase-studio/api_token.txt`; keep the default runner at 3 slots and Iceman at 1:

  ```bash
  TOKEN=$(tr -d '\r\n' < ~/.nocobase-studio/api_token.txt)
  curl -s -X PATCH http://127.0.0.1:13000/main/api/agents/runners/402447564537856 \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"slots":3}'
  curl -s -X PATCH http://127.0.0.1:13000/main/api/agents/runners/404088472731648 \
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"slots":1}'
  curl -s http://127.0.0.1:13000/main/api/agents/runners -H "Authorization: Bearer $TOKEN"
  ```

  The list must show `status=online`, `slots=3`/`reportedSlots=3` for `nocobase-wsl` and `slots=1`/`reportedSlots=1` for `nocobase-wsl-iceman`.

- Add systemd memory limits. User units (`~/.config/systemd/user/<unit>.service.d/limits.conf`) apply `MemoryAccounting=yes` with `MemoryHigh`/`MemoryMax`: `nocobase-runner.service` 1536M/2560M, `nocobase-runner-iceman.service` 512M/768M, `nocobase-runner-pm7.service` 768M/1024M; run `systemctl --user daemon-reload` as the `milos` user. For the system unit `/etc/systemd/system/opencode.service.d/memory.conf` use `MemoryHigh=384M` and `MemoryMax=512M`, then `systemctl daemon-reload`.

- Limit the NocoBase Studio compose stack in `~/.nocobase-studio/compose.yml` with `mem_limit`/`memswap_limit`: `studio` 2048m/2560m, `postgres` 512m/768m, `gitea` 384m/512m, `net` 128m/256m, then `docker compose -f ~/.nocobase-studio/compose.yml up -d`. The Studio installer can rewrite `compose.yml`; re-apply these limits after a Studio upgrade.

- Set Coolify memory limits for both NocoBase applications (`nocobase-v3-beta` `qn1dpfiugjny1otkiubo7fiy`, `nocobase-v3` `4hsj1dwnjkg1cua6gi5djft2`) to 768 MB memory, 1024 MB memory+swap and 256 MB reservation via `PATCH /api/v1/applications/<uuid>` with `limits_memory`, `limits_memory_swap` and `limits_memory_reservation`. Coolify writes them into the generated compose on the next deployment; for the running containers apply them immediately:

  ```bash
  docker update --memory 805306368 --memory-swap 1073741824 --memory-reservation 268435456 \
    qn1dpfiugjny1otkiubo7fiy-20261220T124230 4hsj1dwnjkg1cua6gi5djft2-20261208T152539
  ```

- Verify the guardrails after restarts: `free -m` in WSL has ~7.9 GB total and stays well below it; `systemctl --user show nocobase-runner.service -p MemoryCurrent -p MemoryHigh -p MemoryMax` shows the limits; `docker inspect --format '{{.HostConfig.Memory}}' <nocobase-container>` reports `805306368`; and no stale local MCP processes are running:

  ```bash
  pgrep -af '[n]ocobase-studio-mcp|[l]sp-mcp-server|[p]laywright-mcp'
  ```

  The command must produce no output. Its output growing over time means an OpenCode config or project config still defines `mcp.servers`.

## MCP tools

| Tool | Purpose |
| --- | --- |
| `nocobase_health` | Read `<basePath>/api/healthz` |
| `nocobase_request` | Authenticated request to any NocoBase API path |
| `list_e2e_scenarios` | List the registered E2E scenarios |
| `run_e2e_scenario` | Run one scenario and return every step with its status |
| `run_all_e2e_scenarios` | Run the full scenario set |

Scenarios: `health`, `api-document`, `users`. The user check targets the NocoBase v3 `/api/users` route on an out-of-range page so it checks access without returning user rows. NocoBase v3 does not provide a generic `/api/collections:list` route; collection APIs must be explicitly exposed by the app.

Authentication on the MCP endpoint is optional. Set `HARNESS_TOKEN` to require `Authorization: Bearer <token>`. NocoBase authentication uses `X-API-Key` when `NOCOBASE_API_KEY` is set, otherwise an optional `auth:signIn` with `NOCOBASE_USERNAME` / `NOCOBASE_PASSWORD`.

## MCP servers in this repository

Each MCP server used with this harness has its own directory, with configuration notes and, where the server is maintained locally, its source:

| Directory | Server | Transport |
| --- | --- | --- |
| `nocobase-studio-mcp/` | NocoBase Studio CLI bridge (`nb-studio` via WSL) | stdio |
| `coolify-mcp/` | Coolify infrastructure API | remote HTTP (Cloudflare Access) + stdio |
| `unified-mcp/` | Combined Coolify + NocoBase Studio + NocoBase harness gateway | remote HTTP (Cloudflare Access) |
| `github-mcp/` | GitHub platform | remote HTTP (Cloudflare Access) |
| `ubuntu-mcp/` | Ubuntu root shell (WSL) | stdio |

See each directory's `README.md` for its endpoint, tools and verification steps. The Node-based servers are self-contained: run `npm install` and `npm start` inside the directory.

The combined gateway exposes both `https://coolify-mcp.kompaszbiorek.pl/mcp` and `https://mcp-nocobase.kompaszbiorek.pl/mcp` (Cloudflare Access service token required) through the local Cloudflare tunnel to the Windows gateway on port `3108`. Tools are namespaced as `coolify__*`, `studio__*` and `harness__*`; `/healthz` reports per-upstream connection state, tool counts and `SOURCE_COMMIT`. See `unified-mcp/README.md`.

## Local development

```powershell
npm ci
Copy-Item .env.example .env
npm run dev
```

`MCP_TRANSPORT=stdio` runs the same tool set over stdio for a local MCP client; `http` is the deployment mode.

## Verification

```powershell
npm run typecheck
npm test
npm run build
npm run e2e:http      # starts a stub NocoBase + the harness, drives it through a real MCP client
```

`npm run e2e:http` exercises all five harness tools through the Streamable HTTP MCP transport. With the local stub it calls each registered scenario and probes `POST`, `PUT`, `PATCH` and `DELETE` against an in-memory echo route; those write-method probes are skipped when the target is a real NocoBase instance. The generic `nocobase_request` tool is marked destructive because its method can mutate NocoBase data.

`npm test` also checks bearer-token enforcement, malformed JSON, stale MCP sessions, cached sign-in and the request timeout while authentication is in flight. The Studio and Ubuntu MCP tests exercise argument rejection, process failures, non-zero exit codes, partial output and timeout status (`timedOut: true`, exit code `124`) without running mutations against a real system.

Both local WSL bridges (`nocobase-studio-mcp` and `ubuntu-mcp`) retry up to three times with a 1 s delay only when `wsl.exe` fails before the command starts (WSL startup diagnostics such as `CreateProcessParseCommon: ... getpwnam(...) failed`, `getpwuid(...) failed`, `Wsl/Service/...`). Commands that already started, timed out, or returned other errors are never retried, so mutations are not duplicated.

For the NocoBase Studio CLI bridge, run `npm ci`, `npm test` and `npm run e2e` inside `nocobase-studio-mcp/`. CI runs the Studio MCP unit tests plus its E2E with `NB_STUDIO_E2E_MEMORY_ONLY=1` (temporary git repository, no live NocoBase mutation). CI also builds the root Dockerfile used by Coolify, validates and catalog-tests the GitHub MCP Compose file, runs the Coolify MCP catalog test, and runs the Ubuntu MCP bridge tests including the read-only `inspect_environment` tool.

`npm run e2e:browser` runs the Playwright request specs against `NOCOBASE_URL` (default `http://nocobase-v3-beta.localhost`).

For the deployed app:

```powershell
$env:HARNESS_URL = 'https://nocobase-harness.kompaszbiorek.pl/mcp'
$env:E2E_SCENARIO = 'health'             # add NOCOBASE_API_KEY to enable the full suite
$env:E2E_REQUIRE_LIVE = '1'              # refuse the local stub and loopback URLs
npm run e2e:live
```

`E2E_SCENARIO` limits the probe to one scenario. Without it the probe runs all scenarios; the `api-document` and `users` scenarios need a valid `NOCOBASE_API_KEY` or NocoBase credentials. The `e2e-live` workflow sets `E2E_REQUIRE_LIVE=1` and fails if `HARNESS_URL` is empty, invalid or loopback, so it cannot silently pass using the local stub. It runs automatically on every push to `main` and also on manual dispatch. Both pin `E2E_EXPECT_COMMIT` to `github.sha`: each probe polls `${origin}/healthz` until the reported `commit` matches, then drives the deployed MCP endpoint (tool list, health, API request, scenario run). A manual dispatch against a stale deployment therefore fails instead of silently passing. The GitHub and Coolify live probes retry transient failures up to 4 attempts with 5 s spacing before failing the workflow. The `HARNESS_URL` repository variable must point at the deployed `/mcp` URL; `E2E_SCENARIO=health` keeps the unauthenticated probe deterministic.

## GitHub and Coolify

Every change lands on `main` before a production deployment: branch, commit, push, pull request, merge. CI runs on pushes and pull requests, validates the Docker build and all MCP catalogs; CI itself does not deploy. A merge to `main` triggers the Coolify application `nocobase-harness` through the repository webhook; Coolify builds the Dockerfile, starts a new container and exposes it through Traefik. The `E2E live` workflow starts on the same push, waits for `/healthz` to report the merged commit SHA and then verifies the deployed MCP endpoint. A failed Coolify build or a deployment that stalls on an older commit fails the live workflow.

Two more Coolify applications auto-deploy from `main` through the same webhook and are validated live on every push:

- `coolify-mcp` (`zqpgkpsb7tbsvk4hyuuc0ygv`, base `/coolify-mcp`): public endpoint `https://mcp-coolify.kompaszbiorek.pl/mcp` behind Cloudflare Access, `/healthz` reports `SOURCE_COMMIT`; `coolify-mcp/e2e-live.js` waits for the merged commit and calls the live Coolify tools.
- `github-mcp-compose` (`u1s2ofknndfsjcfdq228kw8u`, compose `github-mcp/docker-compose.yaml`): public endpoint `https://mcp-github.kompaszbiorek.pl/mcp` behind Cloudflare Access, nginx `auth-proxy` `/healthz` reports `SOURCE_COMMIT`; `github-mcp/e2e-live.js` waits for the merged commit and calls the live GitHub tools.

`main` is protected by the `main-production` ruleset: pull request required, the `verify` status check must pass, no approvals are required (the PR author may merge right after CI), force-pushes and branch deletion are blocked. The GitHub hook secret must match the Coolify app's manual GitHub webhook secret; on mismatch deliveries fail with HTTP 401 and the deployment is silently skipped.

The GitHub push hook posts to `https://coolify-hooks.kompaszbiorek.pl/webhooks/source/github/events/manual`. Its secret must equal `manual_webhook_secret_github` on all three Coolify applications (`nocobase-harness`, `coolify-mcp`, `github-mcp-compose`). When the secrets diverge, every `main` delivery returns HTTP 401 `User authentication failed` and no deployment starts. Rotate the secret in the GitHub hook and all three applications together, then redeliver the failed `main` push (`POST /repos/jtrtdhrst/nocobase-harness/hooks/<hook-id>/deliveries/<delivery-id>/attempts`) or send a signed push payload for the current `main` SHA to queue the deployments again.

After a merge the head branch is deleted: `delete_branch_on_merge` is enabled on the repository, so a merged PR leaves no stale branch behind. Never reuse a merged branch - start the next change from `main`.
