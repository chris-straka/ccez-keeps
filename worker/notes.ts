// Lane C: D1 persistence seam. All queries run through this module so the
// route layer (index.ts) and tests share one mapping + merge path.
// Accepts either the D1 driver (prod) or bun:sqlite driver (tests) — both
// expose the same select/insert/update/delete builders.
//
// Two clocks, two jobs (frozen contract):
// - updatedAt (client wall clock): decides conflicts, last-write-wins.
// - seq (server counter): decides dissemination. Every write gets a
//   fresh seq, so a late-arriving old-timestamp row is
//   still newer than every outstanding cursor and can never go unseen.
import { eq, gt, inArray, lte, sql } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { notes, syncSeq, type NoteRow } from "../db/schema.js";
import {
  isAttachment,
  isChecklistItem,
  isNote,
  type Attachment,
  type ChecklistItem,
  type Note,
} from "../shared/note.js";
import { mergeNoteLists, pickWinner } from "../shared/sync.js";

export type NotesDb = BunSQLiteDatabase | DrizzleD1Database;

/**
 * Both drivers share one declaration of every query builder on the base
 * class; calling through it avoids union-signature friction. Results are
 * annotated at each call site.
 */
type AnyDb = BaseSQLiteDatabase<any, any, any, any>;

function base(db: NotesDb): AnyDb {
  return db as unknown as AnyDb;
}

