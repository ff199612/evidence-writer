/**
 * Debounced draft persistence, written as plain TypeScript so the part that
 * actually goes wrong can be tested without a browser.
 *
 * The previous implementation kept a single `pendingSave` ref and a `setTimeout`
 * inside the component. Three things were wrong with that and none of them show
 * up in a click-through:
 *
 * 1. `pendingSave` was cleared *before* the PUT resolved, so `pagehide` could not
 *    tell whether the last write had landed. Closing the tab right after the
 *    debounce fired left the write to be killed by page teardown.
 * 2. Nothing compared content, so a title-only change never scheduled a write at
 *    all, and a keystroke that restored the previous text still wrote.
 * 3. A second write could start while the first was still out. Two PUTs for one
 *    draft can land out of order and leave the older text on the server.
 *
 * Invariants enforced here:
 * - At most one write per draft is in flight; the newest content is written next.
 * - `lastSaved` only advances on a confirmed write, so a failure keeps the
 *   content queued instead of pretending it was persisted.
 * - "Dirty" is judged against what the server has, not against what we asked it
 *   to store — otherwise reverting text mid-flight would look already-saved.
 */

export interface DraftSnapshot {
  draftId: number;
  html: string;
  title: string;
}

export interface DraftSaverTimers {
  set: (callback: () => void, ms: number) => number;
  clear: (handle: number) => void;
}

export interface DraftSaveOptions {
  /**
   * Replace the server body even if it is far shorter than the stored one.
   * Only ever set from an explicit user confirmation — see `DRAFT_SHRINK_GUARD`.
   */
  force?: boolean;
}

export interface DraftSaverOptions {
  /** Persist one snapshot. Rejections are treated as transient failures. */
  save: (snapshot: DraftSnapshot, options: DraftSaveOptions) => Promise<unknown>;
  /** Coalescing window for keystrokes. */
  delayMs?: number;
  /** Injectable so tests do not have to sleep. */
  timers?: DraftSaverTimers;
  onSaved?: (snapshot: DraftSnapshot) => void;
  onError?: (error: unknown) => void;
}

export interface DraftSaverState {
  latest: DraftSnapshot | null;
  lastSaved: DraftSnapshot | null;
  queued: DraftSnapshot | null;
  inflight: DraftSnapshot | null;
  hasUnsaved: boolean;
}

const DEFAULT_DELAY_MS = 800;

function sameSnapshot(a: DraftSnapshot | null, b: DraftSnapshot | null): boolean {
  if (!a || !b) return a === b;
  return a.draftId === b.draftId && a.html === b.html && a.title === b.title;
}

const SYSTEM_TIMERS: DraftSaverTimers = {
  set: (callback, ms) => setTimeout(callback, ms) as unknown as number,
  clear: (handle) => clearTimeout(handle),
};

export class DraftSaver {
  private readonly save: (snapshot: DraftSnapshot, options: DraftSaveOptions) => Promise<unknown>;
  private readonly delayMs: number;
  private readonly timers: DraftSaverTimers;
  private readonly onSaved?: (snapshot: DraftSnapshot) => void;
  private readonly onError?: (error: unknown) => void;

  private latest: DraftSnapshot | null = null;
  /** What the server is known to hold. Only moves on a confirmed write. */
  private lastSaved: DraftSnapshot | null = null;
  private queued: DraftSnapshot | null = null;
  private inflight: DraftSnapshot | null = null;
  private inflightPromise: Promise<boolean> | null = null;
  private handle: number | null = null;
  private disposed = false;

  constructor(options: DraftSaverOptions) {
    this.save = options.save;
    this.delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
    this.timers = options.timers ?? SYSTEM_TIMERS;
    this.onSaved = options.onSaved;
    this.onError = options.onError;
  }

  get state(): DraftSaverState {
    return {
      latest: this.latest,
      lastSaved: this.lastSaved,
      queued: this.queued,
      inflight: this.inflight,
      hasUnsaved: this.hasUnsaved,
    };
  }

  /** True while anything the user typed may not be on disk yet. */
  get hasUnsaved(): boolean {
    if (this.queued || this.inflight) return true;
    return this.latest !== null && !sameSnapshot(this.latest, this.lastSaved);
  }

