// Postinstall patch for @masonator/coolify-mcp 3.10.2.
// Fixes upstream bugs found by the action E2E matrix:
//  1. id=0 rejected by truthiness checks (github_apps, teams, list_branches).
//  2. database_backups get_schedule/get_execution call GET routes absent in Coolify 4.7.10;
//     fall back to list responses.
//  3. coolify_url for deployments fails when /deployments/{uuid} omits application_uuid;
//     resolve the application by name when possible.
//  4. application:create_github against the public GitHub App returned an opaque HTTP 500;
//     validate the selected GitHub App and return an actionable error.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MARKER = '/* coolify-mcp-harness-patch:v1 */';

function resolveDistFile(relative) {
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', '@masonator', 'coolify-mcp');
  return path.join(packageRoot, 'dist', 'lib', relative);
}

function replaceOnce(content, search, replacement, label) {
  const first = content.indexOf(search);
  if (first === -1) throw new Error(`patch-upstream: pattern not found (${label})`);
  if (content.indexOf(search, first + search.length) !== -1) {
    throw new Error(`patch-upstream: pattern is not unique (${label})`);
  }
  return content.slice(0, first) + replacement + content.slice(first + search.length);
}

function patchServer() {
  const file = resolveDistFile('mcp-server.js');
  let content = fs.readFileSync(file, 'utf8');
  if (content.includes(MARKER)) return { file, status: 'already patched' };

  // 1. Allow id=0 (the public GitHub App and the root team both use id 0).
  const beforeIdChecks = (content.match(/if \(!id\)/g) || []).length;
  if (beforeIdChecks < 6) throw new Error(`patch-upstream: expected >=6 "if (!id)" checks, found ${beforeIdChecks}`);
  content = content.replaceAll('if (!id)', 'if (id === undefined || id === null)');
  content = replaceOnce(
    content,
    'if (!id || !args.owner || !args.repo)',
    'if (id === undefined || id === null || !args.owner || !args.repo)',
    'github_apps list_branches id=0',
  );

  // 2a. get_schedule fallback.
  content = replaceOnce(
    content,
    'return wrap(() => this.client.getDatabaseBackup(database_uuid, backup_uuid));',
    `return wrap(async () => {
                    try {
                        return await this.client.getDatabaseBackup(database_uuid, backup_uuid);
                    } catch (error) {
                        const backups = await this.client.listDatabaseBackups(database_uuid);
                        const found = (Array.isArray(backups) ? backups : []).find(
                            (b) => b && (b.uuid === backup_uuid || b.scheduled_backup_uuid === backup_uuid),
                        );
                        if (found) return found;
                        throw error;
                    }
                });`,
    'database_backups get_schedule fallback',
  );

  // 2b. get_execution fallback.
  content = replaceOnce(
    content,
    'const exec = await this.client.getBackupExecution(database_uuid, backup_uuid, execution_uuid);',
    `let exec;
                    try {
                        exec = await this.client.getBackupExecution(database_uuid, backup_uuid, execution_uuid);
                    } catch (error) {
                        const execs = await this.client.listBackupExecutions(database_uuid, backup_uuid);
                        const found = (Array.isArray(execs) ? execs : []).find(
                            (e) => e && (e.uuid === execution_uuid || e.execution_uuid === execution_uuid),
                        );
                        if (!found) throw error;
                        exec = found;
                    }`,
    'database_backups get_execution fallback',
  );

  // 4. create_github validation.
  content = replaceOnce(
    content,
    'return wrap(() => this.client.createApplicationPrivateGH({',
    `return wrap(async () => {
                    const ghApps = await this.client.listGitHubApps();
                    const selectedGh = (Array.isArray(ghApps) ? ghApps : []).find(
                        (a) => a && (a.uuid === args.github_app_uuid || String(a.id) === String(args.github_app_uuid)),
                    );
                    if (!selectedGh || selectedGh.is_public) {
                        throw new Error('create_github requires a private GitHub App installation; the selected github_app_uuid is the public GitHub App. Use create_public for public repositories.');
                    }
                    return this.client.createApplicationPrivateGH({`,
    'create_github private app validation',
  );
  content = replaceOnce(
    content,
    "                    }));\n                case 'create_key':",
    "                        });\n                    });\n                case 'create_key':",
    'create_github closing',
  );

  content = replaceOnce(
    content,
    'return wrap(() => this.client.listGitHubAppRepositories(id));',
    "return wrap(async () => { const ghApps = await this.client.listGitHubApps(); const ghApp = (Array.isArray(ghApps) ? ghApps : []).find((a) => a && (String(a.id) === String(id) || a.uuid === String(id))); if (!ghApp || ghApp.is_public) { throw new Error('GitHub App is public; repository and branch listing require a private GitHub App installation.'); } return this.client.listGitHubAppRepositories(id); });",
    'github_apps list_repos public app guard',
  );
  content = replaceOnce(
    content,
    'return wrap(() => this.client.listGitHubAppBranches(id, args.owner, args.repo));',
    "return wrap(async () => { const ghApps = await this.client.listGitHubApps(); const ghApp = (Array.isArray(ghApps) ? ghApps : []).find((a) => a && (String(a.id) === String(id) || a.uuid === String(id))); if (!ghApp || ghApp.is_public) { throw new Error('GitHub App is public; repository and branch listing require a private GitHub App installation.'); } return this.client.listGitHubAppBranches(id, args.owner, args.repo); });",
    'github_apps list_branches public app guard',
  );

  fs.writeFileSync(file, `${MARKER}\n${content}`);
  return { file, status: 'patched' };
}

function patchClient() {
  const file = resolveDistFile('coolify-client.js');
  let content = fs.readFileSync(file, 'utf8');
  if (content.includes(MARKER)) return { file, status: 'already patched' };

  // 3. Resolve application by name when the deployment payload omits application_uuid.
  const deploymentBlock =
    /if \(!deployment\.application_uuid\) \{[\s\S]*?const app = await this\.resourcePath\('application', deployment\.application_uuid\);/;
  const matches = content.match(new RegExp(deploymentBlock.source, 'g')) || [];
  if (matches.length !== 1) {
    throw new Error(`patch-upstream: expected 1 coolify_url deployment block, found ${matches.length}`);
  }
  content = content.replace(
    deploymentBlock,
    `let appUuid = deployment.application_uuid;
                if (!appUuid && deployment.application_name) {
                    const apps = await this.listApplications();
                    const appMatches = (Array.isArray(apps) ? apps : []).filter(
                        (a) => a && a.name === deployment.application_name,
                    );
                    if (appMatches.length === 1) appUuid = appMatches[0].uuid;
                }
                if (!appUuid) {
                    throw new Error(\`Deployment \${uuid} does not name its application.\`);
                }
                const app = await this.resourcePath('application', appUuid);`,
  );

  fs.writeFileSync(file, `${MARKER}\n${content}`);
  return { file, status: 'patched' };
}

const results = [patchServer(), patchClient()];
console.log(`patch-upstream: ${results.map((r) => `${path.basename(r.file)}=${r.status}`).join(', ')}`);
