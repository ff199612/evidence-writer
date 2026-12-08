#!/usr/bin/env node
import { existsSync } from 'node:fs';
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

const command = process.argv[2] ?? 'serve';

async function main(): Promise<void> {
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
      const staticDir = join(process.cwd(), 'web-dist');
      const addinDir = join(process.cwd(), 'word-addin-dist');
      const addinReady = existsSync(join(addinDir, 'taskpane.html'));
      const app = createWebApp(store, config, {
        staticDir: existsSync(join(staticDir, 'index.html')) ? staticDir : undefined,
        addinDir: addinReady ? addinDir : undefined,
      });
      app.listen(port, '127.0.0.1', () => {
        console.log(`evidence-writer web UI: http://127.0.0.1:${port}`);
        if (addinReady) {
          console.log(`Word add-in: http://127.0.0.1:${port}/word-addin/taskpane.html`);
        }
        if (!existsSync(join(staticDir, 'index.html'))) {
          console.warn('Web assets not built. Run: npm run build:web');
        }
      });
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
