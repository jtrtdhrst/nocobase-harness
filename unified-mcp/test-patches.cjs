'use strict';

// Guards the postinstall patch for @masonator/coolify-mcp 3.10.2.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const pkgDir = path.join(__dirname, 'node_modules', '@masonator', 'coolify-mcp');
const server = fs.readFileSync(path.join(pkgDir, 'dist', 'lib', 'mcp-server.js'), 'utf8');
const client = fs.readFileSync(path.join(pkgDir, 'dist', 'lib', 'coolify-client.js'), 'utf8');

assert.match(server, /coolify-mcp-harness-patch:v1/);
assert.match(client, /coolify-mcp-harness-patch:v1/);

// id=0 must be accepted.
assert.doesNotMatch(server, /if \(!id\)/);
assert.match(server, /if \(id === undefined \|\| id === null\)/);
assert.match(server, /if \(id === undefined \|\| id === null \|\| !args\.owner \|\| !args\.repo\)/);

// Backup lookups fall back to list responses on Coolify 4.7.10 (no single-GET routes).
assert.match(server, /listDatabaseBackups\(database_uuid\)/);
assert.match(server, /listBackupExecutions\(database_uuid, backup_uuid\)/);

// coolify_url deployment resolves the application by name when application_uuid is absent.
assert.match(client, /let appUuid = deployment\.application_uuid;/);
assert.match(client, /a\.name === deployment\.application_name/);

// create_github rejects the public GitHub App with an actionable error.
assert.match(server, /create_github requires a private GitHub App installation/);
assert.match(server, /Use create_public for public repositories\./);

assert.match(server, /GitHub App is public; repository and branch listing require a private GitHub App installation\./);
assert.match(server, /const ghApps = await this\.client\.listGitHubApps\(\);/);
assert.match(server, /return this\.client\.listGitHubAppRepositories\(id\);/);
assert.match(server, /return this\.client\.listGitHubAppBranches\(id, args\.owner, args\.repo\);/);

console.log('E2E PASS — upstream patches verified in installed coolify-mcp 3.10.2');
