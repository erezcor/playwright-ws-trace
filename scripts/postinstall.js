#!/usr/bin/env node
/**
 * Postinstall script for playwright-ws-trace
 * Patches Playwright to add WebSocket frame tracing support
 */

const fs = require('fs');
const path = require('path');

const PACKAGE_ROOT = path.join(__dirname, '..');

// The pre-built trace viewer in dist/ is compiled against this Playwright
// version. It is only copied onto installs whose minor version matches, since
// the viewer shares its protocol with the test runner in UI mode and an
// incompatible viewer breaks the live action display. Rebuild dist/ and bump
// this when targeting a new Playwright release.
const BUILT_FOR_PLAYWRIGHT = '1.60.0';

// Colors for console output
const colors = {
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
  reset: '\x1b[0m',
  bold: '\x1b[1m',
};

function log(msg, color = 'reset') {
  console.log(`${colors[color]}${msg}${colors.reset}`);
}

function findPlaywrightCore() {
  const possiblePaths = [
    path.join(process.cwd(), 'node_modules', 'playwright-core'),
    path.join(process.cwd(), 'node_modules', '@playwright', 'test', 'node_modules', 'playwright-core'),
    path.join(process.cwd(), '..', 'node_modules', 'playwright-core'),
    path.join(process.cwd(), '..', '..', 'node_modules', 'playwright-core'),
  ];

  for (const p of possiblePaths) {
    if (fs.existsSync(p)) {
      return p;
    }
  }

  // Bun monorepo: packages are hoisted to node_modules/.bun/
  const bunDir = path.join(process.cwd(), 'node_modules', '.bun');
  if (fs.existsSync(bunDir)) {
    try {
      const entries = fs.readdirSync(bunDir);
      const pwCoreDir = entries.find(e => e.startsWith('playwright-core@'));
      if (pwCoreDir) {
        const bunPath = path.join(bunDir, pwCoreDir, 'node_modules', 'playwright-core');
        if (fs.existsSync(bunPath)) {
          return bunPath;
        }
      }
    } catch {
      // ignore errors reading .bun directory
    }
  }

  try {
    const resolved = require.resolve('playwright-core/package.json', { paths: [process.cwd()] });
    return path.dirname(resolved);
  } catch {
    return null;
  }
}

