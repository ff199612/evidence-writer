import { describe, expect, it } from 'vitest';
import { DraftSaver, type DraftSnapshot } from '../web/src/draft-save.js';

/**
 * The autosave path is the only place where a logic error destroys user work
 * instead of showing a wrong number, so it is tested against a manual clock and
 * controllable writes rather than by clicking around.
 */

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function manualClock() {
  let seq = 0;
  let now = 0;
  const jobs = new Map<number, { at: number; run: () => void }>();
  return {
    timers: {
      set: (callback: () => void, ms: number) => {
        seq += 1;
        jobs.set(seq, { at: now + ms, run: callback });
        return seq;
      },
      clear: (handle: number) => { jobs.delete(handle); },
    },
    advance: (ms: number) => {
      now += ms;
      const due = [...jobs.entries()].filter(([, job]) => job.at <= now).sort((a, b) => a[1].at - b[1].at);
      for (const [handle, job] of due) {
        jobs.delete(handle);
        job.run();
      }
    },
    pending: () => jobs.size,
  };
}

/** Let promise callbacks run without advancing the fake clock. */
const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

function snapshot(html: string, title = '稿件', draftId = 1): DraftSnapshot {
  return { draftId, html, title };
}

function harness(options: { failWith?: Error; delayMs?: number } = {}) {
  const clock = manualClock();
  const writes: DraftSnapshot[] = [];
  /** `force` flag of each write, in order — the guard bypass must never be implied. */
  const forces: boolean[] = [];
  const failures: unknown[] = [];
  const saved: DraftSnapshot[] = [];
  const gates: Deferred<void>[] = [];
  let failNext = options.failWith ?? null;

  const saver = new DraftSaver({
    delayMs: options.delayMs ?? 800,
    timers: clock.timers,
    onSaved: (item) => saved.push(item),
    onError: (error) => failures.push(error),
    save: (item, options) => {
      writes.push(item);
      forces.push(options.force === true);
      if (failNext) {
        const error = failNext;
        failNext = null;
        return Promise.reject(error);
      }
      const gate = deferred<void>();
      gates.push(gate);
      return gate.promise;
    },
  });

  return {
    saver, clock, writes, forces, failures, saved, gates,
    /** Resolve the oldest outstanding write. */
    async finishWrite(index = 0) {
      gates[index]?.resolve();
      await settle();
      await settle();
    },
    /** Reject the oldest outstanding write. */
    async failWrite(error: Error, index = 0) {
      gates[index]?.reject(error);
      await settle();
      await settle();
    },
    /** Content the server would hold given the writes that completed. */
    serverHtml() {
      let html = '';
      for (let i = 0; i < writes.length && i < gates.length; i += 1) html = writes[i].html;
      return html;
    },
  };
}

