# Agent delivery gate

The GitHub Actions `CI` workflow's `verify` job is the required quality gate for every delivered SHA.

Before asking for pull request review:
- Push the completed change to its agent branch and wait for `CI / verify` to pass on that exact head SHA.
- If a check fails, inspect its job output, fix the cause, push a new SHA and wait for that SHA's checks. Never rely on a passing result from an earlier commit.
- Run local checks from the package directories when the workspace has Node 22 and Docker available:
  - `cd unified-mcp && npm ci && npm test`
  - `cd unified-mcp && NB_STUDIO_E2E_MEMORY_ONLY=1 node studio/e2e.js`
  - `cd github-mcp && GITHUB_PERSONAL_ACCESS_TOKEN=ci-placeholder docker compose -f docker-compose.yaml config --quiet`
  - `cd ubuntu-mcp && npm ci && npm test`
- The repository has no root `package.json`; do not rely on root-level `typecheck`, `build`, or `e2e:http` scripts.
- The separate `E2E live` workflow runs on pushes to `main` or by manual dispatch and needs configured deployment URLs and credentials. Report its result only when that workflow actually runs.
- State each passed and skipped check explicitly. Do not mark the change ready while the required `CI / verify` check is pending or red.