function patchTracingJs(playwrightCorePath) {
  // Playwright 1.60+ bundles the server (including the Tracing class) into a
  // single lib/coreBundle.js, replacing the old lib/server/.../tracing.js.
  const bundlePath = path.join(playwrightCorePath, 'lib', 'coreBundle.js');

  if (!fs.existsSync(bundlePath)) {
    log(`  File not found: ${bundlePath}`, 'red');
    return false;
  }

  let content = fs.readFileSync(bundlePath, 'utf-8');

  // Check if already patched
  if (content.includes('_startWebSocketTracing')) {
    log('  coreBundle.js already patched ✓', 'cyan');
    return true;
  }

  // The bundle shares one scope, so BrowserContext, eventsHelper, Page,
  // WebSocket and monotonicTime are all in scope where Tracing is defined.

  // 1. Call _startWebSocketTracing when a trace chunk starts.
  const returnMarker = 'return { traceName: this._state.traceName };';
  if (!content.includes(returnMarker)) {
    log('  Could not find startChunk return statement', 'red');
    return false;
  }
  content = content.replace(
    returnMarker,
    `this._startWebSocketTracing();
        ${returnMarker}`
  );

  // 2. Add WebSocket tracing methods before _allocateNewTraceFile.
  const wsTracingCode = `
      _startWebSocketTracing() {
        if (!(this._context instanceof BrowserContext))
          return;
        for (const page of this._context.pages())
          this._startWebSocketTracingInPage(page);
        this._eventListeners.push(
          eventsHelper.addEventListener(this._context, BrowserContext.Events.Page, this._startWebSocketTracingInPage.bind(this))
        );
      }
      _startWebSocketTracingInPage(page) {
        this._eventListeners.push(
          eventsHelper.addEventListener(page, Page.Events.WebSocket, (ws) => {
            this._onWebSocketCreated(ws, page);
          })
        );
      }
      _onWebSocketCreated(ws, page) {
        const wsGuid = ws.guid;
        this._appendTraceEvent({
          type: "websocket-created",
          wsGuid,
          timestamp: monotonicTime(),
          url: ws.url(),
          pageId: page.guid
        });
        const frameListener = (frameEvent, direction) => {
          this._appendTraceEvent({
            type: "websocket-frame",
            wsGuid,
            timestamp: monotonicTime(),
            opcode: frameEvent.opcode,
            data: frameEvent.data,
            direction
          });
        };
        this._eventListeners.push(
          eventsHelper.addEventListener(ws, WebSocket.Events.FrameSent, (e) => frameListener(e, "sent")),
          eventsHelper.addEventListener(ws, WebSocket.Events.FrameReceived, (e) => frameListener(e, "received")),
          eventsHelper.addEventListener(ws, WebSocket.Events.SocketError, (error) => {
            this._appendTraceEvent({ type: "websocket-error", wsGuid, timestamp: monotonicTime(), error });
          }),
          eventsHelper.addEventListener(ws, WebSocket.Events.Close, () => {
            this._appendTraceEvent({ type: "websocket-closed", wsGuid, timestamp: monotonicTime() });
          })
        );
      }
`;

  const allocateMarker = '_allocateNewTraceFile(state) {';
  if (content.includes(allocateMarker)) {
    content = content.replace(
      allocateMarker,
      wsTracingCode + '\n      ' + allocateMarker
    );
  } else {
    log('  Could not find _allocateNewTraceFile marker', 'red');
    return false;
  }

  fs.writeFileSync(bundlePath, content, 'utf-8');
  log('  ✓ Patched coreBundle.js (WebSocket recording enabled)', 'green');
  return true;
}

function getPlaywrightVersion(playwrightCorePath) {
  try {
    return require(path.join(playwrightCorePath, 'package.json')).version;
  } catch {
    return null;
  }
}

function minor(version) {
  return version.split('.').slice(0, 2).join('.');
}

function copyBuiltViewer(playwrightCorePath) {
  // Copy pre-built trace viewer from our package if available
  const prebuiltDir = path.join(PACKAGE_ROOT, 'dist', 'traceViewer');
  const targetDir = path.join(playwrightCorePath, 'lib', 'vite', 'traceViewer');

  if (!fs.existsSync(prebuiltDir))
    return false;

  // Only replace the viewer when its version matches the install. UI mode
  // serves this viewer and talks to it over a version-specific protocol, so an
  // incompatible viewer breaks the live action display even though tests run.
  const version = getPlaywrightVersion(playwrightCorePath);
  if (!version || minor(version) !== minor(BUILT_FOR_PLAYWRIGHT)) {
    log(`  Trace viewer is built for Playwright ${BUILT_FOR_PLAYWRIGHT}, but found ${version || 'unknown'}.`, 'yellow');
    log('  Skipping viewer replacement to keep UI mode working; patching the WS filter in place instead.', 'yellow');
    return false;
  }

  log('  Copying pre-built trace viewer with WebSocket support...', 'cyan');
  copyDirRecursive(prebuiltDir, targetDir);
  log('  ✓ Installed custom trace viewer', 'green');
  return true;
}

