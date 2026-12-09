#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { Store } from './db.js';
import { startStdioServer } from './server.js';
import { checkSagAvailable, resolveSagDirectory, sagSearch } from './sag.js';
import { checkPdfExtractor } from './pdf.js';
import { checkModelConfig, probeModels } from './model.js';
import { tools } from './tools/registry.js';
import { createWebApp } from './web/api.js';
import { rebuildAllDocuments, rebuildLegacyDocuments } from './rebuild.js';
import { closeMcpClients } from './mcp-bridge.js';

const command = process.argv[2] ?? 'serve';

/**
 * Keep one misbehaving dependency from taking the whole service down.
 *
 * A stdio MCP source is a child process the server does not own: it can exit
 * mid-handshake, emit malformed JSON, or trigger an EPIPE on its pipes. Without
 * these handlers any such error surfaced as an uncaught exception and killed the
 * web server — the task pane then showed "connection failed" with no log entry,
 * because the process was already gone.
 *
 * Logging and continuing is the correct trade-off here: the HTTP server holds no
 * state that a single failed request can corrupt, and every tool call re-enters
 * through its own error handling.
 */
function installProcessGuards(): void {
  process.on('uncaughtException', (error) => {
    console.error('[uncaughtException]', error instanceof Error ? error.stack ?? error.message : String(error));
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', reason instanceof Error ? reason.stack ?? reason.message : String(reason));
  });
}

async function main(): Promise<void> {
  installProcessGuards();
  const config = loadConfig();

  switch (command) {
    case 'serve': {
      const store = new Store(config);
      await startStdioServer(store, config);
      break;
    }
    case 'web': {
      const store = new Store(config);
      const port = Number(process.env.WEB_PORT ?? 5173);
      // Cheap, once per boot: keep long-lived caches from growing without bound.
      const pruned = store.pruneStale();
      if (pruned.snippets || pruned.cache || pruned.usage) {
        console.log(`pruned: snippets=${pruned.snippets} cache=${pruned.cache} usage=${pruned.usage}`);
      }
      // Resolve assets relative to this module, not the shell's cwd: launching from
      // another directory used to silently disable the built UI.
      const projectRoot = join(import.meta.dirname ?? process.cwd(), '..');
      const staticDir = join(projectRoot, 'web-dist');
      const addinDir = join(projectRoot, 'word-addin-dist');
      const addinReady = existsSync(join(addinDir, 'taskpane.html'));
      const app = createWebApp(store, config, {
        staticDir: existsSync(join(staticDir, 'index.html')) ? staticDir : undefined,
        addinDir: addinReady ? addinDir : undefined,
      });
      const server = app.listen(port, '127.0.0.1', () => {
        console.log(`evidence-writer web UI: http://127.0.0.1:${port}`);
        if (addinReady) {
          console.log(`Word add-in: http://127.0.0.1:${port}/word-addin/taskpane.html`);
        }
        if (!existsSync(join(staticDir, 'index.html'))) {
          console.warn('Web assets not built. Run: npm run build:web');
        }
      });

      // Word add-ins require HTTPS even on loopback for recent Office builds.
      const httpsPort = Number(process.env.WEB_HTTPS_PORT ?? 0);
      const tlsKey = process.env.WEB_TLS_KEY;
      const tlsCert = process.env.WEB_TLS_CERT;
      let httpsServer: ReturnType<typeof createHttpsServer> | undefined;
      if (httpsPort && tlsKey && tlsCert) {
        httpsServer = createHttpsServer(
          { key: readFileSync(tlsKey), cert: readFileSync(tlsCert) },
          app,
        );
        httpsServer.listen(httpsPort, '127.0.0.1', () => {
          console.log(`Word add-in HTTPS: https://127.0.0.1:${httpsPort}/word-addin/taskpane.html`);
        });
      }

      // Graceful shutdown: stop accepting requests, close pooled MCP sessions and the
      // SQLite handle so WAL files are checkpointed instead of left behind.
      let closing = false;
      const shutdown = async (signal: string) => {
        if (closing) return;
        closing = true;
        console.log(`received ${signal}, shutting down`);
        const force = setTimeout(() => process.exit(1), 5000);
        force.unref();
        await new Promise<void>((done) => server.close(() => done()));
        if (httpsServer) {
          await new Promise<void>((done) => httpsServer!.close(() => done()));
        }
        await closeMcpClients();
        store.close();
        clearTimeout(force);
        process.exit(0);
      };
      process.on('SIGINT', () => { void shutdown('SIGINT'); });
      process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
      break;
    }
    case 'rebuild-index': {
      const store = new Store(config);
      const target = process.argv[3];
      const results = target === 'all'
        ? await rebuildAllDocuments(config, store)
        : await rebuildLegacyDocuments(config, store);
      if (results.length === 0) {
        console.log('No documents need rebuilding.');
      }
      for (const result of results) {
        const status = result.note && result.chunks === 0 ? `FAILED ${result.note}` : 'ok';
        console.log(`  #${result.documentId} ${result.title}: ${result.chunks} chunks, ${result.characters} chars, ` +
          `relocated ${result.relocated}, orphaned ${result.orphaned} [${status}]`);
      }
      store.close();
      break;
    }
    case 'doctor': {
      const sagDir = await resolveSagDirectory(config);
      const sag = checkSagAvailable(config);
      console.log('evidence-writer doctor');
      console.log(`  dataDir : ${config.dataDir}`);
      console.log(`  dbPath  : ${config.dbPath}`);
      console.log(`  SAG CLI : ${sag.available ? 'OK' : 'MISSING'} (${config.sag.cliPath})`);
      console.log(`  SAG dir : ${sagDir || '(none ready)'}`);
      const pdf = checkPdfExtractor(config);
      console.log(`  PDF     : ${pdf.available ? 'OK' : 'MISSING'} (${pdf.message})`);
      const model = checkModelConfig(config);
      console.log(`  model   : ${model.available ? `${model.model} @ ${model.endpoint}` : model.message}`);
      if (model.available) {
        const probe = await probeModels(config);
        const list = probe.models.length ? ` [${probe.models.slice(0, 5).join(', ')}]` : '';
        console.log(`  probe   : ${probe.ok ? 'OK' : 'WARN'} ${probe.message}${list}`);
      }
      console.log(`  tools   : ${tools.map((t) => t.name).join(', ')}`);
      if (sag.available) {
        const probe = await sagSearch(config, '合规风险 商业银行', 1, 10_000);
        console.log(`  SAG probe: ${probe.ok ? 'OK' : 'WARN'} ${probe.warning ?? `${probe.hits.length} hits`}`);
      }
      break;
    }
    case 'tools': {
      for (const tool of tools) {
        console.log(`${tool.name}\n  ${tool.description}\n`);
      }
      break;
    }
    default:
      console.error(`Unknown command: ${command}`);
      console.error('Usage: evidence-writer <serve|web|doctor|tools|rebuild-index>');
      process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
