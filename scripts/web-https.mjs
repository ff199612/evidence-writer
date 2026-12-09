#!/usr/bin/env node
// Start the Evidence Writer web service with the local HTTPS endpoint required
// by recent Word builds for Office.js task pane add-ins.
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const env = { ...process.env };
env.WEB_HTTPS_PORT ??= '5174';
env.WEB_TLS_KEY ??= resolve(root, 'certs/127.0.0.1.key.pem');
env.WEB_TLS_CERT ??= resolve(root, 'certs/127.0.0.1.cert.pem');

const child = spawn(
  process.execPath,
  [resolve(root, 'node_modules/tsx/dist/cli.mjs'), 'src/index.ts', 'web'],
  { cwd: root, env, stdio: 'inherit' },
);
child.on('exit', (code) => process.exit(code ?? 0));
child.on('error', (error) => {
  console.error(error);
  process.exit(1);
});
