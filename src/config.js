'use strict';

const fs = require('fs');
const path = require('path');

// Defaults. Every key can be overridden by <userData>/config.json, by an
// environment variable (see ENV_MAP) or by a command-line flag (see ARG_MAP).
const DEFAULTS = {
  // Where Penpot lives. The last visited Penpot URL is restored on start-up.
  penpotUrl: 'https://design.penpot.app/',
  // Additional Penpot origins the app should trust for redirects / navigation.
  penpotAllowedOrigins: [],
  // Named addresses of one Penpot instance ("name=url"), switchable from the
  // Awaker → Penpot Host menu. The first one is the default.
  penpotHosts: [],
  // Optional Penpot workspace/doc locations to open on startup.
  startupDocs: [],

  // Penpot MCP plugin (https://github.com/penpot/penpot-mcp).
  mcpPluginManifestUrl: 'http://localhost:4400/manifest.json',
  // WebSocket the plugin uses to talk to the MCP server. Sockets on this port
  // identify the MCP link; the port is also probed to see if the server is up.
  mcpWebSocketUrl: 'ws://localhost:4402',
  // Re-open the plugin automatically when it is gone after a reload.
  autoOpenPlugin: true,
  // Click "Connect to MCP server" in the plugin UI automatically.
  autoConnectPlugin: true,

  // How often the page is probed, and how long a probe may take.
  heartbeatIntervalMs: 15_000,
  heartbeatTimeoutMs: 10_000,
  // Consecutive failed probes before the page is reloaded.
  maxMissedHeartbeats: 3,
  // If the page's own 1s timer stalls for this long, the page was frozen.
  frozenThresholdMs: 45_000,
  // How long the MCP socket may stay down before recovery kicks in.
  mcpGraceMs: 20_000,
  // "unresponsive" renderer -> kill + reload after this long.
  unresponsiveTimeoutMs: 30_000,

  // Reload back-off (to avoid reload loops when e.g. the network is down).
  minReloadIntervalMs: 30_000,
  maxReloadBackoffMs: 10 * 60_000,

  // Keep the screen on too (not only the app). Off by default.
  preventDisplaySleep: false,
};

const ENV_MAP = {
  PENPOT_URL: 'penpotUrl',
  PENPOT_ALLOWED_ORIGINS: 'penpotAllowedOrigins',
  PENPOT_HOSTS: 'penpotHosts',
  PENPOT_STARTUP_DOCS: 'startupDocs',
  MCP_PLUGIN_MANIFEST_URL: 'mcpPluginManifestUrl',
  MCP_WEBSOCKET_URL: 'mcpWebSocketUrl',
  AUTO_OPEN_PLUGIN: 'autoOpenPlugin',
  AUTO_CONNECT_PLUGIN: 'autoConnectPlugin',
  PREVENT_DISPLAY_SLEEP: 'preventDisplaySleep',
};

const ARG_MAP = {
  url: 'penpotUrl',
};

// Accept "localhost:9001" as well as full URLs; local hosts default to http.
function normalizeUrl(value) {
  let url = String(value).trim();
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(url)) {
    const local = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(url);
    url = `${local ? 'http' : 'https'}://${url}`;
  }
  return new URL(url).href;
}

// Reads "--name value" and "--name=value" flags listed in ARG_MAP.
function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i++) {
    const match = /^--([\w-]+)(?:=(.*))?$/.exec(argv[i]);
    if (!match || !(match[1] in ARG_MAP)) continue;
    const value = match[2] !== undefined ? match[2] : argv[++i];
    if (value === undefined) throw new Error(`missing value for --${match[1]}`);
    result[ARG_MAP[match[1]]] = value;
  }
  return result;
}

function coerce(value, like) {
  if (Array.isArray(like)) return String(value).split(',').map((item) => item.trim()).filter(Boolean);
  if (typeof like === 'boolean') return /^(1|true|yes|on)$/i.test(String(value));
  if (typeof like === 'number') return Number(value);
  return value;
}

