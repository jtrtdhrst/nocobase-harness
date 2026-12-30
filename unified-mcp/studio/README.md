# NocoBase Studio MCP

Local stdio MCP server that exposes the NocoBase Studio CLI (`nb-studio`) running inside WSL or Linux.

## Tool

| Tool | Input | Output |
| --- | --- | --- |
| `run` | `{ args: string[], timeout?: number }` | JSON `{ stdout, stderr, exitCode, signal }` |
| `studio_docs` | `{ topic?: string[] }` | Current command syntax and permission-aware docs from the connected Studio |
| `studio_overview` | `{}` | Identity, projects, five recent issues, agents, runtimes and project-manager state, with errors reported per section |
| `studio_task_board` | `{ projectId, statuses?, limit? }` | Compact status counts and issue summaries with blockers, waits, queue position and active-run details |
| `studio_issue_progress` | `{ issue }` | Studio current run, queue, decision, dependency, checks and next step for one issue |
| `studio_queue_wait` | `{ issue, agent }` | Native candidate-runner diagnosis for one queued issue/agent run |
| `studio_issue_runs` | `{ issue, limit?, pageToken? }` | Recent issue runs with paging |
| `studio_run_events` | `{ run, after?, limit?, types? }` | Bounded run transcript events with sequence paging |
| `studio_runtime_work` | `{ runtime }` | Runs and jobs currently held by a runner |
| `studio_runtime_runs` | `{ runtime, cursor? }` | Recent runner runs with paging |
| `studio_start_issue` | `{ issue }` | Ask Studio to start an idle issue; Studio skips backlog and issues waiting on a person or dependency |
| `project_memory_list` | `{ repoPath?: string }` | Memory paths, branch, byte counts and SHA-256 hashes from the local worktree |
| `project_memory_read` | `{ repoPath?: string, slug: string }` | Full content and SHA-256 hash from the local worktree |
| `project_memory_create` | `{ repoPath?: string, slug: string, content: string }` | New memory file in the current task branch |
| `project_memory_update` | `{ repoPath?: string, slug: string, expectedSha256: string, content: string }` | Updated memory file, rejecting stale hashes |
| `project_memory_delete` | `{ repoPath?: string, slug: string, expectedSha256: string }` | Deleted memory file, rejecting stale hashes |
| `knowledge_list` | `{ projectId?: string }` | System and selected project documents |
| `knowledge_read` | `{ docId: string, projectId?: string, version?: number }` | Document content and metadata from NocoBase Studio |
| `knowledge_create` | `{ scope, projectId?, kind?, title, slug?, summary?, content? }` | Article or folder created through `nb-studio` |
| `knowledge_update` | `{ docId, expectedVersion, title?, summary?, content?, note? }` | New document version, using Studio's stale-version check |
| `knowledge_delete` | `{ docId }` | Archived document (soft delete) |
| `knowledge_restore` | `{ docId }` | Restored archived document |

The `run` and Knowledge tools preserve nb-studio's output.
## Native execution diagnostics

Use the read-only tools to separate queue delay from work that actually started:

1. `studio_task_board` and `studio_issue_progress` show issue state and Studio’s computed wait.
2. For a queued issue, `studio_queue_wait` asks the documented `board wait` command for that agent’s runner candidates and preparation reason.
3. `studio_issue_runs` confirms whether a run exists; `studio_run_events` reads bounded transcript pages and continues with `after` from `meta.lastSeq`.
4. `studio_runtime_work` shows current runs and jobs on a runner; `studio_runtime_runs` shows recent run outcomes and can continue with `cursor`.

These tools invoke documented `nb-studio` commands. Issue/run reads require `pm.issues/view`; runner reads require `studio.commands/read`. The tools preserve native CLI output and do not start, retry, or reschedule work.
 `studio_overview` parses only the top-level JSON envelope to report which read-only sections succeeded. The server captures process output as bytes, decodes UTF-8 and WSL UTF-16 diagnostics, and normalizes non-shell-sized process error codes to `1`. It does not retry commands, so it cannot duplicate a mutation after an uncertain transport failure.

`studio_docs` exposes the live CLI documentation as a read-only MCP tool. Use it to discover the command syntax supplied by the connected Studio before invoking a new operation with `run`; command availability and permissions can differ by Studio version and identity. `studio_overview` runs six read-only checks in sequence with a 30-second timeout per section and keeps partial errors visible rather than failing before the remaining checks.

## Project memory tools

The project memory tools operate on `.nb-studio/memory/<slug>.md` in a local Git worktree. `repoPath` is optional and defaults to the MCP process working directory. When set, `NB_STUDIO_MEMORY_WORKSPACE_ROOT` confines all repository paths to that directory tree; without it, the process working directory is the allowed root.

`project_memory_create`, `project_memory_update` and `project_memory_delete` only write on a named branch other than the repository's default branch. The tool finds the default branch through `origin/HEAD`; set `NB_STUDIO_MEMORY_DEFAULT_BRANCH` when the clone does not have that symbolic ref. Writes stay uncommitted in the worktree so the agent can include them in the task's ordinary commit and pull request. The MCP does not push, merge, or change Studio's default-branch memory directly.

Create and update require YAML front matter with `name`, `description` (up to 200 characters), `type` (`feedback`, `project` or `reference`) and `modified` (`YYYY-MM-DD`). Memory slugs use lowercase letters, digits and hyphens. Entries are limited to 16 KB; the tool returns a warning over 4 KB and blocks adding a 51st entry. Update and delete require the SHA-256 returned by list or read to prevent changing a file that has since changed.

## Knowledge tools

