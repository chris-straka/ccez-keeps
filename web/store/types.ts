// Lane B: the Store interface. Lane A renders against this (with
// MemoryStore in tests); IdbStore is the prod implementation.
// Rule: put() stores exactly what it is given (caller stamps updatedAt);
// remove()/restore() stamp a fresh updatedAt themselves.
import { isSketchNote, type Note } from "../../shared/note.js";

export type NoteView =
  | "notes"
  // Live notes like "notes"; the app keeps only those labelled Ideas here
  // and leaves them out of "notes" (the store doesn't know labels).
  | "ideas"
  // Live notes with a drawing in them (they stay in "notes" too).
  | "sketches"
  | "archive"
  | "trash"
  | "reminders"
  | "labels"
  | "devices"
  | "settings";

/** Panels (labels/devices/settings) manage things; they never list notes. */
export function isPanelView(view: NoteView): boolean {
  return view === "labels" || view === "devices" || view === "settings";
}

export function inView(note: Note, view: NoteView): boolean {
  if (isPanelView(view)) return false;
  if (view === "trash") return note.deleted;
  if (note.deleted) return false;
  // Agenda spans notes + archive: a firing reminder must not hide.
  if (view === "reminders") return note.reminderAt !== null && note.reminderAt !== undefined;
  if (view === "sketches" && !isSketchNote(note)) return false;
  return view === "archive" ? note.archived : !note.archived;
}

export type SyncStatus = "idle" | "syncing" | "offline" | "error" | "auth" | "failed";

export interface FlushOptions {
  /** Local edits and reconnects need only the changes returned by the write. */
  pushOnly?: boolean;
  /**
   * Fire-and-forget for tab hide/close: the request outlives the page.
   * Cursor/marks still advance only on success, so a killed request
   * simply retries on the next visit — never lost (writes persist
   * locally first), never duplicated (pushes are idempotent LWW upserts).
   */
  keepalive?: boolean;
}

export interface Store {
  readonly ready: Promise<void>;
  /** All rows including tombstones (sync + views build on this). */
  all(): Promise<Note[]>;
  list(view: NoteView): Promise<Note[]>;
  search(query: string, view: NoteView, labelNames?: Record<string, string>): Promise<Note[]>;
  get(id: string): Promise<Note | undefined>;
  put(note: Note): Promise<void>;
  /** Soft delete: writes a tombstone with fresh updatedAt. */
  remove(id: string): Promise<void>;
  /** Un-delete + un-archive with fresh updatedAt. */
  restore(id: string): Promise<void>;
  /** Return the exact tombstone written, or undefined if the row was absent. */
  tombstone(id: string): Promise<Note | undefined>;
  /** Atomically drop only the version that was pushed. A concurrent restore wins. */
  dropLocal(expected: Note): Promise<void>;
  getCursor(): Promise<number>;
  setCursor(value: number): Promise<void>;
  /** Max updatedAt successfully pushed (survives reloads; see SyncEngine). */
  getPushMark(): Promise<number>;
  setPushMark(value: number): Promise<void>;
  /** Order placing a note above all current rows (new notes land on top). */
  topOrder(): Promise<number>;
  exportJson(): Promise<string>;
  importJson(json: string): Promise<{ imported: number }>;
  subscribe(fn: () => void): () => void;
}

/** Same timestamp alone is insufficient: edits can tie within a millisecond. */
export function sameTombstone(current: Note | undefined, expected: Note): boolean {
  return current?.deleted === true && current.id === expected.id &&
    current.updatedAt === expected.updatedAt && JSON.stringify(current) === JSON.stringify(expected);
}
