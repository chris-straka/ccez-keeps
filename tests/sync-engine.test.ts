// Lane B regression suite: SyncEngine against a fake server implementing
// contracts/api.md shapes — including the seq cursor. Offline-write-then-
// push, conflict convergence, late-arrival visibility, debounce
// coalescing, and the 401 path — no network.
import { describe, expect, test } from "bun:test";
import type { Drawing } from "../shared/drawing.js";
import { newNote, type Note } from "../shared/note.js";
import { MemoryStore } from "../web/store/memory-store.js";
import { backoffDelayMs, SyncEngine } from "../web/store/sync.js";
import type { SyncStatus } from "../web/store/types.js";

const note = (overrides: Partial<Note> & { id: string }) =>
  newNote({ title: "t", body: "b", updatedAt: 1000, ...overrides });

interface Recorded {
  method: string;
  path: string;
  body?: unknown;
  keepalive?: boolean | undefined;
}

interface PushSent {
  upserts: Note[];
  tombstones: Note[];
  since: number;
}

/**
 * In-memory fake of the Worker sync API: LWW on updatedAt for conflicts,
 * server-minted seq for dissemination, opaque cursor in every response.
 */
function makeServer(seed: Note[] = []) {
  const rows = new Map<string, { note: Note; seq: number }>();
  let seq = 0;
  const requests: Recorded[] = [];
  const store = (n: Note) => {
    seq += 1;
    rows.set(n.id, { note: n, seq });
  };
  for (const n of seed) store(n);

  const deltasSince = (since: number) =>
    [...rows.values()]
      .filter((r) => r.seq > since)
      .sort((a, b) => a.seq - b.seq)
      .map((r) => r.note);

  const fetchFn = (async (url: string, init?: RequestInit) => {
    const u = new URL(url, "http://x");
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    requests.push({
      method: init?.method ?? "GET",
      path: u.pathname + u.search,
      body,
      keepalive: init?.keepalive,
    });
    if (u.pathname === "/api/notes" && (init?.method ?? "GET") === "GET") {
      const since = Number(u.searchParams.get("since") ?? 0);
      return Response.json({ notes: deltasSince(since), cursor: seq });
    }
    if (u.pathname === "/api/notes/sync" && init?.method === "POST") {
      const { upserts = [], tombstones = [], since = 0 } = (body ?? {}) as Partial<PushSent>;
      let applied = 0;
      const serverWins: Note[] = [];
      for (const n of [...(upserts ?? []), ...(tombstones ?? [])]) {
        const cur = rows.get(n.id);
        // Mirrors pickWinner: newer updatedAt wins; ties break to the
        // lexicographically larger JSON.
        const wins =
          !cur ||
          n.updatedAt > cur.note.updatedAt ||
          (n.updatedAt === cur.note.updatedAt &&
            JSON.stringify(n) >= JSON.stringify(cur.note));
        if (wins) {
          store(n);
          applied += 1;
        } else {
          serverWins.push(cur.note);
        }
      }
      // Same stored version can appear in both lists; dedupe by id.
      const seen = new Set<string>();
      const deltas = [...deltasSince(since ?? 0), ...serverWins].filter((n) =>
        seen.has(n.id) ? false : (seen.add(n.id), true),
      );
      return Response.json({ applied, deltas, cursor: seq });
    }
    if (u.pathname === "/api/drawings/sync" && init?.method === "POST") {
      return Response.json({ applied: 1, deltas: [], cursor: 1 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;

  // A second client writing directly (bypasses cursors, like a device).
  const pushDirect = (n: Note) => {
    const cur = rows.get(n.id);
    if (!cur || n.updatedAt >= cur.note.updatedAt) store(n);
  };
  const snapshot = () => new Map([...rows].map(([id, r]) => [id, r.note]));
  return { rows: snapshot, requests, fetchFn, pushDirect, seq: () => seq };
}

describe("SyncEngine", () => {
  test("offline write flushes with the contract push shape; second flush is quiet", async () => {
    const { requests, fetchFn } = makeServer();
    const store = new MemoryStore();
    const engine = new SyncEngine(store, { fetchFn, online: () => true });
    await store.put(note({ id: "1", body: "offline edit", updatedAt: 100 }));
    await engine.flush();

    const push = requests.find((r) => r.path === "/api/notes/sync");
    expect(push?.method).toBe("POST");
    const sent = push?.body as PushSent;
    expect(sent.upserts.map((n) => n.id)).toEqual(["1"]);
    expect(sent.tombstones).toEqual([]);
    expect(typeof sent.since).toBe("number");
    expect(await store.getCursor()).toBe(1);

    const before = requests.length;
    await engine.flush();
    expect(requests.length).toBe(before + 1); // pull only, no push
    expect(requests[before]?.path).toMatch(/^\/api\/notes\?since=/);
    engine.destroy();
  });

  test("server-newer conflict converges locally", async () => {
    const server = makeServer([note({ id: "1", body: "server", updatedAt: 200 })]);
    const store = new MemoryStore([note({ id: "1", body: "local", updatedAt: 100 })]);
    const engine = new SyncEngine(store, { fetchFn: server.fetchFn, online: () => true });
    await engine.flush();
    expect((await store.get("1"))?.body).toBe("server");
    expect(await store.getCursor()).toBe(server.seq());
    engine.destroy();
  });

  test("cursor is an opaque seq, not a timestamp", async () => {
    const server = makeServer([note({ id: "9", updatedAt: 500 })]);
    const store = new MemoryStore();
    const engine = new SyncEngine(store, { fetchFn: server.fetchFn, online: () => true });
    await engine.pull();
    expect((await store.get("9"))?.id).toBe("9");
    expect(await store.getCursor()).toBe(1);
    engine.destroy();
  });

  test("late-arriving old-timestamp row still reaches the client", async () => {
    const server = makeServer([note({ id: "old", body: "first", updatedAt: 9000 })]);
    const store = new MemoryStore();
    const engine = new SyncEngine(store, { fetchFn: server.fetchFn, online: () => true });
    await engine.pull();
    expect(await store.getCursor()).toBe(1);
    // Another device's offline write lands with an older timestamp AFTER
    // our cursor already passed it. Seq dissemination must still deliver it.
    server.pushDirect(note({ id: "late", body: "offline write", updatedAt: 100 }));
    await engine.pull();
    expect((await store.get("late"))?.body).toBe("offline write");
    expect(await store.getCursor()).toBe(2);
    engine.destroy();
  });

  test("401 surfaces auth status and advances nothing", async () => {
    const statuses: SyncStatus[] = [];
    const store = new MemoryStore([note({ id: "1", updatedAt: 100 })]);
    const engine = new SyncEngine(store, {
      fetchFn: (async () =>
        new Response("denied", { status: 401 })) as unknown as typeof fetch,
      online: () => true,
      onStatus: (s) => statuses.push(s),
    });
    await engine.flush();
    expect(statuses).toContain("auth");
    expect(statuses).not.toContain("error");
    expect(await store.getCursor()).toBe(0);
    engine.destroy();
  });

  test("backoff doubles from the base, jitters, and never exceeds the cap", () => {
    for (let i = 0; i < 100; i += 1) {
      const first = backoffDelayMs(1, 2000, 300_000);
      expect(first).toBeGreaterThanOrEqual(1600);
      expect(first).toBeLessThanOrEqual(2400);
      const third = backoffDelayMs(3, 2000, 300_000);
      expect(third).toBeGreaterThanOrEqual(6400);
      expect(third).toBeLessThanOrEqual(9600);
      expect(backoffDelayMs(30, 2000, 300_000)).toBe(300_000);
    }
  });

  test("a failed round retries with backoff and converges", async () => {
    const server = makeServer();
    let failuresLeft = 1;
    const statuses: SyncStatus[] = [];
    const flaky = (async (url: string, init?: RequestInit) => {
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        return new Response("boom", { status: 500 });
      }
      return server.fetchFn(url, init);
    }) as unknown as typeof fetch;
    const store = new MemoryStore([note({ id: "1", updatedAt: 100 })]);
    const engine = new SyncEngine(store, {
      fetchFn: flaky,
      online: () => true,
      retryBaseMs: 10,
      retryMaxMs: 40,
      onStatus: (s) => statuses.push(s),
    });
    await engine.flush({ pushOnly: true });
    expect(statuses).toContain("error");
    const deadline = Date.now() + 2000;
    while ((await store.getCursor()) === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(await store.getCursor()).toBe(1);
    while (statuses[statuses.length - 1] !== "idle" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(statuses[statuses.length - 1]).toBe("idle");
    expect(server.requests.map((r) => r.method)).toEqual(["POST"]);
    engine.destroy();
  });

  test("401 waits for user action even after the retry interval", async () => {
    let calls = 0;
    const statuses: SyncStatus[] = [];
    const store = new MemoryStore([note({ id: "1", updatedAt: 100 })]);
    const engine = new SyncEngine(store, {
      fetchFn: (async () => {
        calls += 1;
        return new Response("denied", { status: 401 });
      }) as unknown as typeof fetch,
      online: () => true,
      retryBaseMs: 10,
      retryMaxMs: 20,
      onStatus: (s) => statuses.push(s),
    });
    await engine.flush();
    expect(statuses).toContain("auth");
    await new Promise((r) => setTimeout(r, 80));
    expect(calls).toBe(1);
    engine.destroy();
  });

  test("retries stop after max attempts instead of looping forever", async () => {
    let calls = 0;
    const statuses: SyncStatus[] = [];
    const store = new MemoryStore([note({ id: "1", updatedAt: 100 })]);
    const engine = new SyncEngine(store, {
      fetchFn: (async () => {
        calls += 1;
        return new Response("boom", { status: 500 });
      }) as unknown as typeof fetch,
      online: () => true,
      retryBaseMs: 10,
      retryMaxMs: 30,
      retryMaxAttempts: 3,
      onStatus: (s) => statuses.push(s),
    });
    await engine.flush();
    const deadline = Date.now() + 2000;
    while (calls < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(calls).toBe(3);
    expect(statuses).toContain("error");
    expect(statuses[statuses.length - 1]).toBe("failed");
    await new Promise((r) => setTimeout(r, 150));
    expect(calls).toBe(3);
    engine.destroy();
  });

  test("a later edit starts a fresh retry series after give-up", async () => {
    let calls = 0;
    const store = new MemoryStore([note({ id: "1", updatedAt: 100 })]);
    const engine = new SyncEngine(store, {
      fetchFn: (async () => {
        calls += 1;
        return new Response("boom", { status: 500 });
      }) as unknown as typeof fetch,
      online: () => true,
      retryBaseMs: 10,
      retryMaxMs: 30,
      retryMaxAttempts: 2,
      debounceMs: 5,
    });
    await engine.flush();
    const deadline = Date.now() + 2000;
    while (calls < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(calls).toBe(2);
    await new Promise((r) => setTimeout(r, 100));
    expect(calls).toBe(2);
    engine.schedulePush();
    while (calls < 4 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    // One immediate attempt for the new work plus its bounded retries.
    expect(calls).toBeGreaterThanOrEqual(3);
    engine.destroy();
  });

  test("returning after an expired login retries the pending edit", async () => {
    let calls = 0;
    const statuses: SyncStatus[] = [];
    const store = new MemoryStore([note({ id: "1", updatedAt: 100 })]);
    const engine = new SyncEngine(store, {
      fetchFn: (async () => {
        calls += 1;
        return new Response("denied", { status: 401 });
      }) as unknown as typeof fetch,
      online: () => true,
      retryBaseMs: 10,
      retryMaxMs: 20,
      retryMaxAttempts: 2,
      onStatus: (s) => statuses.push(s),
    });
    await engine.flush();
    await engine.flush();
    expect(calls).toBe(2);
    expect(statuses[statuses.length - 1]).toBe("auth");
    await new Promise((r) => setTimeout(r, 100));
    expect(calls).toBe(2);
    engine.destroy();
  });

  test("destroy cancels a scheduled retry", async () => {
    let calls = 0;
    const store = new MemoryStore([note({ id: "1", updatedAt: 100 })]);
    const engine = new SyncEngine(store, {
      fetchFn: (async () => {
        calls += 1;
        return new Response("boom", { status: 500 });
      }) as unknown as typeof fetch,
      online: () => true,
      retryBaseMs: 10,
      retryMaxMs: 40,
    });
    await engine.flush();
    expect(calls).toBe(1);
    engine.destroy();
    await new Promise((r) => setTimeout(r, 100));
    expect(calls).toBe(1);
  });

  test("schedulePush debounces to a single push", async () => {
    const { requests, fetchFn } = makeServer();
    const store = new MemoryStore([note({ id: "1", updatedAt: 100 })]);
    const engine = new SyncEngine(store, { fetchFn, online: () => true, debounceMs: 5 });
    engine.schedulePush();
    engine.schedulePush();
    engine.schedulePush();
    await new Promise((r) => setTimeout(r, 60));
    await engine.flush({ pushOnly: true }); // settle; must not push again
    expect(requests.filter((r) => r.method === "POST").length).toBe(1);
    expect(requests.filter((r) => r.method === "GET")).toHaveLength(0);
    engine.destroy();
  });

  test("drawings lane pushes local strokes and pulls foreign ones", async () => {
    const rows = new Map<string, { d: Drawing; seq: number }>();
    let seq = 0;
    const requests: string[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      const u = new URL(url, "http://x");
      requests.push(`${init?.method ?? "GET"} ${u.pathname}`);
      const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {};
      if (u.pathname === "/api/notes") return Response.json({ notes: [], cursor: 0 });
      if (u.pathname === "/api/notes/sync") {
        return Response.json({ applied: 0, deltas: [], cursor: 0 });
      }
      if (u.pathname === "/api/drawings") {
        const since = Number(u.searchParams.get("since") ?? 0);
        const ds = [...rows.values()]
          .filter((r) => r.seq > since)
          .sort((a, b) => a.seq - b.seq)
          .map((r) => r.d);
        return Response.json({ drawings: ds, cursor: seq });
      }
      if (u.pathname === "/api/drawings/sync") {
        const upserts = (body["upserts"] ?? []) as Drawing[];
        const tombstones = (body["tombstones"] ?? []) as Drawing[];
        const since = (body["since"] ?? 0) as number;
        let applied = 0;
        for (const d of [...upserts, ...tombstones]) {
          const cur = rows.get(d.id);
          if (!cur || d.updatedAt >= cur.d.updatedAt) {
            seq += 1;
            rows.set(d.id, { d, seq });
            applied += 1;
          }
        }
        const ds = [...rows.values()].filter((r) => r.seq > since).map((r) => r.d);
        return Response.json({ applied, deltas: ds, cursor: seq });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const stroke = { color: "white", width: 4, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] };
    const store = new MemoryStore();
    const engine = new SyncEngine(store, { fetchFn, online: () => true }, store);
    await store.putDrawing({ id: "d1", strokes: [stroke], updatedAt: 100, deleted: false });
    await engine.flush();
    expect(requests).toContain("POST /api/drawings/sync");

    const store2 = new MemoryStore();
    const engine2 = new SyncEngine(store2, { fetchFn, online: () => true }, store2);
    await engine2.flush();
    expect((await store2.getDrawing("d1"))?.strokes).toHaveLength(1);
    // Cursor 2, not 1: the pulled row sits above the push mark, so the
    // quiescent loop re-pushes it once with identical content (idempotent
    // echo, same as the notes lane) and the echo mints seq 2.
    expect(await store2.getDrawingsCursor()).toBe(2);
    engine.destroy();
    engine2.destroy();
  });

  test("empty trash skips a second note restored during the first sync", async () => {
    const first = note({ id: "a", deleted: true, updatedAt: 2000 });
    const second = note({ id: "b", deleted: true, updatedAt: 1000 });
    const restored = { ...second, deleted: false, updatedAt: 3000 };
    const server = makeServer([first, restored]);
    const store = new MemoryStore([first, second]);
    await store.setPushMark(2000);
    const engine = new SyncEngine(store, { fetchFn: server.fetchFn, online: () => true });
    try {
      const trash = await store.list("trash");
      expect(trash.map((n) => n.id)).toEqual(["a", "b"]);
      for (const selected of trash) {
        await engine.deleteForever(selected.id, selected);
        if (selected.id === "a") expect(await store.get("b")).toEqual(restored);
      }
      expect(await store.get("a")).toBeUndefined();
      expect(server.rows().get("b")).toEqual(restored);
      expect(await store.get("b")).toEqual(restored);
    } finally {
      engine.destroy();
    }
  });

  test("permanent deletion does not outrank a restore still on another device", async () => {
    const trashed = note({ id: "1", deleted: true, updatedAt: 1000 });
    const restored = { ...trashed, deleted: false, updatedAt: 2000 };
    const server = makeServer([restored]);
    const store = new MemoryStore([trashed]);
    const engine = new SyncEngine(store, { fetchFn: server.fetchFn, online: () => true });
    try {
      await engine.deleteForever(trashed.id);
      expect(server.rows().get("1")).toEqual(restored);
      expect(await store.get("1")).toEqual(restored);
    } finally {
      engine.destroy();
    }
  });

  test("stale trash actions skip live notes and newer trips to Trash", async () => {
    const selected = note({ id: "1", deleted: true });
    const server = makeServer();
    const store = new MemoryStore();
    const engine = new SyncEngine(store, { fetchFn: server.fetchFn, online: () => true });
    try {
      const live = { ...selected, deleted: false, updatedAt: 2000 };
      await store.put(live);
      await engine.deleteForever(live.id);
      expect(await store.get(live.id)).toEqual(live);
      const retrash = { ...selected, updatedAt: 3000 };
      await store.put(retrash);
      await engine.deleteForever(selected.id, selected);
      expect(await store.get(selected.id)).toEqual(retrash);
      expect(server.requests).toHaveLength(0);
    } finally {
      engine.destroy();
    }
  });

  test("deleteForever pushes the tombstone then drops locally; offline throws", async () => {
    const server = makeServer();
    const store = new MemoryStore([note({ id: "1", updatedAt: 100, deleted: true })]);
    const onlineEngine = new SyncEngine(store, { fetchFn: server.fetchFn, online: () => true });
    await onlineEngine.deleteForever("1");
    expect(await store.get("1")).toBeUndefined();
    expect(server.rows().get("1")?.deleted).toBe(true);
    onlineEngine.destroy();

    const store2 = new MemoryStore([note({ id: "2", updatedAt: 100, deleted: true })]);
    const offlineEngine = new SyncEngine(store2, {
      fetchFn: server.fetchFn,
      online: () => false,
    });
    await expect(offlineEngine.deleteForever("2")).rejects.toThrow("offline");
    expect((await store2.get("2"))?.id).toBe("2");
    offlineEngine.destroy();
  });

  test("deleteForever preserves a newer restore after the sync cursor advances", async () => {
    const restored = note({ id: "1", body: "restored", updatedAt: Date.now() + 60_000 });
    const server = makeServer([restored]);
    const store = new MemoryStore([note({ id: "1", deleted: true })]);
    const engine = new SyncEngine(store, { fetchFn: server.fetchFn, online: () => true });
    await engine.deleteForever("1");
    await engine.flush();
    expect(await store.get("1")).toEqual(restored);
    expect(await store.getCursor()).toBe(server.seq());
    engine.destroy();
  });

  test("deleteForever cannot erase a note only present on the server", async () => {
    const restored = note({ id: "1", body: "restored" });
    const server = makeServer([restored]);
    const store = new MemoryStore();
    const engine = new SyncEngine(store, { fetchFn: server.fetchFn, online: () => true });
    await engine.deleteForever("1");
    await engine.flush();
    expect(await store.get("1")).toEqual(restored);
    engine.destroy();
  });

  test("deleteForever still sends the deletion if a different note advanced the push mark", async () => {
    const server = makeServer();
    const store = new MemoryStore([note({ id: "1", deleted: true })]);
    await store.setPushMark(Date.now() + 60_000);
    const engine = new SyncEngine(store, { fetchFn: server.fetchFn, online: () => true });
    await engine.deleteForever("1");
    expect(server.rows().get("1")?.deleted).toBe(true);
    expect(await store.get("1")).toBeUndefined();
    engine.destroy();
  });

  test("deleteForever keeps the tombstone when the push fails", async () => {
    const store = new MemoryStore([note({ id: "1", updatedAt: 100, deleted: true })]);
    // An unrelated row may have been pushed from a clock ahead of ours.
    await store.setPushMark(Date.now() + 60_000);
    const engine = new SyncEngine(store, {
      fetchFn: (async () =>
        new Response("boom", { status: 500 })) as unknown as typeof fetch,
      online: () => true,
      retryBaseMs: 10,
      retryMaxMs: 40,
    });
    await expect(engine.deleteForever("1")).rejects.toThrow("push failed");
    expect((await store.get("1"))?.deleted).toBe(true);
    engine.destroy();
  });

  test("falls back to global fetch bound to globalThis (Chrome Illegal invocation)", async () => {
    const seen: unknown[] = [];
    const origFetch = globalThis.fetch;
    async function fake(this: unknown, _url: string): Promise<Response> {
      seen.push(this);
      return Response.json({ notes: [], cursor: 0 });
    }
    globalThis.fetch = fake as typeof fetch;
    try {
      const store = new MemoryStore([]);
      const engine = new SyncEngine(store, { online: () => true });
      await engine.pull();
      expect(seen).toHaveLength(1);
      expect(seen[0]).toBe(globalThis);
      engine.destroy();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("flush({ keepalive: true }) marks every lane request keepalive", async () => {
    const { requests, fetchFn } = makeServer();
    const store = new MemoryStore();
    const engine = new SyncEngine(store, { fetchFn, online: () => true }, store);
    await store.put(note({ id: "1", updatedAt: 100 }));
    await store.putDrawing({
      id: "d1",
      strokes: [{ color: "white", width: 4, points: [{ x: 0, y: 0 }] }],
      updatedAt: 100,
      deleted: false,
    });
    await engine.flush({ keepalive: true });
    expect(requests.map((r) => r.method)).toEqual(["POST", "POST"]);
    expect(requests.every((r) => r.keepalive === true)).toBe(true);
    requests.length = 0;
    await engine.flush({ keepalive: true });
    await engine.flush({ pushOnly: true });
    expect(requests).toHaveLength(0);
    engine.destroy();
  });

  test("a quick return during upload still refreshes exactly once", async () => {
    const { requests, fetchFn } = makeServer();
    const store = new MemoryStore([note({ id: "1", updatedAt: 100 })]);
    const engine = new SyncEngine(store, { fetchFn, online: () => true });
    await Promise.all([engine.flush({ keepalive: true }), engine.flush(), engine.flush()]);
    expect(requests.map((r) => r.method)).toEqual(["POST", "GET"]);
    engine.destroy();
  });

  test("returning to the page pulls (other devices' edits land without a reload)", async () => {
    const { requests, fetchFn } = makeServer();
    const store = new MemoryStore();
    const g = globalThis as unknown as Record<string, unknown>;
    const savedDocument = g["document"];
    const savedWindow = g["window"];
    const docHandlers: Record<string, () => void> = {};
    const winHandlers: Record<string, () => void> = {};
    g["document"] = {
      visibilityState: "visible",
      addEventListener: (type: string, fn: () => void) => {
        docHandlers[type] = fn;
      },
      removeEventListener: () => {},
    };
    g["window"] = {
      addEventListener: (type: string, fn: () => void) => {
        winHandlers[type] = fn;
      },
      removeEventListener: () => {},
    };
    try {
      const engine = new SyncEngine(store, { fetchFn, online: () => true });
      docHandlers["visibilitychange"]!();
      await engine.flush();
      const afterShow = requests.length;
      expect(requests.some((r) => r.path.startsWith("/api/notes") && r.method === "GET")).toBe(true);
      winHandlers["focus"]!();
      await engine.flush();
      expect(requests.length).toBeGreaterThan(afterShow);
      expect(requests.every((r) => r.keepalive !== true)).toBe(true);
      engine.destroy();
    } finally {
      if (savedDocument === undefined) delete g["document"];
      else g["document"] = savedDocument;
      if (savedWindow === undefined) delete g["window"];
      else g["window"] = savedWindow;
    }
  });

  test("hiding the page triggers a keepalive flush (close-time edits upload)", async () => {
    const { requests, fetchFn } = makeServer();
    const store = new MemoryStore();
    await store.put(note({ id: "1", updatedAt: 100 }));
    const g = globalThis as unknown as Record<string, unknown>;
    const savedDocument = g["document"];
    const savedWindow = g["window"];
    let visibilityHandler: (() => void) | undefined;
    g["document"] = {
      visibilityState: "hidden",
      addEventListener: (_type: string, fn: () => void) => {
        visibilityHandler = fn;
      },
      removeEventListener: () => {},
    };
    g["window"] = { addEventListener: () => {}, removeEventListener: () => {} };
    try {
      const engine = new SyncEngine(store, { fetchFn, online: () => true });
      expect(visibilityHandler).toBeDefined();
      visibilityHandler!();
      await engine.flush({ keepalive: true });
      expect(requests.map((r) => r.method)).toEqual(["POST"]);
      expect(requests.every((r) => r.keepalive === true)).toBe(true);
      engine.destroy();
    } finally {
      if (savedDocument === undefined) delete g["document"];
      else g["document"] = savedDocument;
      if (savedWindow === undefined) delete g["window"];
      else g["window"] = savedWindow;
    }
  });
});