  /**
   * Adopt a draft that was just loaded from the server. Returns unsaved content
   * belonging to the *previous* draft so the caller can flush it — dropping it
   * silently is how a rename or a last keystroke disappears when switching.
   */
  openDraft(snapshot: DraftSnapshot): DraftSnapshot | null {
    const orphan = this.orphaned();
    this.cancel();
    this.latest = snapshot;
    this.lastSaved = snapshot;
    this.queued = null;
    return orphan;
  }

  /**
   * Record the current editor content. Writes are coalesced for `delayMs`.
   *
   * `snapshot.html` must be the manuscript, never a placeholder: `openDraft`
   * establishes the baseline, and callers that only change the title should read
   * the body back from `state.latest` instead of from a ref that may not be
   * synced yet.
   */
  edit(snapshot: DraftSnapshot): void {
    if (this.disposed) return;
    if (this.latest && this.latest.draftId !== snapshot.draftId) {
      // Writing one draft's text to another draft's id would be unrecoverable.
      throw new Error(`draft switched without flush（${this.latest.draftId} → ${snapshot.draftId}）`);
    }
    this.latest = snapshot;
    // Reverting to the text the server already holds means there is nothing to do.
    this.queued = sameSnapshot(snapshot, this.lastSaved) ? null : snapshot;
    if (!this.queued) {
      this.cancel();
      return;
    }
    this.rearm();
  }

  /**
   * Write everything outstanding and wait for it. Used on page switch, and as the
   * confirmation path for `force`.
   *
   * `force` bypasses the server's shrink guard, so it is only correct immediately
   * after the user has been shown exactly what will be lost.
   */
  async flushNow(options: DraftSaveOptions = {}): Promise<void> {
    this.cancel();
    if (this.inflightPromise) await this.inflightPromise.catch(() => undefined);
    // Bounded: a failing server must not turn a flush into an endless retry loop.
    for (let attempt = 0; attempt < 2 && this.queued && !this.disposed; attempt += 1) {
      const snapshot = this.begin();
      if (!snapshot) break;
      // Stop on the first failure: retrying a dead endpoint inside a flush only
      // doubles the error notice, and the content stays queued either way.
      if (!await this.run(snapshot, options)) break;
    }
  }

  /**
   * Newest content that may not be on disk, for the `pagehide` keepalive path.
   * Unlike `flushNow` this deliberately includes an in-flight write: the request
   * may never have reached the server, and a duplicate PUT of the same body is
   * harmless.
   */
  forUnload(): DraftSnapshot | null {
    if (!this.latest) return null;
    if (!this.hasUnsaved) return null;
    return this.latest;
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }

  private orphaned(): DraftSnapshot | null {
    if (!this.hasUnsaved) return null;
    return this.queued ?? this.inflight ?? this.latest;
  }

  private rearm(): void {
    this.cancel();
    if (this.disposed) return;
    this.handle = this.timers.set(() => this.tick(), this.delayMs);
  }

  private cancel(): void {
    if (this.handle === null) return;
    this.timers.clear(this.handle);
    this.handle = null;
  }

  private tick(): void {
    this.handle = null;
    if (this.disposed) return;
    const snapshot = this.begin();
    if (!snapshot) {
      // A write is already out; retry once it settles so the newest text wins.
      if (this.inflight) this.rearm();
      return;
    }
    void this.run(snapshot).then((ok) => {
      // A failed write is not retried on a timer — that would hammer a dead
      // server every `delayMs`. The next edit, a flush or pagehide retries it.
      if (ok && this.queued) this.rearm();
    });
  }

  /** Claim the queued snapshot as the next write, respecting single-flight. */
  private begin(): DraftSnapshot | null {
    if (this.inflight || !this.queued) return null;
    const snapshot = this.queued;
    this.queued = null;
    this.inflight = snapshot;
    return snapshot;
  }

  private run(snapshot: DraftSnapshot, options: DraftSaveOptions = {}): Promise<boolean> {
    this.inflightPromise = this.save(snapshot, options)
      .then(() => {
        this.inflight = null;
        this.lastSaved = snapshot;
        // The user may have typed while this write was out.
        this.queued = this.latest && !sameSnapshot(this.latest, snapshot) ? this.latest : null;
        this.onSaved?.(snapshot);
        return true;
      })
      .catch((error: unknown) => {
        this.inflight = null;
        // Stays queued so the next edit, an explicit flush or pagehide retries it.
        this.queued = this.latest ?? snapshot;
        this.onError?.(error);
        return false;
      })
      .finally(() => {
        this.inflightPromise = null;
      });
    return this.inflightPromise;
  }
}
