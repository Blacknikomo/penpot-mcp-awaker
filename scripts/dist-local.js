'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..');
const localEnvFile = path.join(repoRoot, '.env');

function unquote(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith('\'') && trimmed.endsWith('\''))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function readLocalConfig() {
  try {
    const values = {};
    const lines = fs.readFileSync(localEnvFile, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (!match) continue;
      values[match[1]] = unquote(match[2]);
    }
    return values;
  } catch (err) {
    if (err.code === 'ENOENT') {
      throw new Error(`missing ${path.basename(localEnvFile)}; create it locally before running dist:local`);
    }
    throw new Error(`invalid ${path.basename(localEnvFile)}: ${err.message}`);
  }
}

function requireString(value, key) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`expected non-empty string for ${key}`);
  }
  return value.trim();
}

function requireOrigins(value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error('expected comma-separated PENPOT_ALLOWED_ORIGINS');
  }
  return value.split(',').map((item, index) => requireString(item, `PENPOT_ALLOWED_ORIGINS[${index}]`));
}

function requireHosts(value) {
  const hosts = value.split(',').map((item) => item.trim()).filter(Boolean);
  hosts.forEach((item, index) => {
    if (!/^[^=]+=.+$/.test(item)) throw new Error(`expected name=url for PENPOT_HOSTS[${index}]`);
  });
  if (hosts.length === 0) throw new Error('expected comma-separated name=url pairs in PENPOT_HOSTS');
  return hosts;
}

function main() {
  const localConfig = readLocalConfig();
  const penpotHosts = localConfig.PENPOT_HOSTS
    ? requireHosts(localConfig.PENPOT_HOSTS)
    : [];
  // With PENPOT_HOSTS the first host is the default address; the app trusts
  // every listed host, so PENPOT_URL and PENPOT_ALLOWED_ORIGINS become optional.
  const penpotUrl = penpotHosts.length && !localConfig.PENPOT_URL
    ? penpotHosts[0].slice(penpotHosts[0].indexOf('=') + 1)
    : requireString(localConfig.PENPOT_URL, 'PENPOT_URL');
  const penpotAllowedOrigins = penpotHosts.length && !localConfig.PENPOT_ALLOWED_ORIGINS
    ? []
    : requireOrigins(localConfig.PENPOT_ALLOWED_ORIGINS);
  const args = [
    '--mac',
    '--arm64',
    `-c.extraMetadata.penpotUrl=${penpotUrl}`,
    `-c.extraMetadata.penpotAllowedOrigins=${penpotAllowedOrigins.join(',')}`,
  ];
  if (penpotHosts.length) args.push(`-c.extraMetadata.penpotHosts=${penpotHosts.join(',')}`);
  if (localConfig.PENPOT_STARTUP_DOCS) {
    args.push(`-c.extraMetadata.startupDocs=${requireString(localConfig.PENPOT_STARTUP_DOCS, 'PENPOT_STARTUP_DOCS')}`);
  }

  if (localConfig.MCP_PLUGIN_MANIFEST_URL) {
    args.push(`-c.extraMetadata.mcpPluginManifestUrl=${requireString(localConfig.MCP_PLUGIN_MANIFEST_URL, 'MCP_PLUGIN_MANIFEST_URL')}`);
  }
  if (localConfig.MCP_WEBSOCKET_URL) {
    args.push(`-c.extraMetadata.mcpWebSocketUrl=${requireString(localConfig.MCP_WEBSOCKET_URL, 'MCP_WEBSOCKET_URL')}`);
  }

  const result = spawnSync(path.join(repoRoot, 'node_modules', '.bin', 'electron-builder'), args, {
    cwd: repoRoot,
    stdio: 'inherit',
  });

  if (result.error) throw result.error;
  process.exit(result.status ?? 1);
}

try {
  main();
} catch (err) {
  console.error(`[dist:local] ${err.message}`);
  process.exit(1);
}
