#!/usr/bin/env node
'use strict';

/**
 * zxh-nuaa-connect v2.0.0 — Standalone Core Node Backend Entry
 *
 * Launched either as a managed sidecar by the Tauri 2 Rust core (`apps/core-tauri`)
 * or directly as a standalone headless daemon (`node packages/core-node/bin/zxh-core-server.js`).
 */

const { createCoreService } = require('../lib/core-service');

async function main() {
  const service = createCoreService({
    log: (line) => {
      process.stdout.write(`${line}\n`);
    },
    onShutdownRequest: () => {
      process.exit(0);
    },
  });

  const started = await service.start();
  const readyBanner = {
    primaryPort: started.primaryPort,
    controlBaseUrl: started.controlBaseUrl,
    ports: started.ports,
    rustVpnManaged: started.rustVpnManaged,
    version: '2.0.0',
  };
  // Structured banner parsed by apps/core-tauri/src-tauri/src/sidecar.rs
  process.stdout.write(`ZXH_CORE_READY ${JSON.stringify(readyBanner)}\n`);

  const shutdown = async (signal) => {
    process.stdout.write(`[zxh-core-server] received ${signal}, shutting down...\n`);
    try {
      await service.stop();
    } catch { /* ignore */ }
    process.exit(0);
  };

  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
}

main().catch((err) => {
  process.stderr.write(`[zxh-core-server] fatal startup error: ${(err && err.stack) || err}\n`);
  process.exit(1);
});
