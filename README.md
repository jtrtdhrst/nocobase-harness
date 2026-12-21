# nocobase-harness

MCP server and end-to-end harness for the NocoBase v3 application. The root Dockerfile builds the HTTP harness image from `main`; production deployment depends on a separately configured Coolify application and deployment trigger.

## Intended deployment contract

| Item | Value |
| --- | --- |
| Repository | `jtrtdhrst/nocobase-harness` |
| Build ref | `main` |
| Build context | repository root |
| Dockerfile | `/Dockerfile` |
| Container port | `3000` |
| MCP endpoint | `/mcp` (Streamable HTTP) |
| Health endpoint | `/healthz` |
| Process | `node dist/index.js` |

This table describes the expected Coolify build configuration. A green CI Docker build alone does not publish to production; a matching Coolify application and a working webhook or deploy trigger must be verified separately.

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
| `coolify-mcp/` | Coolify infrastructure API | stdio |
| `github-mcp/` | GitHub platform | remote HTTP (Cloudflare Access) |
| `ubuntu-mcp/` | Ubuntu root shell (WSL) | stdio |

See each directory's `README.md` for its endpoint, tools and verification steps. The Node-based servers are self-contained: run `npm install` and `npm start` inside the directory.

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

For the NocoBase Studio CLI bridge, run `npm ci`, `npm test` and `npm run e2e` inside `nocobase-studio-mcp/`. The E2E uses read-only CLI commands through the real stdio MCP transport. CI also builds the root Dockerfile used by Coolify, validates the GitHub MCP Compose file, installs the Coolify MCP package, and runs the Ubuntu MCP bridge tests.

`npm run e2e:browser` runs the Playwright request specs against `NOCOBASE_URL` (default `http://nocobase-v3-beta.localhost`).

For the deployed app:

```powershell
$env:HARNESS_URL = 'https://nocobase-harness.46.205.204.6.sslip.io/mcp'
$env:NOCOBASE_URL = 'http://127.0.0.1'   # replace with a URL reachable from the probe
$env:E2E_SCENARIO = 'health'             # add NOCOBASE_API_KEY to enable the full suite
npm run e2e:live
```

`E2E_SCENARIO` limits the probe to one scenario. Without it the probe runs all scenarios; the `api-document` and `users` scenarios need a valid `NOCOBASE_API_KEY` or NocoBase credentials. The `e2e-live` workflow sets `E2E_REQUIRE_LIVE=1` and fails if `HARNESS_URL` is empty, invalid or loopback, so it cannot silently pass using the local stub.

## GitHub and Coolify

Every change lands on `main` before a production deployment: branch, commit, push, pull request, merge. CI runs on pushes and builds the Docker image, but it does not deploy. A new version reaches production only when a Coolify application points to this repository and `main`, and a valid push webhook or deploy trigger is configured. Do not change the deployment ref to a feature branch.

`main` is protected by the `main-production` ruleset: pull request required, the `verify` status check must pass, no approvals are required (the PR author may merge right after CI), force-pushes and branch deletion are blocked. The GitHub hook secret must match the Coolify app's manual GitHub webhook secret; on mismatch deliveries fail with HTTP 401 and the deployment is silently skipped.

After a merge the head branch is deleted: `delete_branch_on_merge` is enabled on the repository, so a merged PR leaves no stale branch behind. Never reuse a merged branch - start the next change from `main`.
