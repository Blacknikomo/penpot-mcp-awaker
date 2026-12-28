'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const {
  app, BrowserWindow, Menu, dialog, powerMonitor, powerSaveBlocker, session, shell,
} = require('electron');
const { loadConfig } = require('./config');

// Keep data (login session, config, log) in the same folder whether running
// from source or as the packaged "Penpot Awaker.app".
app.setPath('userData', path.join(app.getPath('appData'), 'penpot-electron-awaker'));

// --- Chromium switches: never throttle or freeze a hidden/occluded window ----
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-features', [
  'CalculateNativeWinOcclusion',
  'IntensiveWakeUpThrottling',
  'BackForwardCache',
].join(','));

// Plain-http Penpot hosts other than loopback are not "secure contexts", so
// Chromium hides crypto.subtle there and the built-in MCP plugin cannot finish
// its handshake. Treat the configured Penpot hosts as secure.
function insecurePenpotOrigins() {
  const origins = new Set();
  for (const value of [config.penpotUrl, ...config.penpotAllowedOrigins, ...config.penpotHosts.map((h) => h.url)]) {
    try {
      const u = new URL(value);
      if (u.protocol === 'http:' && !/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(u.hostname)) origins.add(u.origin);
    } catch (_) {}
  }
  return [...origins];
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

function getAppConfigFile() {
  if (app.isPackaged) {
    const bundleRoot = path.dirname(path.dirname(path.dirname(process.execPath)));
    return path.join(bundleRoot, 'config.json');
  }
  return path.join(path.resolve(__dirname, '..'), 'config.json');
}

function isTrustedPenpotOrigin(origin) {
  return penpotOrigins.has(origin);
}

function isTrustedPenpotUrl(url) {
  try {
    return isTrustedPenpotOrigin(new URL(url).origin);
  } catch (_) {
    return false;
  }
}

function isPenpotConfigScriptUrl(url) {
  try {
    const u = new URL(url);
    return isTrustedPenpotOrigin(u.origin) && u.pathname === '/js/config.js';
  } catch (_) {
    return false;
  }
}

const config = loadConfig(
  getAppConfigFile(),
  process.argv.slice(1),
  [path.join(app.getPath('userData'), 'config.json')],
);
const penpotOrigins = new Set(config.penpotAllowedOrigins);
const secureOverrides = insecurePenpotOrigins();
if (secureOverrides.length) {
  app.commandLine.appendSwitch('unsafely-treat-insecure-origin-as-secure', secureOverrides.join(','));
}
const pluginOrigin = new URL(config.mcpPluginManifestUrl).origin;
const mcpSocket = new URL(config.mcpWebSocketUrl);
const stateFile = path.join(app.getPath('userData'), 'state.json');
const logFile = path.join(app.getPath('userData'), 'awaker.log');
const windowControllers = new Set();
const tabbingIdentifier = 'penpot-awaker-documents';

// --- persisted state (last visited URL, chosen Penpot host) -------------------

function readState() {
  try {
    const value = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return value && typeof value === 'object' ? value : {};
  } catch (_) {
    return {};
  }
}

function writeState(patch) {
  try {
    fs.writeFileSync(stateFile, JSON.stringify({ ...readState(), ...patch }, null, 2));
  } catch (err) {
    log('could not save state:', err.message);
  }
}

// --- Penpot host (one instance reachable under several names) -----------------
//
// Penpot keeps the login per host name, and the server builds export download
// links from its own public URI. Mixing names in one session therefore breaks
// things, so every Penpot URL is moved onto the one active host.

const hostSwitching = config.penpotHosts.length > 1 && !config.urlFromArgs;
let activeHost = null;
let serverPublicOrigin = null;

function findHost(name) {
  return config.penpotHosts.find((host) => host.name === name) || null;
}

function applyActiveHost(host) {
  activeHost = host;
  config.penpotUrl = host.url;
}

if (config.penpotHosts.length && !config.urlFromArgs) {
  applyActiveHost(findHost(readState().host) || config.penpotHosts[0]);
}

function activeOrigin() {
  return new URL(config.penpotUrl).origin;
}

// Moves a URL of any known Penpot host onto the active host; other URLs pass.
function toActiveUrl(url) {
  if (!activeHost) return url;
  try {
    const u = new URL(url);
    const target = new URL(config.penpotUrl);
    if (u.origin === target.origin) return url;
    if (!config.penpotHosts.some((host) => host.origin === u.origin)) return url;
    u.protocol = target.protocol;
    u.host = target.host;
    return u.href;
  } catch (_) {
    return url;
  }
}

// --- logging ------------------------------------------------------------------

function log(...args) {
  const line = `${new Date().toISOString()} ${args.join(' ')}`;
  console.log(line);
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 5 * 1024 * 1024) fs.truncateSync(logFile, 0);
    fs.appendFileSync(logFile, line + '\n');
  } catch (_) {}
}