function parseLabelIds(raw: unknown, id: string): string[] {
  // Tolerant of pre-migration rows (missing column) and NULL: they carry
  // no labels. Anything else malformed is corruption, not a default.
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== "string") throw new Error(`rowToNote: corrupt row ${id}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`rowToNote: corrupt row ${id}`);
  }
  if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string")) {
    throw new Error(`rowToNote: corrupt row ${id}`);
  }
  return parsed;
}

function parseRepeat(raw: unknown, id: string): "daily" | "weekly" | null {
  // Tolerant of pre-migration rows (missing column): they fire once.
  if (raw === undefined || raw === null) return null;
  if (raw === "daily" || raw === "weekly") return raw;
  throw new Error(`rowToNote: corrupt row ${id}`);
}

function parseChecklist(raw: unknown, id: string): ChecklistItem[] | null {
  // Tolerant of pre-migration rows (missing column): plain text notes.
  if (raw === undefined || raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw as string);
  } catch {
    throw new Error(`rowToNote: corrupt row ${id}`);
  }
  if (parsed === null) return null;
  if (!Array.isArray(parsed) || !parsed.every(isChecklistItem)) {
    throw new Error(`rowToNote: corrupt row ${id}`);
  }
  return parsed;
}

function parseSortOrder(raw: unknown, id: string): number {
  // Tolerant of pre-migration rows (missing column) and NULL: legacy
  // cluster, same as a missing Note.order on the client.
  if (raw === undefined || raw === null) return 0;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new Error(`rowToNote: corrupt row ${id}`);
  }
  return raw;
}

function parseAttachments(raw: unknown, id: string): Attachment[] {
  // Tolerant of pre-migration rows (missing column): no attachments.
  if (raw === undefined || raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw as string);
  } catch {
    throw new Error(`rowToNote: corrupt row ${id}`);
  }
  if (!Array.isArray(parsed) || !parsed.every(isAttachment)) {
    throw new Error(`rowToNote: corrupt row ${id}`);
  }
  return parsed;
}

export function rowToNote(row: NoteRow): Note {
  const note = {
    id: row.id,
    title: row.title,
    body: row.body,
    color: row.color,
    pinned: row.pinned === 1,
    archived: row.archived === 1,
    updatedAt: row.updatedAt,
    deleted: row.deleted === 1,
    labelIds: parseLabelIds(row.labelIds, row.id),
    reminderAt: row.reminderAt ?? null,
    repeat: parseRepeat(row.repeat, row.id),
    checklist: parseChecklist(row.checklist, row.id),
    attachments: parseAttachments(row.attachments, row.id),
    order: parseSortOrder(row.order, row.id),
  };
  if (!isNote(note)) throw new Error(`rowToNote: corrupt row ${row.id}`);
  return note;
}

export function noteToRow(note: Note, seq: number): NoteRow {
  return {
    id: note.id,
    title: note.title,
    body: note.body,
    color: note.color,
    pinned: note.pinned ? 1 : 0,
    archived: note.archived ? 1 : 0,
    updatedAt: note.updatedAt,
    deleted: note.deleted ? 1 : 0,
    labelIds: JSON.stringify(note.labelIds),
    reminderAt: note.reminderAt,
    repeat: note.repeat,
    checklist: note.checklist === null ? null : JSON.stringify(note.checklist),
    attachments: JSON.stringify(note.attachments ?? []),
    order: note.order ?? 0,
    seq,
  };
}

/** Reserve n consecutive seq values; returns the first. */
async function nextSeqRange(db: NotesDb, n: number): Promise<number> {
  const q = base(db);
  await q.insert(syncSeq).values({ id: 1, v: 0 }).onConflictDoNothing();
  const bumped: Array<{ v: number }> = await q
    .update(syncSeq)
    .set({ v: sql`v + ${n}` })
    .where(eq(syncSeq.id, 1))
    .returning({ v: syncSeq.v });
  const max = bumped[0]?.v ?? n;
  return max - n + 1;
}

/** A restore can land after computeSyncPlan. Check again inside the write,
 * and return the ids that lost so their newer versions reach the client. */
async function writeRows(db: NotesDb, rows: Array<{ note: Note; seq: number }>): Promise<string[]> {
  const q = base(db);
  const stmts = rows.map(({ note, seq }) => {
    const row = noteToRow(note, seq);
    return q.insert(notes).values(row).onConflictDoUpdate({
      target: notes.id,
      set: row,
      setWhere: lte(notes.updatedAt, note.updatedAt),
    }).returning({ id: notes.id });
  });
  // D1 batches are atomic. The in-memory SQLite test driver has no batch.
  const batched = q as unknown as { batch?: (s: unknown[]) => Promise<{ id: string }[][]> };
  const results = batched.batch ? await batched.batch(stmts) : await Promise.all(stmts);
  const written = new Set(results.flat().map((result) => result.id));
  return rows.filter(({ note }) => !written.has(note.id)).map(({ note }) => note.id);
}

export interface Deltas {
  notes: Note[];
  cursor: number;
}

/** Rows written after `since`, in write order, plus the table watermark. */
export async function getDeltas(db: NotesDb, since: number): Promise<Deltas> {
  const q = base(db);
  const rows: NoteRow[] = await q
    .select()
    .from(notes)
    .where(gt(notes.seq, since))
    .orderBy(notes.seq);
  const peak: Array<{ m: number | null }> = await q
    .select({ m: sql<number | null>`max(${notes.seq})` })
    .from(notes);
  return { notes: rows.map(rowToNote), cursor: peak[0]?.m ?? 0 };
}

export async function getByIds(db: NotesDb, ids: string[]): Promise<Map<string, Note>> {
  if (ids.length === 0) return new Map();
  const rows: NoteRow[] = await base(db)
    .select()
    .from(notes)
    .where(inArray(notes.id, ids));
  return new Map(
    rows.map((r) => {
      const note = rowToNote(r);
      return [note.id, note] as const;
    }),
  );
}

export interface SyncPlan {
  toWrite: Note[];
  /** Stored versions that beat the client's copy — must reach the client. */
  serverWins: Note[];
  /** Incoming rows that became the stored version. */
  applied: number;
}

/** Pure per-id LWW between stored rows and one incoming batch. */
export function computeSyncPlan(existing: Map<string, Note>, incoming: Note[]): SyncPlan {
  const toWrite: Note[] = [];
  const serverWins: Note[] = [];
  let applied = 0;
  for (const note of incoming) {
    const current = existing.get(note.id);
    if (!current) {
      toWrite.push(note);
      applied += 1;
      existing.set(note.id, note);
      continue;
    }
    const winner = pickWinner(current, note);
    if (winner === note) {
      toWrite.push(note);
      applied += 1;
      existing.set(note.id, note);
    } else {
      serverWins.push(current);
    }
  }
  return { toWrite, serverWins, applied };
}

export interface SyncResult {
  applied: number;
  deltas: Note[];
  cursor: number;
}

/**
 * Full server sync: dedupe batch, LWW against stored rows (by updatedAt),
 * persist winners with fresh seq, return deltas (rows newer than `since`
 * plus any stored version that beat the client's copy) and the watermark.
 */
export async function applySync(
  db: NotesDb,
  input: { upserts: Note[]; tombstones: Note[]; since: number },
): Promise<SyncResult> {
  // Intra-batch duplicates collapse by the same LWW rule (deterministic).
  const incoming = mergeNoteLists([...input.upserts, ...input.tombstones], []);
  const ids = [...new Set(incoming.map((n) => n.id))];
  const existing = await getByIds(db, ids);
  const { toWrite, serverWins, applied } = computeSyncPlan(existing, incoming);
  let skipped = 0;
  if (toWrite.length > 0) {
    const firstSeq = await nextSeqRange(db, toWrite.length);
    const lost = await writeRows(
      db,
      toWrite.map((note, i) => ({ note, seq: firstSeq + i })),
    );
    if (lost.length) {
      skipped = lost.length;
      serverWins.push(...(await getByIds(db, lost)).values());
    }
  }
  const { notes, cursor } = await getDeltas(db, input.since);
  return { applied: applied - skipped, deltas: mergeNoteLists(notes, serverWins), cursor };
}
