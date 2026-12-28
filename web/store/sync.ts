// Lane B: background sync between the Store and the Worker API.
// Pull on open or return, upload on edit. The server's pull cursor
// and push mark (max pushed updatedAt) are persisted separately so an
// unpushed edit survives reloads and can never hide below the cursor.
// The drawings lane mirrors notes with its own cursor/pushMark pair and
// endpoints; both lanes flush together. fetchFn/online are injectable;
// tests never touch the network. Failed rounds retry with exponential
// backoff (2s base, 5min cap, jittered) and stop after 8 consecutive
// failures. A 401/403 waits for the next sign-in or user action.
import { isDrawing, type Drawing } from "../../shared/drawing.js";
import { mergeDrawingLists } from "../../shared/drawing-sync.js";
import { isNote, type Note } from "../../shared/note.js";
import { mergeNoteLists } from "../../shared/sync.js";
import type { DrawingStore } from "./drawings.js";
import { sameTombstone, type FlushOptions, type Store, type SyncStatus } from "./types.js";

export interface SyncDeps {
  fetchFn?: typeof fetch;
  debounceMs?: number;
  onStatus?: (status: SyncStatus) => void;
  /** Defaults to navigator.onLine when available, else true. */
  online?: () => boolean;
  /** First retry delay in ms. Default 2000. */
  retryBaseMs?: number;
  /** Retry delay cap in ms. Default 300000 (5 min). */
  retryMaxMs?: number;
  /** Consecutive failed rounds before auto-retry stops. Default 8. */
  retryMaxAttempts?: number;
}

/** Default first-retry delay: failures double from here up to the cap. */
export const DEFAULT_RETRY_BASE_MS = 2_000;
/** Default retry cap: worst case ~12 requests/hour per failing client. */
export const DEFAULT_RETRY_MAX_MS = 300_000;
/**
 * Default give-up point: 8 consecutive failed rounds (~4 min of backoff:
 * ~2+4+8+16+32+64+128s), then quiet until new information arrives. A later
 * edit or reconnect starts a fresh series.
 */
export const DEFAULT_RETRY_MAX_ATTEMPTS = 8;

/**
 * Exponential backoff with jitter for sync retries: base * 2^(n-1),
 * capped, ±20% jitter. failures counts consecutive failed rounds (>= 1).
 */
export function backoffDelayMs(failures: number, baseMs: number, maxMs: number): number {
  const grown = baseMs * 2 ** (Math.max(1, Math.floor(failures)) - 1);
  return Math.min(grown * (0.8 + Math.random() * 0.4), maxMs);
}

/** First HTTP status in an engine error, if any (e.g. "push failed: 401"). */
function httpStatusOf(error: unknown): number | null {
  const message = error instanceof Error ? error.message : String(error);
  const match = /\b(\d{3})\b/.exec(message);
  return match ? Number(match[1]) : null;
}

interface PullBody {
  notes: Note[];
  cursor: number;
}

interface PushBody {
  applied: number;
  deltas: Note[];
  cursor: number;
}

interface DrawPullBody {
  drawings: Drawing[];
  cursor: number;
}

interface DrawPushBody {
  applied: number;
  deltas: Drawing[];
  cursor: number;
}

