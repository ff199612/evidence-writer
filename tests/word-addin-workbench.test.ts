import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

const addinApp = read('word-addin/src/App.tsx');
const addinApi = read('word-addin/src/api.ts');
const addinWord = read('word-addin/src/word.ts');
const addinTypes = read('word-addin/src/types.ts');
const taskpane = read('word-addin/taskpane.html');
const viteConfig = read('word-addin/vite.config.ts');
const manifest = read('word-addin/manifest.xml');
const styles = read('web/src/styles.css');
const webApp = read('web/src/App.tsx');
const topBar = read('web/src/TopBar.tsx');

describe('Word add-in is the writing workbench', () => {
  it('exposes the five per-sentence actions in a persistent action bar, in reading order', () => {
    // 全文核验 was removed: it verified the whole body at once and reported a
    // paragraph list, which is a different job from the per-sentence cards this
    // bar is about, and it duplicated what the 核验 action already does better.
    const labels = ['核验', '问AI', '改写', '续写', '人机双写'];
    for (const label of labels) expect(addinApp).toContain(`label: '${label}'`);
    expect(addinApp).not.toContain("label: '生成段落'");
    expect(addinApp).not.toContain("label: '全文核验'");
    expect(addinApp).toContain('action-bar');

    // Order matters: verify and ask are the two actions used per sentence, so they
    // lead. Assert the declaration order rather than just presence.
    const positions = labels.map((label) => addinApp.indexOf(`label: '${label}'`));
    expect(positions.every((position) => position > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it('fires local model-free retrieval as soon as the selection settles', () => {
    expect(addinApp).toContain('searchTiered(text');
    expect(addinApp).toContain('setTimeout(async () =>');
    expect(addinApp).toContain('未调用模型');
    // Full verification is a separate explicit action: the selection-change
    // handler only refreshes the selection and local candidates.
    const selectionEffect = addinApp.slice(
      addinApp.indexOf('if (!ready) return;'),
      addinApp.indexOf('const toggleTier'),
    );
    expect(selectionEffect).not.toContain('runVerify');
    expect(selectionEffect).not.toContain('verifyClaim');
  });

  it('wires every writing API the web workbench already uses', () => {
    for (const endpoint of ['/api/verify', '/api/search/tiered', '/api/polish',
      '/api/continue', '/api/ask', '/api/cowrite', '/api/draft']) {
      expect(addinApi).toContain(endpoint);
    }
  });

  it('supports all four co-write write modes and guards replacement', () => {
    expect(addinWord).toContain("type WriteMode = 'replace' | 'insert_after' | 'insert_before' | 'append'");
    expect(addinWord).toContain('replaceSelectionIfUnchanged');
    expect(addinWord).toContain('getSelectionContext');
    // Modes are chosen once, from a select, before generation — the web panel works
    // the same way. Four buttons re-asked the landing position after the text arrived.
    for (const mode of ['replace', 'insert_after', 'insert_before', 'append']) {
      expect(addinApp).toContain(`value="${mode}"`);
    }
    expect(addinApp).toContain('void runCowrite(writeMode)');
  });

  it('shows objective strength and real file names, not the model confidence score', () => {
    expect(addinTypes).toContain('strength?: EvidenceStrength');
    expect(addinTypes).toContain('confidenceModel?: number');
    expect(addinApp).toContain('sourceName(path');
    expect(addinApp).toContain('sourceStrength(card)');
    expect(addinApp).not.toContain('Math.round(result.confidence');
  });

  it('bundles Office.js locally instead of depending on the Microsoft CDN', () => {
    expect(taskpane).toContain('src="/word-addin/office.js"');
    // The CDN sends no CORS headers, which turns any runtime error into an
    // undiagnosable "Script error. @ :0" inside the pane.
    expect(taskpane).not.toContain('appsforoffice.microsoft.com/lib');
    expect(manifest).toContain('alcdn.msauth.net');
  });

  it('loads the runtime pieces Office.js needs, in order', () => {
    // Self-hosting Office.js requires four co-located pieces. Missing any of them
    // makes the handshake stall silently: Office.onReady never resolves and the
    // pane renders only its static header.
    const ajax = taskpane.indexOf('/word-addin/microsoftajax.js');
    const office = taskpane.indexOf('/word-addin/office.js');
    expect(ajax).toBeGreaterThan(-1);
    expect(office).toBeGreaterThan(ajax);

    // The language pack begins with Type.registerNamespace("Strings"), so the
    // Ajax library must load first or that script throws and never registers.
    const pack = read('word-addin/public/zh-cn/office_strings.js');
    expect(pack).toContain('Type.registerNamespace');

    // The runtime loads this telemetry module and dereferences DataCategories:
    // an incomplete stub throws ProductServiceUsage and aborts initialisation.
    const telemetry = read('word-addin/public/telemetry/oteljs_agave.js');
    expect(telemetry).toContain('DataCategories');
    expect(telemetry).toContain('ProductServiceUsage');
    expect(telemetry).toContain('AgaveSink');
  });

  it('seeds Office.initialize before office.js so the handshake cannot deadlock', () => {
    // office.js waits for `initialize != undefined`, then assigns it only after
    // that wait succeeds. When the host injects no initialize the wait never
    // completes, so the pane must provide it up front.
    const seed = taskpane.indexOf('window.Office.initialize');
    const office = taskpane.indexOf('/word-addin/office.js');
    expect(seed).toBeGreaterThan(-1);
    expect(office).toBeGreaterThan(seed);
  });

  it('emits a classic script so IE11-based task panes can load the bundle', () => {
    expect(viteConfig).toContain("target: 'es2015'");
    expect(viteConfig).toContain("format: 'iife'");
    expect(viteConfig).toContain('classic-script-for-word-webview');
  });

  it('keeps card badges for every stance including doubt and contradiction', () => {
    expect(addinApp).toContain("contradict: '不支持'");
    expect(addinApp).toContain("unclear: '存疑'");
    expect(addinApp).toContain("qualify: '部分印证'");
  });
});

describe('web app is the management back office', () => {
  it('opens on projects instead of the writing workbench', () => {
    expect(webApp).toContain("useState<'writer' | 'library' | 'projects'>('projects')");
  });

  it('weakens the workbench to a fallback entry without deleting it', () => {
    expect(topBar).toContain('备用写作台');
    expect(topBar).toContain('写作请用 Word 插件');
    expect(webApp).toContain("page === 'writer' ? (");
  });

  it('lays out the workbench as two columns after the recall sidebar was removed', () => {
    expect(styles).toContain('grid-template-columns: minmax(0, 1fr) 400px');
    expect(styles).toContain('grid-template-columns: minmax(0, 1fr) 320px');
    expect(styles).not.toContain('grid-template-columns: 280px minmax(390px, 1fr) 380px');
  });
});