function readSavedUrl() {
  const { lastUrl } = readState();
  if (lastUrl && isTrustedPenpotUrl(lastUrl)) return toActiveUrl(lastUrl);
  return config.penpotUrl;
}

let saveTimer = null;
function rememberUrl(url) {
  try {
    if (!isTrustedPenpotUrl(url)) return;
  } catch (_) {
    return;
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => writeState({ lastUrl: url }), 1000);
}

// --- helpers ------------------------------------------------------------------

function buildInitialState() {
  return {
    autoRecoverMcp: config.autoOpenPlugin || config.autoConnectPlugin,
    missedHeartbeats: 0,
    checking: false,
    loadStartedAt: 0,
    ignoreGapUntil: 0,
    lastReloadAt: 0,
    reloadBackoffMs: config.minReloadIntervalMs,
    pendingReload: null,
    unresponsiveTimer: null,
    lastStatus: null,
    heartbeatTimer: null,
    mcp: {
      connected: false,
      pluginOpen: false,
      everConnected: false,
      downSince: 0,
      lastActionAt: 0,
      failedActions: 0,
      serverUp: null,
    },
  };
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function isOnWorkspace(href) {
  return typeof href === 'string' && isTrustedPenpotUrl(href) && href.includes('workspace');
}

function isMcpSocket(url) {
  try {
    const u = new URL(url);
    const loopback = /^(localhost|127\.0\.0\.1|\[::1\])$/;
    const sameHost = u.hostname === mcpSocket.hostname
      || (loopback.test(u.hostname) && loopback.test(mcpSocket.hostname));
    return sameHost && u.port === mcpSocket.port;
  } catch (_) {
    return false;
  }
}

function isMcpServerUp() {
  return new Promise((resolve) => {
    const socket = net.connect({ host: mcpSocket.hostname, port: Number(mcpSocket.port) || 80 });
    const done = (up) => { socket.destroy(); resolve(up); };
    socket.setTimeout(2000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

function getFocusedController() {
  const focusedWindow = BrowserWindow.getFocusedWindow();
  if (focusedWindow && focusedWindow.__awakerController) return focusedWindow.__awakerController;
  return windowControllers.values().next().value || null;
}

function getTabHostController() {
  return windowControllers.values().next().value || null;
}

function parseDocumentArgs(argv) {
  const docs = [];
  for (let i = 0; i < argv.length; i++) {
    const match = /^--doc(?:=(.*))?$/.exec(argv[i]);
    if (!match) continue;
    const value = match[1] !== undefined ? match[1] : argv[++i];
    if (value !== undefined) docs.push(value);
  }
  return docs;
}

function resolveDocumentUrl(value) {
  const raw = String(value).trim();
  if (!raw) return null;
  try {
    return toActiveUrl(new URL(raw).href);
  } catch (_) {}

  if (raw.startsWith('/')) return new URL(raw, config.penpotUrl).href;

  const base = new URL(config.penpotUrl);
  const url = new URL('/', base.origin);
  url.search = raw.startsWith('?') ? raw : `?${raw}`;
  return url.href;
}

const requestedLaunchUrls = parseDocumentArgs(process.argv.slice(1))
  .map(resolveDocumentUrl)
  .filter(Boolean);
const defaultLaunchUrls = (Array.isArray(config.startupDocs) ? config.startupDocs : [])
  .map(resolveDocumentUrl)
  .filter(Boolean);

async function probe(frame) {
  try {
    return await withTimeout(
      frame.executeJavaScript('window.__awaker ? window.__awaker.status() : null'),
      config.heartbeatTimeoutMs,
    );
  } catch (_) {
    return undefined; // frame gone or navigating
  }
}

// --- window -------------------------------------------------------------------

function isTrustedOrigin(url) {
  try {
    const { origin } = new URL(url);
    return isTrustedPenpotOrigin(origin) || origin === pluginOrigin;
  } catch (_) {
    return false;
  }
}

// The server's own public URI decides which host export downloads work on.
function noteServerPublicUri(value) {
  let origin = null;
  try {
    origin = new URL(value).origin;
  } catch (_) {
    return;
  }
  if (origin === serverPublicOrigin) return;
  serverPublicOrigin = origin;
  log(`penpot public URI: ${origin}`);
  buildMenu();
}

function installPenpotConfigRewrite(ses) {
  if (ses.__penpotConfigRewriteInstalled) return;
  ses.__penpotConfigRewriteInstalled = true;
  for (const scheme of ['http', 'https']) {
    ses.protocol.handle(scheme, async (request) => {
      const upstream = await ses.fetch(request, { bypassCustomProtocolHandlers: true });
      if (!isPenpotConfigScriptUrl(request.url)) return upstream;

      try {
        const requestOrigin = new URL(request.url).origin;
        const source = await upstream.text();
        const match = /var penpotPublicURI = "([^"]*)";/.exec(source);
        if (match) noteServerPublicUri(match[1]);
        const rewritten = source.replace(
          /var penpotPublicURI = "[^"]*";/g,
          `var penpotPublicURI = ${JSON.stringify(requestOrigin)};`,
        );
        const headers = new Headers(upstream.headers);
        headers.delete('content-length');
        return new Response(rewritten, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers,
        });
      } catch (err) {
        log(`could not rewrite penpot config for ${request.url}: ${err.message}`);
        return upstream;
      }
    });
  }
}

function createWindow(initialUrl, { persistState = true, tabHost = null } = {}) {
  const ses = session.fromPartition('persist:penpot');
  installPenpotConfigRewrite(ses);
  ses.setPermissionRequestHandler((_wc, _permission, callback, details) => {
    callback(isTrustedOrigin(details.requestingUrl || ''));
  });
  ses.setPermissionCheckHandler((_wc, _permission, requestingOrigin) => isTrustedOrigin(requestingOrigin));

  const state = buildInitialState();
  let pageTitle = 'Penpot';
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    show: !tabHost,
    title: pageTitle,
    backgroundColor: '#18181a',
    ...(process.platform === 'darwin' ? { tabbingIdentifier } : {}),
    webPreferences: {
      session: ses,
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: true, // run the preload in plugin iframes too
      backgroundThrottling: false,
      spellcheck: false,
    },
  });

  const controller = {
    win,
    state,
    pluginFrames() {
      if (!win || win.isDestroyed()) return [];
      const main = win.webContents.mainFrame;
      return main.framesInSubtree.filter((f) => f !== main && !f.detached && f.origin === pluginOrigin);
    },
    updateTitle() {
      if (!win || win.isDestroyed()) return;
      let mcp = '';
      if (state.mcp.connected) mcp = ' — MCP ● connected';
      else if (state.mcp.pluginOpen || state.mcp.everConnected) mcp = ' — MCP ○ disconnected';
      win.setTitle(`${pageTitle}${mcp}`);
    },
    reloadPage(reason, { kill = false } = {}) {
      if (!win || win.isDestroyed()) return;
      const now = Date.now();
      const earliest = state.lastReloadAt + state.reloadBackoffMs;
      if (now < earliest) {
        if (!state.pendingReload) {
          log(`reload requested (${reason}); waiting ${Math.round((earliest - now) / 1000)}s (back-off)`);
          state.pendingReload = setTimeout(() => {
            state.pendingReload = null;
            controller.reloadPage(reason, { kill });
          }, earliest - now);
        }
        return;
      }

      clearTimeout(state.pendingReload);
      state.pendingReload = null;
      state.lastReloadAt = now;
      state.reloadBackoffMs = Math.min(state.reloadBackoffMs * 2, config.maxReloadBackoffMs);
      state.missedHeartbeats = 0;
      state.mcp.failedActions = 0;
      state.mcp.downSince = 0;
      log(`RELOAD: ${reason}`);

      const wc = win.webContents;
      if (kill) {
        try { wc.forcefullyCrashRenderer(); } catch (_) {}
      }
      const fallbackUrl = toActiveUrl(initialUrl || readSavedUrl());
      const url = toActiveUrl(wc.getURL() || fallbackUrl);
      if (kill || !isTrustedPenpotUrl(url) || url !== wc.getURL()) {
        wc.loadURL(isTrustedPenpotUrl(url) ? url : fallbackUrl);
      } else wc.reload();
    },
    async openPlugin() {
      const code = `(() => {
        const load = globalThis['ɵloadPluginByUrl'];
        if (typeof load !== 'function') return 'no-plugin-api';
        load(${JSON.stringify(config.mcpPluginManifestUrl)});
        return 'ok';
      })()`;
      try {
        return await withTimeout(win.webContents.mainFrame.executeJavaScript(code, true), 5000);
      } catch (err) {
        return `error: ${err.message}`;
      }
    },
    async clickConnect(frame) {
      const code = `(() => {
        const label = (el) => (el.textContent || el.value || el.getAttribute('aria-label') || '').trim();
        const candidates = [...document.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"]')];
        const btn = candidates.find((el) => !el.disabled && /connect/i.test(label(el)) && !/disconnect/i.test(label(el)));
        if (!btn) return 'no-connect-button';
        btn.click();
        return 'clicked "' + label(btn) + '"';
      })()`;
      try {
        return await withTimeout(frame.executeJavaScript(code, true), 5000);
      } catch (err) {
        return `error: ${err.message}`;
      }
    },
    async superviseMcp(mainStatus, pluginStatuses) {
      const mcp = state.mcp;
      const sockets = [mainStatus, ...pluginStatuses].flatMap((s) => (s ? s.sockets : []));
      const connected = sockets.some((s) => isMcpSocket(s.url) && s.readyState === 1);
      mcp.pluginOpen = pluginStatuses.length > 0;

      if (connected !== mcp.connected) log(`MCP plugin ${connected ? 'connected' : 'disconnected'}`);
      mcp.connected = connected;

      const now = Date.now();
      if (connected) {
        mcp.everConnected = true;
        mcp.downSince = 0;
        mcp.failedActions = 0;
        return;
      }
      if (!state.autoRecoverMcp || !isOnWorkspace(mainStatus.href)) {
        mcp.downSince = 0;
        return;
      }
      if (!mcp.downSince) mcp.downSince = now;
      if (now - mcp.downSince < config.mcpGraceMs) return;
      if (now - mcp.lastActionAt < 2 * config.heartbeatIntervalMs) return;

      const serverUp = await isMcpServerUp();
      if (serverUp !== mcp.serverUp) {
        log(`MCP server at ${mcpSocket.host} is ${serverUp ? 'up' : 'down'}`);
        mcp.serverUp = serverUp;
      }
      if (!serverUp) return; // nothing to connect to; don't churn the page

      mcp.lastActionAt = now;
      if (mcp.failedActions >= 6) {
        controller.reloadPage('MCP plugin could not reconnect');
        return;
      }
      mcp.failedActions += 1;

      const frames = controller.pluginFrames();
      if (frames.length === 0) {
        if (config.autoOpenPlugin) log(`opening MCP plugin: ${await controller.openPlugin()}`);
        else mcp.failedActions = 0;
      } else if (config.autoConnectPlugin) {
        for (const frame of frames) log(`MCP plugin connect: ${await controller.clickConnect(frame)}`);
      } else {
        controller.reloadPage('MCP plugin disconnected');
      }
    },
    async heartbeat() {
      if (!win || win.isDestroyed() || state.checking) return;
      const wc = win.webContents;
      if (wc.isCrashed()) {
        controller.reloadPage('renderer crashed', { kill: true });
        return;
      }
      if (wc.isLoading()) {
        if (state.loadStartedAt && Date.now() - state.loadStartedAt > 120_000) controller.reloadPage('page stuck loading');
        return;
      }

      state.checking = true;
      try {
        const status = await probe(wc.mainFrame);
        if (!status) {
          state.missedHeartbeats += 1;
          log(`heartbeat missed (${state.missedHeartbeats}/${config.maxMissedHeartbeats})`);
          if (state.missedHeartbeats >= config.maxMissedHeartbeats) controller.reloadPage('page not responding', { kill: true });
          return;
        }
        state.missedHeartbeats = 0;
        state.lastStatus = status;

        if (status.maxGap > config.frozenThresholdMs && Date.now() > state.ignoreGapUntil) {
          controller.reloadPage(`page was frozen for ${Math.round(status.maxGap / 1000)}s`);
          return;
        }
        if (Date.now() - state.lastReloadAt > 5 * 60_000) state.reloadBackoffMs = config.minReloadIntervalMs;

        const pluginStatuses = (await Promise.all(controller.pluginFrames().map(probe))).filter(Boolean);
        await controller.superviseMcp(status, pluginStatuses);
      } finally {
        state.checking = false;
        controller.updateTitle();
      }
    },
  };

  win.__awakerController = controller;
  windowControllers.add(controller);

  const wc = win.webContents;
  wc.setBackgroundThrottling(false);

  if (tabHost && process.platform === 'darwin' && tabHost.win && !tabHost.win.isDestroyed()) {
    tabHost.win.addTabbedWindow(win);
    win.show();
  }

  wc.setWindowOpenHandler(({ url }) => {
    if (isTrustedPenpotUrl(url)) wc.loadURL(toActiveUrl(url));
    else if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('page-title-updated', (event, title) => {
    event.preventDefault();
    pageTitle = title || 'Penpot';
    controller.updateTitle();
  });

  wc.on('will-navigate', (event, url) => {
    const target = toActiveUrl(url);
    if (target === url) return;
    event.preventDefault();
    wc.loadURL(target);
  });
  wc.on('did-start-loading', () => { state.loadStartedAt = Date.now(); });
  wc.on('did-stop-loading', () => { state.loadStartedAt = 0; });
  wc.on('did-navigate', (_e, url) => { if (persistState) rememberUrl(url); });
  wc.on('did-navigate-in-page', (_e, url, isMainFrame) => {
    if (isMainFrame && persistState) rememberUrl(url);
  });
  wc.on('did-fail-load', (_e, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3: aborted (e.g. replaced by another navigation)
    log(`load failed: ${code} ${description} (${url})`);
    controller.reloadPage(`load failed: ${description}`);
  });
  wc.on('render-process-gone', (_e, details) => {
    log(`renderer gone: ${details.reason} (exit ${details.exitCode})`);
    if (details.reason !== 'clean-exit') setTimeout(() => controller.reloadPage(`renderer ${details.reason}`), 1000);
  });
  wc.on('unresponsive', () => {
    log('renderer unresponsive');
    clearTimeout(state.unresponsiveTimer);
    state.unresponsiveTimer = setTimeout(() => controller.reloadPage('renderer unresponsive', { kill: true }), config.unresponsiveTimeoutMs);
  });
  wc.on('responsive', () => {
    log('renderer responsive again');
    clearTimeout(state.unresponsiveTimer);
  });

  win.on('closed', () => {
    clearTimeout(state.pendingReload);
    clearTimeout(state.unresponsiveTimer);
    clearInterval(state.heartbeatTimer);
    windowControllers.delete(controller);
  });

  wc.loadURL(toActiveUrl(initialUrl || readSavedUrl()));
  state.heartbeatTimer = setInterval(() => controller.heartbeat(), config.heartbeatIntervalMs);
  return controller;
}

function openDocumentWindows(urls, { persistFirst = true } = {}) {
  const controllers = [];
  let tabHost = getTabHostController();
  urls.forEach((url, index) => {
    const controller = createWindow(url, {
      persistState: persistFirst && index === 0,
      tabHost: process.platform === 'darwin' ? tabHost : null,
    });
    controllers.push(controller);
    if (!tabHost) tabHost = controller;
  });
  return controllers;
}

function showStatus(controller = getFocusedController()) {
  if (!controller || !controller.win || controller.win.isDestroyed()) return;
  const { state, win } = controller;
  const s = state.lastStatus;
  const lines = [
    `Page: ${s ? s.href : 'n/a'}`,
    `Last heartbeat: ${s ? new Date(s.now).toLocaleTimeString() : 'n/a'}`,
    `Missed heartbeats: ${state.missedHeartbeats}`,
    `Last reload: ${state.lastReloadAt ? new Date(state.lastReloadAt).toLocaleString() : 'never'}`,
    '',
    `MCP plugin open: ${state.mcp.pluginOpen}`,
    `MCP connected: ${state.mcp.connected}`,
    `MCP server reachable: ${state.mcp.serverUp === null ? 'not checked yet' : state.mcp.serverUp}`,
    `Auto-recover MCP: ${state.autoRecoverMcp}`,
    '',
    `Penpot host: ${activeHost ? `${activeHost.name} (${activeHost.origin})` : activeOrigin()}`,
    `Server public URI: ${serverPublicOrigin || 'not seen yet'}`,
    `Config: ${config.configFile}`,
    `Log: ${logFile}`,
  ];
  dialog.showMessageBox(win, { type: 'info', message: 'Penpot Awaker status', detail: lines.join('\n') });
}

function switchHost(name) {
  const host = findHost(name);
  if (!host || host === activeHost) return;
  applyActiveHost(host);
  writeState({ host: host.name });
  log(`penpot host: ${host.name} (${host.origin})`);
  for (const controller of windowControllers) {
    const { win } = controller;
    if (!win || win.isDestroyed()) continue;
    const current = win.webContents.getURL();
    controller.state.lastReloadAt = 0;
    win.webContents.loadURL(isTrustedPenpotUrl(current) ? toActiveUrl(current) : config.penpotUrl);
  }
  buildMenu();
}

function hostMenuLabel(host) {
  const label = `${host.name} — ${new URL(host.url).host}`;
  if (serverPublicOrigin && host.origin !== serverPublicOrigin) return `${label} (export unavailable)`;
  return label;
}

function hostMenu() {
  if (!hostSwitching) return [];
  return [{
    label: 'Penpot Host',
    submenu: config.penpotHosts.map((host) => ({
      label: hostMenuLabel(host),
      type: 'radio',
      checked: host === activeHost,
      click: () => switchHost(host.name),
    })),
  }, { type: 'separator' }];
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    {
      label: 'Awaker',
      submenu: [
        { label: 'Status…', click: () => showStatus() },
        { type: 'separator' },
        ...hostMenu(),
        {
          label: 'Reload Penpot Now',
          click: () => {
            const controller = getFocusedController();
            if (!controller) return;
            controller.state.lastReloadAt = 0;
            controller.reloadPage('manual');
          },
        },
        {
          label: 'Open MCP Plugin',
          click: async () => {
            const controller = getFocusedController();
            if (!controller) return;
            log(`opening MCP plugin: ${await controller.openPlugin()}`);
          },
        },
        {
          label: 'Connect MCP Plugin',
          click: async () => {
            const controller = getFocusedController();
            if (!controller) return;
            for (const frame of controller.pluginFrames()) {
              log(`MCP plugin connect: ${await controller.clickConnect(frame)}`);
            }
          },
        },
        {
          label: 'Auto-recover MCP Plugin',
          type: 'checkbox',
          checked: config.autoOpenPlugin || config.autoConnectPlugin,
          click: (item) => {
            const controller = getFocusedController();
            if (!controller) return;
            controller.state.autoRecoverMcp = item.checked;
            log(`auto-recover MCP: ${item.checked}`);
          },
        },
        { type: 'separator' },
        { label: 'Open Log File', click: () => shell.openPath(logFile) },
        { label: 'Open Config File', click: () => shell.openPath(config.configFile) },
        { label: 'Open Config Folder', click: () => shell.openPath(path.dirname(config.configFile)) },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --- app lifecycle ------------------------------------------------------------

app.on('second-instance', (_event, argv) => {
  const launchUrls = parseDocumentArgs(argv).map(resolveDocumentUrl).filter(Boolean);
  if (launchUrls.length > 0) {
    openDocumentWindows(launchUrls, { persistFirst: false });
    return;
  }

  const controller = getFocusedController();
  if (!controller || !controller.win) return;
  if (controller.win.isMinimized()) controller.win.restore();
  controller.win.focus();
});

app.whenReady().then(() => {
  // Some sign-in providers reject UAs that advertise Electron.
  app.userAgentFallback = app.userAgentFallback
    .replace(/\s*Electron\/\S+/, '')
    .replace(new RegExp(`\\s*${app.getName().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\/\\S+`), '');

  powerSaveBlocker.start('prevent-app-suspension');
  if (config.preventDisplaySleep) powerSaveBlocker.start('prevent-display-sleep');

  powerMonitor.on('suspend', () => log('system suspending'));
  powerMonitor.on('resume', () => {
    log('system resumed');
    for (const controller of windowControllers) {
      controller.state.ignoreGapUntil = Date.now() + 3 * config.heartbeatIntervalMs;
      controller.state.mcp.downSince = 0;
      setTimeout(() => controller.heartbeat(), 5000);
    }
  });
  powerMonitor.on('unlock-screen', () => {
    for (const controller of windowControllers) setTimeout(() => controller.heartbeat(), 2000);
  });

  buildMenu();
  const launchUrls = requestedLaunchUrls.length
    ? requestedLaunchUrls
    : (defaultLaunchUrls.length ? defaultLaunchUrls : [readSavedUrl()]);
  openDocumentWindows(launchUrls);
  log(`started; penpot=${config.penpotUrl}${activeHost ? ` host=${activeHost.name}` : ''} plugin=${config.mcpPluginManifestUrl} ws=${config.mcpWebSocketUrl}`);
  if (requestedLaunchUrls.length > 1) log(`opening ${requestedLaunchUrls.length} Penpot documents in one app instance`);
  if (secureOverrides.length) log(`treated as secure: ${secureOverrides.join(', ')}`);
  if (config.penpotAllowedOrigins.length > 1) log(`trusted penpot origins: ${config.penpotAllowedOrigins.join(', ')}`);
});

app.on('activate', () => {
  if (windowControllers.size === 0) createWindow(readSavedUrl());
});
app.on('window-all-closed', () => app.quit());