function normalizeOrigin(value) {
  return new URL(normalizeUrl(value)).origin;
}

function splitList(value) {
  return Array.isArray(value)
    ? value
    : String(value).split(',').map((item) => item.trim()).filter(Boolean);
}

// "vpn=http://host:9001/" or { name, url } -> { name, url, origin }.
function parseHosts(value) {
  const hosts = [];
  for (const item of splitList(value || [])) {
    let name;
    let url;
    if (item && typeof item === 'object') {
      ({ name, url } = item);
    } else {
      const match = /^([^=]+)=(.+)$/.exec(String(item));
      if (!match) throw new Error(`invalid penpotHosts entry "${item}", expected name=url`);
      [, name, url] = match;
    }
    name = String(name || '').trim();
    if (!name || !url) throw new Error(`invalid penpotHosts entry ${JSON.stringify(item)}`);
    if (hosts.some((host) => host.name === name)) throw new Error(`duplicate penpotHosts name "${name}"`);
    const href = normalizeUrl(url);
    hosts.push({ name, url: href, origin: new URL(href).origin });
  }
  return hosts;
}

// A build can bake in its own Penpot URL via package.json "penpotUrl"
// (see the dist:local script); config.json, env and flags still win.
function buildDefaults() {
  try {
    const {
      penpotUrl,
      penpotAllowedOrigins,
      penpotHosts,
      startupDocs,
      mcpPluginManifestUrl,
      mcpWebSocketUrl,
    } = require('../package.json');
    const config = {};
    if (penpotUrl) config.penpotUrl = penpotUrl;
    if (penpotAllowedOrigins !== undefined) {
      config.penpotAllowedOrigins = Array.isArray(penpotAllowedOrigins)
        ? penpotAllowedOrigins
        : String(penpotAllowedOrigins).split(',').map((item) => item.trim()).filter(Boolean);
    }
    if (penpotHosts !== undefined) config.penpotHosts = splitList(penpotHosts);
    if (startupDocs !== undefined) {
      config.startupDocs = Array.isArray(startupDocs)
        ? startupDocs
        : String(startupDocs).split(',').map((item) => item.trim()).filter(Boolean);
    }
    if (mcpPluginManifestUrl) config.mcpPluginManifestUrl = mcpPluginManifestUrl;
    if (mcpWebSocketUrl) config.mcpWebSocketUrl = mcpWebSocketUrl;
    return config;
  } catch (_) {
    return {};
  }
}

function loadConfig(configFile, argv = process.argv.slice(1), fallbackFiles = []) {
  const config = { ...DEFAULTS, ...buildDefaults() };
  let loadedFile = null;
  for (const file of [configFile, ...fallbackFiles]) {
    try {
      Object.assign(config, JSON.parse(fs.readFileSync(file, 'utf8')));
      loadedFile = file;
      break;
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`[awaker] ignoring invalid ${file}:`, err.message);
    }
  }
  for (const [env, key] of Object.entries(ENV_MAP)) {
    if (process.env[env] !== undefined) config[key] = coerce(process.env[env], DEFAULTS[key]);
  }
  const args = parseArgs(argv);
  Object.assign(config, args);
  // An explicit --url pins the address and turns host switching off.
  config.urlFromArgs = 'penpotUrl' in args;
  config.penpotHosts = parseHosts(config.penpotHosts);
  config.penpotUrl = normalizeUrl(config.penpotUrl);
  config.penpotAllowedOrigins = [
    ...new Set([
      normalizeOrigin(config.penpotUrl),
      ...config.penpotHosts.map((host) => host.origin),
      ...(Array.isArray(config.penpotAllowedOrigins) ? config.penpotAllowedOrigins : [])
        .map(normalizeOrigin),
    ]),
  ];
  config.startupDocs = (Array.isArray(config.startupDocs) ? config.startupDocs : [])
    .map((item) => String(item).trim())
    .filter(Boolean);
  config.configFile = loadedFile || configFile;
  return config;
}

module.exports = { loadConfig, DEFAULTS };