function readCursor(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

export class SyncEngine {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private flight: Promise<void> | undefined;
  private uploadingOnly = false;
  // A global push mark can advance past an unsent deletion on a different row.
  private readonly pendingDeletes = new Set<Note>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;
  private onlineHandler: (() => void) | undefined;
  private hideHandler: (() => void) | undefined;
  private pageHideHandler: (() => void) | undefined;
  private focusHandler: (() => void) | undefined;

  constructor(
    private readonly store: Store,
    private readonly deps: SyncDeps = {},
    private readonly drawings?: DrawingStore,
  ) {
    if (typeof window !== "undefined") {
      this.onlineHandler = () => {
        // A reconnect is new information: fresh retry series.
        this.failures = 0;
        void this.flush({ pushOnly: true });
      };
      window.addEventListener("online", this.onlineHandler);
    }
    if (typeof document !== "undefined") {
      // Tab hidden (switch, minimize, close): push now — the page may be
      // gone before the debounced flush runs. Shown again: pull, so
      // edits from other devices (the phone, the keeps CLI) land without
      // a reload.
      this.hideHandler = () => {
        if (document.visibilityState === "hidden") void this.flush({ keepalive: true });
        else void this.flush();
      };
      document.addEventListener("visibilitychange", this.hideHandler);
    }
    if (typeof window !== "undefined") {
      // visibilitychange misses some unload paths (mobile Safari close);
      // pagehide covers them. flush() shares one flight, so double events
      // never double-push.
      this.pageHideHandler = () => {
        void this.flush({ keepalive: true });
      };
      window.addEventListener("pagehide", this.pageHideHandler);
      // Switching back to a window that never hid (the Mac app behind
      // another app) fires focus, not visibilitychange.
      this.focusHandler = () => {
        void this.flush();
      };
      window.addEventListener("focus", this.focusHandler);
    }
  }

  destroy(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (typeof window !== "undefined" && this.onlineHandler) {
      window.removeEventListener("online", this.onlineHandler);
    }
    if (typeof document !== "undefined" && this.hideHandler) {
      document.removeEventListener("visibilitychange", this.hideHandler);
    }
    if (typeof window !== "undefined" && this.focusHandler) {
      window.removeEventListener("focus", this.focusHandler);
    }
    if (typeof window !== "undefined" && this.pageHideHandler) {
      window.removeEventListener("pagehide", this.pageHideHandler);
    }
  }

  private get fetchFn(): typeof fetch {
    if (this.deps.fetchFn) return this.deps.fetchFn;
    const fn = globalThis.fetch;
    if (!fn) throw new Error("SyncEngine: no fetch available");
    return fn.bind(globalThis);
  }

  private isOnline(): boolean {
    if (this.deps.online) return this.deps.online();
    if (typeof navigator !== "undefined" && typeof navigator.onLine === "boolean") {
      return navigator.onLine;
    }
    return true;
  }

  private setStatus(status: SyncStatus): void {
    this.deps.onStatus?.(status);
  }

  /** Debounced upload after local edits (~300ms default). */
  schedulePush(): void {
    if (!this.isOnline()) {
      this.setStatus("offline");
      return;
    }
    // New local work is new information: a stalled series gets its full
    // attempts again instead of stopping on the first try.
    this.failures = 0;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush({ pushOnly: true });
    }, this.deps.debounceMs ?? 300);
  }

  /** Share concurrent refreshes. A quick return during a close-time
   * upload still needs to fetch changes once the upload finishes. */
  flush(opts: FlushOptions = {}): Promise<void> {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const uploadOnly = !!(opts.keepalive || opts.pushOnly);
    if (this.flight && this.uploadingOnly && !uploadOnly) {
      return this.flight.then(() => this.flush(opts));
    }
    if (!this.flight) {
      this.uploadingOnly = uploadOnly;
      if (this.retryTimer !== undefined) {
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
      }
      this.flight = this.round(opts).finally(() => {
        this.flight = undefined;
      });
    }
    return this.flight;
  }

  /** Rows newer than the push mark (edits made mid-flight included). */
  private async needsPush(): Promise<boolean> {
    const mark = await this.store.getPushMark();
    const rows = await this.store.all();
    if (rows.some((n) => n.updatedAt > mark || this.pendingDelete(n))) return true;
    return this.needsDrawingsPush();
  }

  private async needsDrawingsPush(): Promise<boolean> {
    if (!this.drawings) return false;
    const mark = await this.drawings.getDrawingsPushMark();
    const rows = await this.drawings.allDrawings();
    return rows.some((d) => d.updatedAt > mark);
  }

  private retryMaxMs(): number {
    return this.deps.retryMaxMs ?? DEFAULT_RETRY_MAX_MS;
  }

  private scheduleRetry(delayMs: number, uploadOnly: boolean): void {
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.flush({ pushOnly: uploadOnly || (typeof document !== "undefined" && document.hidden) });
    }, delayMs);
  }

  private async round(opts: FlushOptions = {}): Promise<void> {
    if (!this.isOnline()) {
      this.setStatus("offline");
      return;
    }
    const uploadOnly = !!(opts.keepalive || opts.pushOnly);
    try {
      // A clean tab going away must leave the sign-in/error status intact.
      if (uploadOnly && !(await this.needsPush())) return;
      this.setStatus("syncing");
      // Loop until quiescent: an edit landing mid-flight schedules work
      // that the in-flight round would otherwise strand below the marks.
      for (let i = 0; i < 5; i += 1) {
        const refresh = i === 0 && !uploadOnly;
        await this.push(opts);
        if (refresh) await this.pull(opts);
        await this.pushDrawings(opts);
        if (refresh) await this.pullDrawings(opts);
        if (!(await this.needsPush())) break;
      }
      this.failures = 0;
      this.setStatus("idle");
    } catch (error) {
      console.error("[keeps] sync round failed:", error);
      if (!this.isOnline()) {
        this.setStatus("offline");
        return;
      }
      this.failures += 1;
      const status = httpStatusOf(error);
      const maxAttempts = this.deps.retryMaxAttempts ?? DEFAULT_RETRY_MAX_ATTEMPTS;
      if (status === 401 || status === 403) {
        this.setStatus("auth");
        return;
      }
      if (this.failures >= maxAttempts) {
        // Out of attempts: stop quietly instead of looping forever. The
        // rows stay dirty above the push mark, so the next edit, reconnect,
        // or push starts a fresh series from scratch.
        this.setStatus("failed");
        return;
      }
      this.setStatus("error");
      this.scheduleRetry(
        backoffDelayMs(this.failures, this.deps.retryBaseMs ?? DEFAULT_RETRY_BASE_MS, this.retryMaxMs()),
        uploadOnly,
      );
    }
  }

  private pendingDelete(row: Note): boolean {
    if (!row.deleted) return false;
    for (const expected of this.pendingDeletes) {
      if (sameTombstone(row, expected)) return true;
    }
    return false;
  }

  private async push(opts: FlushOptions = {}): Promise<void> {
    const mark = await this.store.getPushMark();
    const rows = await this.store.all();
    const dirty = rows.filter((n) => n.updatedAt > mark || this.pendingDelete(n));
    if (dirty.length === 0) return;
    const since = await this.store.getCursor();
    const res = await this.fetchFn("/api/notes/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        upserts: dirty.filter((n) => !n.deleted),
        tombstones: dirty.filter((n) => n.deleted),
        since,
      }),
      keepalive: opts.keepalive ?? false,
    });
    if (!res.ok) throw new Error(`push failed: ${res.status}`);
    const body = (await res.json()) as Partial<PushBody>;
    const cursor = readCursor(body.cursor);
    if (typeof body.applied !== "number" || !Array.isArray(body.deltas) || cursor === null) {
      throw new Error("push: bad response shape");
    }
    await this.applyDeltas(body.deltas);
    await this.store.setCursor(cursor);
    // Echoes of our rows carry our own updatedAt, so covering dirty is
    // enough. (A conflict loser's foreign timestamp can exceed the mark
    // and be re-pushed once with identical content — idempotent.)
    const maxDirty = dirty.reduce((m, n) => Math.max(m, n.updatedAt), mark);
    await this.store.setPushMark(maxDirty);
    for (const expected of this.pendingDeletes) {
      if (dirty.some((n) => sameTombstone(n, expected))) this.pendingDeletes.delete(expected);
    }
  }

  async pull(opts: FlushOptions = {}): Promise<void> {
    const cursor = await this.store.getCursor();
    const res = await this.fetchFn(`/api/notes?since=${cursor}`, {
      keepalive: opts.keepalive ?? false,
    });
    if (!res.ok) throw new Error(`pull failed: ${res.status}`);
    const body = (await res.json()) as Partial<PullBody>;
    const next = readCursor(body.cursor);
    if (!Array.isArray(body.notes) || !body.notes.every(isNote) || next === null) {
      throw new Error("pull: bad response shape");
    }
    await this.applyDeltas(body.notes);
    await this.store.setCursor(next);
  }

  private async pushDrawings(opts: FlushOptions = {}): Promise<void> {
    if (!this.drawings) return;
    const mark = await this.drawings.getDrawingsPushMark();
    const dirty = (await this.drawings.allDrawings()).filter((d) => d.updatedAt > mark);
    if (dirty.length === 0) return;
    const since = await this.drawings.getDrawingsCursor();
    const res = await this.fetchFn("/api/drawings/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        upserts: dirty.filter((d) => !d.deleted),
        tombstones: dirty.filter((d) => d.deleted),
        since,
      }),
      keepalive: opts.keepalive ?? false,
    });
    if (!res.ok) throw new Error(`drawings push failed: ${res.status}`);
    const body = (await res.json()) as Partial<DrawPushBody>;
    const cursor = readCursor(body.cursor);
    if (typeof body.applied !== "number" || !Array.isArray(body.deltas) || cursor === null) {
      throw new Error("drawings push: bad response shape");
    }
    await this.applyDrawingDeltas(body.deltas);
    await this.drawings.setDrawingsCursor(cursor);
    const maxDirty = dirty.reduce((m, d) => Math.max(m, d.updatedAt), mark);
    await this.drawings.setDrawingsPushMark(maxDirty);
  }

  private async pullDrawings(opts: FlushOptions = {}): Promise<void> {
    if (!this.drawings) return;
    const cursor = await this.drawings.getDrawingsCursor();
    const res = await this.fetchFn(`/api/drawings?since=${cursor}`, {
      keepalive: opts.keepalive ?? false,
    });
    if (!res.ok) throw new Error(`drawings pull failed: ${res.status}`);
    const body = (await res.json()) as Partial<DrawPullBody>;
    const next = readCursor(body.cursor);
    if (!Array.isArray(body.drawings) || !body.drawings.every(isDrawing) || next === null) {
      throw new Error("drawings pull: bad response shape");
    }
    await this.applyDrawingDeltas(body.drawings);
    await this.drawings.setDrawingsCursor(next);
  }

  private async applyDrawingDeltas(deltas: Drawing[]): Promise<void> {
    if (!this.drawings || deltas.length === 0) return;
    const local = await this.drawings.allDrawings();
    const byId = new Map(local.map((d) => [d.id, d]));
    const merged = mergeDrawingLists(local, deltas);
    for (const drawing of merged) {
      const current = byId.get(drawing.id);
      if (!current || JSON.stringify(current) !== JSON.stringify(drawing)) {
        await this.drawings.putDrawing(drawing);
      }
    }
  }

  private async applyDeltas(deltas: Note[]): Promise<void> {
    if (deltas.length === 0) return;
    const local = await this.store.all();
    const byId = new Map(local.map((n) => [n.id, n]));
    const merged = mergeNoteLists(local, deltas);
    for (const note of merged) {
      const current = byId.get(note.id);
      if (!current || JSON.stringify(current) !== JSON.stringify(note)) {
        // put() notifies subscribers; unchanged rows stay silent.
        await this.store.put(note);
      }
    }
  }

  /** A title for a note's text from the Worker (worker/title.ts); null
   * offline, on any failure, or when titles are off there. */
  async titleFor(text: string): Promise<string | null> {
    if (!this.isOnline()) return null;
    try {
      const res = await this.fetchFn("/api/title", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { title?: unknown };
      return typeof data.title === "string" && data.title.trim() !== "" ? data.title : null;
    } catch {
      return null;
    }
  }

  /** Empty Trash may have pulled a restore while processing the preceding row.
   * Re-send the original deletion time so a restore still on the server wins too. */
  async deleteForever(id: string, selected?: Note): Promise<void> {
    if (!this.isOnline()) throw new Error("deleteForever: offline");
    const expected = await this.store.get(id);
    if (!expected?.deleted || (selected && !sameTombstone(expected, selected))) return;
    this.pendingDeletes.add(expected);
    try {
      await this.flush();
      // flush reports failures via status, so check this specific write.
      if (this.pendingDeletes.has(expected)) {
        if (!sameTombstone(await this.store.get(id), expected)) return;
        throw new Error("deleteForever: push failed, tombstone kept locally");
      }
      await this.store.dropLocal(expected);
    } finally {
      this.pendingDeletes.delete(expected);
    }
  }
}
