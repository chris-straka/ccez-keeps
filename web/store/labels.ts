// Labels lane client. Local-first rows synced against the Worker's
// /api/labels endpoints (same cursor shape as notes/drawings). fetchFn
// is injectable like web/store/sync.ts; tests never touch the network.
import {
  isLabel,
  mergeLabelLists,
  type Label,
} from "../../shared/label.js";
import type { FlushOptions } from "./types.js";

export interface LabelsDeps {
  fetchFn?: typeof fetch;
}

const STORAGE_KEY = "keeps-labels";

function loadPersisted(pending: Set<string>): Map<string, Label> {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return new Map();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Map();
    const rows = new Map<string, Label>();
    for (const row of parsed) {
      if (!isLabel(row)) continue;
      // Old caches can contain unsent edits. Replay them once. Keep the
      // acknowledgement local, outside the label sent to the server.
      const { synced, ...label } = row as Label & { synced?: boolean };
      if (synced !== true) pending.add(label.id);
      rows.set(label.id, label);
    }
    return rows;
  } catch {
    return new Map();
  }
}

function newId(): string {
  const c = globalThis.crypto as unknown as
    | { randomUUID?: () => string }
    | undefined;
  if (c?.randomUUID) return c.randomUUID();
  return `label-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
}

export class LabelsStore {
  private rows = new Map<string, Label>();
  private readonly pending = new Set<string>();
  private refreshing: Promise<void> | undefined;
  private cursor = 0;
  private listeners = new Set<() => void>();

  constructor(private readonly deps: LabelsDeps = {}) {
    this.rows = loadPersisted(this.pending);
    // Page-lifetime listeners (never removed): push on hide/close so a
    // label edit made seconds before leaving still uploads, and pull on
    // return so other devices' labels show without a reload.
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") void this.flush({ keepalive: true }).catch(() => {});
        else void this.flush().catch(() => {});
      });
    }
    if (typeof window !== "undefined") {
      window.addEventListener("online", () => {
        void this.push().catch(() => {});
      });
      window.addEventListener("pagehide", () => {
        void this.flush({ keepalive: true }).catch(() => {});
      });
      window.addEventListener("focus", () => {
        void this.flush().catch(() => {});
      });
    }
  }

  private persist(): void {
    try {
      const rows = [...this.rows.values()].map((row) => ({ ...row, synced: !this.pending.has(row.id) }));
      globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(rows));
    } catch {
      // Storage is a nicety; the server remains the source of truth.
    }
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private notify(): void {
    for (const fn of this.listeners) fn();
  }

  private get fetchImpl(): typeof fetch {
    if (this.deps.fetchFn) return this.deps.fetchFn;
    const fn = globalThis.fetch;
    if (!fn) throw new Error("LabelsStore: no fetch available");
    return fn.bind(globalThis);
  }

  /** Live (non-deleted) labels, sorted by name. */
  all(): Label[] {
    return [...this.rows.values()]
      .filter((l) => !l.deleted)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  get(id: string): Label | undefined {
    const label = this.rows.get(id);
    return label && !label.deleted ? label : undefined;
  }

  /** Local write (seeding/tests/immediate UI). Validates via isLabel. */
  put(label: Label): void {
    if (!isLabel(label)) throw new Error("LabelsStore.put: not a Label");
    this.rows.set(label.id, label);
    this.pending.add(label.id);
    this.persist();
    this.notify();
  }

  create(name: string): Label {
    const trimmed = name.trim();
    if (trimmed.length === 0) throw new Error("LabelsStore.create: empty name");
    const label: Label = {
      id: newId(),
      name: trimmed,
      color: "default",
      updatedAt: Date.now(),
      deleted: false,
    };
    this.put(label);
    void this.push().catch(() => {});
    return label;
  }

  rename(id: string, name: string): void {
    const trimmed = name.trim();
    if (trimmed.length === 0) throw new Error("LabelsStore.rename: empty name");
    const current = this.rows.get(id);
    if (!current || current.deleted) return;
    this.put({ ...current, name: trimmed, updatedAt: Date.now() });
    void this.push().catch(() => {});
  }

  remove(id: string): void {
    const current = this.rows.get(id);
    if (!current || current.deleted) return;
    this.put({ ...current, deleted: true, updatedAt: Date.now() });
    void this.push().catch(() => {});
  }

  /** A tab can regain focus and visibility in the same turn. */
  flush(opts: FlushOptions = {}): Promise<void> {
    if (opts.keepalive || opts.pushOnly) return this.push(opts);
    this.refreshing ??= this.push(opts).then(() => this.pull(opts)).finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async push(opts: FlushOptions = {}): Promise<void> {
    const rows = [...this.rows.values()].filter((row) => this.pending.has(row.id));
    if (rows.length === 0) return;
    const res = await this.fetchImpl("/api/labels/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        upserts: rows.filter((l) => !l.deleted),
        tombstones: rows.filter((l) => l.deleted),
        since: this.cursor,
      }),
      keepalive: opts.keepalive ?? false,
    });
    if (!res.ok) throw new Error(`labels push failed: ${res.status}`);
    const body = (await res.json()) as { deltas?: unknown; cursor?: unknown };
    if (!Array.isArray(body.deltas) || typeof body.cursor !== "number") {
      throw new Error("labels push: bad response shape");
    }
    for (const row of rows) {
      if (this.rows.get(row.id) === row) this.pending.delete(row.id);
    }
    this.applyDeltas(body.deltas);
    this.cursor = Math.max(this.cursor, body.cursor);
    this.persist();
  }

  async pull(opts: FlushOptions = {}): Promise<void> {
    const res = await this.fetchImpl(`/api/labels?since=${this.cursor}`, {
      keepalive: opts.keepalive ?? false,
    });
    if (!res.ok) throw new Error(`labels pull failed: ${res.status}`);
    const body = (await res.json()) as { labels?: unknown; cursor?: unknown };
    if (!Array.isArray(body.labels) || typeof body.cursor !== "number") {
      throw new Error("labels pull: bad response shape");
    }
    this.applyDeltas(body.labels);
    this.cursor = Math.max(this.cursor, body.cursor);
  }

  private applyDeltas(deltas: unknown): void {
    if (!Array.isArray(deltas) || deltas.length === 0) return;
    const valid = deltas.filter(isLabel);
    if (valid.length === 0) return;
    const merged = mergeLabelLists([...this.rows.values()], valid);
    this.rows = new Map(merged.map((l) => [l.id, l]));
    this.persist();
    this.notify();
  }
}
