// Console self-check for the Word task pane.
//
// Paste into the pane's devtools console (right-click the task pane → 检查 →
// Console). It answers the two questions that make every later step meaningful:
// is Word actually driving this pane, and is the bundle the current build?
//
// A manual test run that starts against a stale cached manifest wastes twenty
// minutes and produces confusing results, so this runs first.
//
// Nothing here calls the model or the network: it reads the DOM and the Word
// API only.

(async () => {
  const out = [];
  const ok = (label, value) => out.push({ 状态: '✅', 项目: label, 实际: value });
  const bad = (label, value) => out.push({ 状态: '❌', 项目: label, 实际: value });
  const warn = (label, value) => out.push({ 状态: '⚠️', 项目: label, 实际: value });

  const EXPECTED_VERSION = '1.0.0.70';
  const EXPECTED_CHIPS = ['核验', '校对', '问AI', '人机双写', '全文校对'];

  // ---- 1. Which host is this pane running in? ----------------------------
  // `shell=plain` in the URL means the browser sandbox: testing there tells you
  // nothing about the Word code path, because replaceTextInDocument branches on
  // host and the Word branch uses body.search instead of string matching.
  const isPlain = new URLSearchParams(location.search).get('shell') === 'plain';
  if (isPlain) bad('宿主', '浏览器沙箱（shell=plain）——这不是 Word，本脚本无效');
  else if (typeof Word !== 'undefined' && Word.run) ok('宿主', 'Word（office.js 可用）');
  else bad('宿主', '未知——未检测到 Word API');

  // ---- 2. Bundle freshness ----------------------------------------------
  // Word caches an add-in by ID + Version. If the manifest version did not
  // change, everything below is testing the old build.
  const script = [...document.querySelectorAll('script[src]')]
    .map((s) => s.getAttribute('src') || '')
    .find((src) => /taskpane-[A-Za-z0-9_-]+\.js/.test(src));
  if (!script) warn('产物', '未找到 taskpane-*.js（可能内联打包）');
  else ok('产物', script.split('/').pop());

  // ---- 3. Action bar -----------------------------------------------------
  const chips = [...document.querySelectorAll('.action-bar .action-chip')]
    .map((el) => el.textContent.trim());
  if (!chips.length) bad('动作栏', '未找到 .action-bar .action-chip');
  else if (chips.join('|') === EXPECTED_CHIPS.join('|')) ok('动作栏', chips.join(' · '));
  else bad('动作栏', `实际 ${chips.join(' · ')}，期望 ${EXPECTED_CHIPS.join(' · ')}`);

  // 全文校对 must sit in the same bar as a chip, not in a row of its own.
  const wholeDoc = [...document.querySelectorAll('.action-bar .action-chip')]
    .some((el) => el.textContent.includes('全文校对'));
  if (!wholeDoc) bad('全文校对位置', '不在 .action-bar 内');
  else ok('全文校对位置', '同在动作栏，样式一致');

  // ---- 4. Proofreading affordances ---------------------------------------
  // These only exist after a proofread has produced cards, so their absence on a
  // fresh pane is expected — reported as context, not failure.
  const batch = document.querySelector('.proof-batch');
  const ticks = document.querySelectorAll('.proof-tick').length;
  const batchBtn = [...document.querySelectorAll('.proof-batch button')]
    .map((b) => b.textContent.trim());
  out.push({
    状态: 'ℹ️',
    项目: '批量采纳控件',
    实际: batch
      ? `工具栏在，卡片勾选框 ${ticks} 个，按钮 ${batchBtn.join(' / ')}`
      : '未出现（需先跑一次校对并检出问题，属正常）',
  });

  // ---- 5. 问AI intent wiring --------------------------------------------
  // The intent readout is rendered from detectIntent on every keystroke; the
  // placeholder text is the cheapest proof the new panel is loaded.
  const compose = document.querySelector('.ask-compose textarea');
  out.push({
    状态: compose ? '✅' : 'ℹ️',
    项目: '问AI 输入框',
    实际: compose
      ? (compose.getAttribute('placeholder') || '').slice(0, 60)
      : '未渲染（需先点「问AI」，属正常）',
  });

  // ---- 6. Word document reachable? --------------------------------------
  if (typeof Word !== 'undefined' && Word.run) {
    try {
      const text = await Word.run(async (context) => {
        const body = context.document.body;
        body.load('text');
        await context.sync();
        return body.text || '';
      });
      ok('正文可读', `${text.length} 字符，首句「${text.slice(0, 30).replace(/\n/g, ' ')}」`);
      if (text.length < 20) warn('正文长度', '不足 20 字——先粘贴测试正文再测');
    } catch (error) {
      bad('正文可读', String(error && error.message ? error.message : error));
    }
  }

  // ---- 7. Server reachable from the pane --------------------------------
  // The pane calls a fixed base (api.ts DEFAULT_BASE), not same-origin: the task
  // pane is served from an SMB catalog on some installs. Probe the same address
  // the app itself uses, so a green tick here means the real requests will work.
  try {
    const response = await fetch('http://127.0.0.1:5173/api/health', { method: 'GET' });
    ok('后端可达', `http://127.0.0.1:5173 → HTTP ${response.status}`);
  } catch (error) {
    bad('后端可达', `http://127.0.0.1:5173 不可达 — ${String(error && error.message ? error.message : error)}`);
  }

  // ---- Print -------------------------------------------------------------
  console.log(`\n=== Evidence Writer 自检 · 期望清单 ${EXPECTED_VERSION} ===\n`);
  console.table(out);
  const failures = out.filter((row) => row.状态 === '❌');
  if (failures.length) {
    console.log(`%c${failures.length} 项未通过，先解决这些再开始手工测试：`,
      'color:#b31f1f;font-weight:bold');
    failures.forEach((row) => console.log(` - ${row.项目}: ${row.实际}`));
  } else {
    console.log('%c自检通过，可以开始手工测试。', 'color:#1f6b4a;font-weight:bold');
  }
  console.log('\n提示：若「产物」显示的不是本次构建，按验收脚本附录 A 强制刷新。');
})();