The Knowledge tools call the matching `nb-studio kb` command and pass its JSON result through. List/read accept a project id to include project knowledge. Create accepts `project` or `system` scope; project scope requires `projectId`. Update requires `expectedVersion` from the last read and saves a new version. All operations use the current `nb-studio` identity and therefore require the corresponding read/edit permission.

`knowledge_delete` uses NocoBase Studio's `kb doc archive` command. This removes a document from the active tree and search but does not permanently erase it; `knowledge_restore` can bring it back. The wrapper does not invent a hard-delete endpoint that `nb-studio` does not expose.

## Execution chain

1. MCP host (OpenCode) starts `node server.js` on Windows.
2. On Windows, `server.js` calls `wsl.exe -u milos -- /home/milos/.local/bin/nb-studio <args>`.
3. On Linux/WSL, `server.js` calls `/home/milos/.local/bin/nb-studio <args>` directly.
4. `nb-studio` runs with the authenticated CLI profile.

## Requirements

- WSL2 Ubuntu distribution running.
- User `milos` present.
- `nb-studio` installed and executable in WSL (`/home/milos/.local/bin/nb-studio`).
- An authenticated `nb-studio` profile (API key).

The executable path can be overridden with `NB_STUDIO_BIN` on Linux. On Windows, use `NB_STUDIO_WSL_PATH`, `NB_STUDIO_WSL_USER` and, if needed, `NB_STUDIO_WSL_EXE`. The per-call timeout defaults to 60 seconds and is limited to 5 minutes. WSL startup failures before `nb-studio` starts (`CreateProcessParseCommon`, `getpwnam(...) failed`, `getpwuid(...) failed`, `Wsl/Service/...`) are retried up to 3 serialized attempts with a 1 s delay; failures after `nb-studio` starts, timeouts and shell errors are returned without retry.

## Configuration

OpenCode v2 reads local MCP servers from `mcp.servers`. Add this entry to each runtime profile that should use the bridge:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "nocobase-studio": {
        "type": "local",
        "command": ["node", "/absolute/path/nocobase-studio-mcp/server.js"],
        "codemode": false
      }
    }
  }
}
```

Use the actual path to this repository's `nocobase-studio-mcp/server.js`. For OpenCode inside WSL/Linux, use its Linux path; for Windows OpenCode, use a Windows path.

Set `codemode` to `false` so OpenCode exposes the MCP tools directly. OpenCode otherwise enables Code Mode by default. This server registers **29 MCP tools**: `run`, 10 Studio operation and diagnostic tools, seven issue tools, five project memory tools, and six Knowledge tools. The `run` tool can invoke the much larger `nb-studio` command catalog, but CLI commands are not separate MCP tools.

The ChatGPT NocoBase connector is separate from this local OpenCode MCP. It can expose one `nocobase_run` wrapper and does not read this OpenCode configuration. In each target OpenCode profile, verify `opencode mcp list` reports `nocobase-studio connected`, then run the E2E below to check the actual `tools/list` response and live NocoBase operations.

## Build and run

```powershell
npm install
npm start
```

The server is self-contained: the only dependency is `@modelcontextprotocol/sdk`.

## Verification

```sh
npm test
npm run e2e
```

The E2E command starts this MCP over stdio, checks the live CLI docs and operations overview, reads a concise project task board and one issue's computed progress and run history, exercises transcript and runner diagnostics when visible, then checks `nb-studio` identity/project/memory reads and exercises memory CRUD against a temporary Git repository. It verifies the `studio_start_issue` tool is registered but does not call it against a live project, because that operation can start real agent work. It also creates a uniquely named temporary article in the project named `Legal AI First` by default, reads and edits it, then archives it and verifies it is no longer in the active list. Set `NB_STUDIO_E2E_PROJECT_NAME` to target a different project. The E2E does not edit the existing project documents; the archived fixture remains available under Show archived. It also submits two read-only MCP calls concurrently to verify WSL launch serialization and response pairing. The live checks require a signed-in profile with read access to identity, projects, issues, agents, runtimes and project-manager state. Knowledge CRUD additionally requires project Knowledge edit access.

For isolated MCP memory CRUD verification on a machine without the `nb-studio` executable, run `NB_STUDIO_E2E_MEMORY_ONLY=1 npm run e2e`. This skips only the live CLI calls; it still starts the actual stdio MCP server and runs all five memory operations against the temporary Git worktree.

## E2E status (2026-12-20)

- `--version` -> `nb-studio/1.0.0-beta.98 wsl-x64 node-v24.22.3`, exit 0.
- `whoami --json` -> authenticated profile, `Super Admin`.
- `access me --json` -> roles `contributor`, `owner`, superuser.
- `memory list --json` -> NocoBase CRM repository connected, 0 memories on its default branch at check time.
- `npm test` -> all 17 MCP tests passed, including memory CRUD, Knowledge command mapping, branch protection, stale-write rejection, concurrent edits and memory limits.
- Full `npm run e2e` -> exit 0 against the signed-in WSL `nb-studio` CLI; it checked version, identity, live Knowledge/project/memory/issue reads, memory CRUD in a temporary task branch, Knowledge article CRUD/archive and concurrent reads.
- Timeout handling: `timeout: 1` returns structured JSON with `signal: "SIGTERM"`.
- Two parallel `run` calls both return structured JSON. The MCP queues `wsl.exe` launches because concurrent WSL startups have intermittently failed; native Linux invocations remain concurrent.
- Project memory CRUD runs only in an isolated temporary task branch; the test removes its fixture after completion. The temporary Knowledge article was archived, leaving the two existing active CRM documents unchanged.
