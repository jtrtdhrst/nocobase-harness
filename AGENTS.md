# Agent delivery gate

The repository CI check named verify is the required quality gate for every delivered SHA.

Before asking for pull request review:
- Run npm run typecheck, npm test, npm run build and npm run e2e:http locally when the workspace supports them.
- Push the completed change to its agent branch and wait for CI verify to pass on that exact pushed SHA.
- If a check fails, read its failure output, fix the cause, push a new SHA and wait for that SHA's checks. Never rely on a passing result from an earlier commit.
- CI on agent branches runs the same harness, MCP catalog, Docker configuration and E2E checks as CI on pull requests.
- State each passed and skipped check explicitly in the delivery report. Do not mark the change ready while a required check is pending or red.