function patchTraceViewerBundle(playwrightCorePath) {
  const assetsDir = path.join(playwrightCorePath, 'lib', 'vite', 'traceViewer', 'assets');
  
  if (!fs.existsSync(assetsDir)) {
    log('  Trace viewer assets not found', 'yellow');
    return false;
  }

  const files = fs.readdirSync(assetsDir);
  const bundleFile = files.find(f => f.startsWith('defaultSettingsView-') && f.endsWith('.js'));
  
  if (!bundleFile) {
    log('  Bundle file not found', 'yellow');
    return false;
  }

  const bundlePath = path.join(assetsDir, bundleFile);
  let content = fs.readFileSync(bundlePath, 'utf-8');

  if (content.includes('"WS"')) {
    log('  Trace viewer already has WS filter ✓', 'cyan');
    return true;
  }

  // Add WS to resource types filter
  const resourceTypesMarker = '"Fetch","HTML","JS","CSS","Font","Image"';
  if (content.includes(resourceTypesMarker)) {
    content = content.replace(
      resourceTypesMarker,
      '"Fetch","HTML","JS","CSS","Font","Image","WS"'
    );
    log('  ✓ Added WS filter to trace viewer', 'green');
  }

  // Add WS content type predicate  
  const predicatesPattern = /(Font:\w+=>\w+\.includes\("font"\),Image:\w+=>\w+\.includes\("image"\))/;
  const match = content.match(predicatesPattern);
  if (match) {
    content = content.replace(
      predicatesPattern,
      '$1,WS:e=>e==="websocket"'
    );
    log('  ✓ Added WS type predicate', 'green');
  }

  fs.writeFileSync(bundlePath, content, 'utf-8');
  return true;
}

function copyDirRecursive(src, dest) {
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(dest, { recursive: true });
  }
  
  const entries = fs.readdirSync(src, { withFileTypes: true });
  
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function main() {
  console.log('');
  log('╔══════════════════════════════════════════════════════════════╗', 'cyan');
  log('║           playwright-ws-trace - WebSocket Tracing            ║', 'cyan');
  log('╚══════════════════════════════════════════════════════════════╝', 'cyan');
  console.log('');

  const isPostInstall = process.env.npm_lifecycle_event === 'postinstall';
  
  if (!isPostInstall && !process.argv.includes('--force')) {
    log('Not running as postinstall. Use --force to run manually.', 'yellow');
    log('Example: node scripts/postinstall.js --force', 'yellow');
    return;
  }

  const playwrightCorePath = findPlaywrightCore();

  if (!playwrightCorePath) {
    log('⚠️  No Playwright installation found.', 'yellow');
    log('   Install @playwright/test first, then reinstall this package.', 'yellow');
    console.log('');
    return;
  }

  log(`Found playwright-core: ${playwrightCorePath}`, 'green');
  console.log('');
  log('Applying patches...', 'bold');
  console.log('');

  // Step 1: Patch recording (tracing.js) - this is the main feature
  log('1. Patching WebSocket recording...', 'cyan');
  const tracingSuccess = patchTracingJs(playwrightCorePath);

  // Step 2: Try to install pre-built viewer, or patch the bundle minimally
  log('2. Patching trace viewer...', 'cyan');
  const viewerSuccess = copyBuiltViewer(playwrightCorePath) || patchTraceViewerBundle(playwrightCorePath);

  console.log('');
  
  if (tracingSuccess) {
    log('═══════════════════════════════════════════════════════════════', 'green');
    log('✓ Playwright WebSocket tracing enabled!', 'green');
    log('═══════════════════════════════════════════════════════════════', 'green');
    console.log('');
    log('WebSocket frames will now be recorded in your traces.', 'cyan');
    console.log('');
    
    if (!viewerSuccess) {
      log('ℹ️  Trace viewer: WS filter added, but full WebSocket panel requires', 'yellow');
      log('   the custom-built viewer. Run: npx playwright-ws-trace view <trace.zip>', 'yellow');
    } else {
      log('ℹ️  Use npx playwright show-trace <trace.zip> to view traces', 'cyan');
    }
  } else {
    log('═══════════════════════════════════════════════════════════════', 'red');
    log('✗ Failed to patch Playwright', 'red');
    log('═══════════════════════════════════════════════════════════════', 'red');
    console.log('');
    log('Your Playwright version may not be compatible.', 'yellow');
    log('Tested with: @playwright/test ^1.40.0', 'yellow');
  }
  
  console.log('');
}

main();