describe('DraftSaver', () => {
  it('合并连续输入，只写一次且写最新内容', async () => {
    const h = harness();
    h.saver.openDraft(snapshot('', '稿件'));
    h.saver.edit(snapshot('<p>a</p>'));
    h.saver.edit(snapshot('<p>ab</p>'));
    h.saver.edit(snapshot('<p>abc</p>'));

    expect(h.writes).toHaveLength(0);
    h.clock.advance(800);
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0].html).toBe('<p>abc</p>');
    await h.finishWrite();
    expect(h.saver.hasUnsaved).toBe(false);
  });

  it('内容与服务器一致时不写盘（回到原文不算改动）', () => {
    const h = harness();
    h.saver.openDraft(snapshot('<p>原文</p>'));
    h.saver.edit(snapshot('<p>原文</p>'));
    h.clock.advance(800);
    expect(h.writes).toHaveLength(0);
    expect(h.clock.pending()).toBe(0);
  });

  it('只改标题也会落盘（旧实现只监听正文，重命名会丢）', () => {
    const h = harness();
    h.saver.openDraft(snapshot('<p>正文</p>', '旧标题'));
    h.saver.edit(snapshot('<p>正文</p>', '新标题'));
    h.clock.advance(800);
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0].title).toBe('新标题');
  });

  it('openDraft 之后只改标题：写盘的正文取自载入内容，不会回退成占位稿', () => {
    const h = harness();
    // Regression: the component kept a separate "current html" ref initialised to
    // a placeholder and never synced it on load, so a rename wrote that
    // placeholder over the manuscript. The saver's baseline must be the source.
    h.saver.openDraft(snapshot('<p>真正的正文</p>', '旧标题'));
    const baseline = h.saver.state.latest;
    expect(baseline?.html).toBe('<p>真正的正文</p>');
    if (!baseline) throw new Error('unreachable');
    h.saver.edit({ draftId: baseline.draftId, html: baseline.html, title: '新标题' });
    h.clock.advance(800);
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0]).toMatchObject({ html: '<p>真正的正文</p>', title: '新标题' });
  });

  it('写入期间继续输入：不并发第二次写，且最终落盘的是最新内容', async () => {    const h = harness();
    h.saver.openDraft(snapshot('<p>0</p>'));
    h.saver.edit(snapshot('<p>1</p>'));
    h.clock.advance(800);
    expect(h.writes).toHaveLength(1);

    // A keystroke lands while the first PUT is still out.
    h.saver.edit(snapshot('<p>2</p>'));
    h.clock.advance(800);
    expect(h.writes).toHaveLength(1); // single-flight: no overlapping write
    expect(h.saver.hasUnsaved).toBe(true);

    await h.finishWrite(0);
    h.clock.advance(800); // 等待队列里的最新内容被排上
    expect(h.writes).toHaveLength(2);
    await h.finishWrite(1);
    expect(h.writes[1].html).toBe('<p>2</p>');
    expect(h.saver.hasUnsaved).toBe(false);
  });

  it('写入期间回退到服务器上的内容：回退必须再写一次，否则服务器留下被撤销的版本', async () => {
    const h = harness();
    h.saver.openDraft(snapshot('<p>v1</p>'));
    h.saver.edit(snapshot('<p>v2</p>'));
    h.clock.advance(800);
    expect(h.writes[0].html).toBe('<p>v2</p>');

    // User hits undo before the write settles; the screen shows v1 again.
    h.saver.edit(snapshot('<p>v1</p>'));
    await h.finishWrite(0);
    h.clock.advance(800);
    await h.finishWrite(1);

    expect(h.writes).toHaveLength(2);
    expect(h.writes[1].html).toBe('<p>v1</p>');
  });

  it('写入失败后保留待写内容，下一次输入会带上最新内容重试', async () => {
    const h = harness();
    h.saver.openDraft(snapshot('<p>0</p>'));
    h.saver.edit(snapshot('<p>1</p>'));
    h.clock.advance(800);
    expect(h.writes).toHaveLength(1);

    await h.failWrite(new Error('网络中断'));
    expect(h.failures).toHaveLength(1);
    expect(h.saver.hasUnsaved).toBe(true); // not pretended as saved
    expect(h.saver.forUnload()?.html).toBe('<p>1</p>');

    h.saver.edit(snapshot('<p>1改</p>'));
    h.clock.advance(800);
    expect(h.writes).toHaveLength(2);
    expect(h.writes[1].html).toBe('<p>1改</p>');
  });

  it('debounce 已触发但请求未落地时，关闭页面仍能拿到待写内容', async () => {
    const h = harness();
    h.saver.openDraft(snapshot('<p>0</p>'));
    h.saver.edit(snapshot('<p>最后一句</p>'));
    h.clock.advance(800);
    // The PUT is out but unconfirmed — this is the window the old code lost.
    expect(h.writes).toHaveLength(1);
    expect(h.saver.forUnload()?.html).toBe('<p>最后一句</p>');
    await h.finishWrite(0);
    expect(h.saver.forUnload()).toBeNull();
  });

  it('存档干净时 forUnload 返回 null，避免无意义的卸载期请求', () => {
    const h = harness();
    h.saver.openDraft(snapshot('<p>a</p>'));
    expect(h.saver.forUnload()).toBeNull();
  });

  it('flushNow 立即写盘并等待完成', async () => {
    const h = harness();
    h.saver.openDraft(snapshot('<p>0</p>'));
    h.saver.edit(snapshot('<p>1</p>'));
    const flushing = h.saver.flushNow();
    expect(h.writes).toHaveLength(1); // 不等 debounce
    expect(h.clock.pending()).toBe(0);
    await h.finishWrite(0);
    await flushing;
    expect(h.saver.hasUnsaved).toBe(false);
  });

  it('flushNow 在服务器持续失败时也不会无限重试', async () => {
    let attempts = 0;
    const saver = new DraftSaver({
      delayMs: 10,
      timers: manualClock().timers,
      save: () => { attempts += 1; return Promise.reject(new Error('boom')); },
    });
    saver.openDraft(snapshot('<p>0</p>'));
    saver.edit(snapshot('<p>1</p>'));
    await saver.flushNow();
    expect(attempts).toBe(1);
    expect(saver.hasUnsaved).toBe(true);
  });

  it('openDraft 把上一份稿件的未保存内容交回调用方（切换草稿不能静默丢弃）', () => {
    const h = harness();
    h.saver.openDraft(snapshot('<p>甲的初稿</p>', '甲', 7));
    h.saver.edit(snapshot('<p>甲的最后一句</p>', '甲', 7));
    const orphan = h.saver.openDraft(snapshot('<p>乙</p>', '乙', 8));
    expect(orphan?.draftId).toBe(7);
    expect(orphan?.html).toBe('<p>甲的最后一句</p>');
    expect(h.saver.hasUnsaved).toBe(false);
    h.clock.advance(2000);
    expect(h.writes).toHaveLength(0); // 不把甲的内容写进乙
  });

  it('跨草稿写入直接报错，而不是把内容写到别人的 id 上', () => {
    const h = harness();
    h.saver.openDraft(snapshot('<p>甲</p>', '甲', 7));
    expect(() => h.saver.edit(snapshot('<p>乙</p>', '乙', 8))).toThrow(/draft switched/);
  });

  it('dispose 之后不再写盘', () => {
    const h = harness();
    h.saver.openDraft(snapshot('<p>0</p>'));
    h.saver.edit(snapshot('<p>1</p>'));
    h.saver.dispose();
    h.clock.advance(5000);
    expect(h.writes).toHaveLength(0);
  });

  it('自动保存从不带 force，只有显式 flushNow({force}) 才带', async () => {
    const h = harness();
    h.saver.openDraft(snapshot('<p>0</p>'));
    h.saver.edit(snapshot('<p>1</p>'));
    h.clock.advance(800);
    expect(h.writes).toHaveLength(1);
    expect(h.forces).toEqual([false]);
    await h.finishWrite();

    // The server refused the write (409) and the user answered "覆盖".
    h.saver.edit(snapshot('<p></p>'));
    const flushed = h.saver.flushNow({ force: true });
    await settle();
    expect(h.forces).toEqual([false, true]);
    await h.finishWrite(1);
    await flushed;
    expect(h.saver.hasUnsaved).toBe(false);
  });

  it('被服务端拒写后内容仍留在队列里，等用户确认而不是当作已保存', async () => {
    const h = harness({ failWith: new Error('save blocked') });
    h.saver.openDraft(snapshot('<p>长稿</p>'));
    h.saver.edit(snapshot('<p></p>'));
    h.clock.advance(800);
    await settle();
    expect(h.failures).toHaveLength(1);
    expect(h.saver.hasUnsaved).toBe(true);
    // No automatic retry: the dialog is the only path forward.
    h.clock.advance(10_000);
    expect(h.writes).toHaveLength(1);
  });
});
