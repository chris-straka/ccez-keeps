// Labels lane: keepalive close-flush + localStorage persistence.
// LabelsStore pushes eagerly on every write, but a tab closed within
// milliseconds of a label edit would strand it (rows lived in memory
// only) — the hide listener re-fires the flush as keepalive, and every
// mutation persists so a reload re-pushes it.
import { describe, expect, test } from "bun:test";
import { LabelsStore } from "../web/store/labels.js";

interface Recorded {
  method: string;
  path: string;
  keepalive?: boolean | undefined;
  body?: unknown;
}

function makeFetch() {
  const requests: Recorded[] = [];
  let cursor = 0;
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const u = new URL(url, "http://x");
    requests.push({
      method: init?.method ?? "GET",
      path: u.pathname + u.search,
      keepalive: init?.keepalive,
      body: init?.body ? JSON.parse(init.body as string) : undefined,
    });
    if (u.pathname === "/api/labels/sync" && init?.method === "POST") {
      cursor += 1;
      return Response.json({ applied: 1, deltas: [], cursor });
    }
    if (u.pathname === "/api/labels") {
      return Response.json({ labels: [], cursor });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { requests, fetchFn };
}

function stubStorage() {
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = g["localStorage"];
  const backing = new Map<string, string>();
  g["localStorage"] = {
    getItem: (key: string) => (backing.has(key) ? backing.get(key)! : null),
    setItem: (key: string, value: string) => {
      backing.set(key, value);
    },
    removeItem: (key: string) => {
      backing.delete(key);
    },
    clear: () => backing.clear(),
  };
  return {
    backing,
    restore: () => {
      if (saved === undefined) delete g["localStorage"];
      else g["localStorage"] = saved;
    },
  };
}

function stubHiddenPage() {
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
  return {
    fireHidden: () => visibilityHandler!(),
    restore: () => {
      if (savedDocument === undefined) delete g["document"];
      else g["document"] = savedDocument;
      if (savedWindow === undefined) delete g["window"];
      else g["window"] = savedWindow;
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("LabelsStore", () => {
  test("an older cache replays once and a newer edit survives its acknowledgement", async () => {
    const storage = stubStorage();
    try {
      const legacy = { id: "1", name: "Home", color: "default", updatedAt: 1, deleted: false };
      storage.backing.set("keeps-labels", JSON.stringify([legacy]));
      const { requests, fetchFn } = makeFetch();
      const store = new LabelsStore({ fetchFn });
      const first = store.flush({ pushOnly: true });
      store.put({ ...legacy, name: "Work", updatedAt: 2 });
      await first;
      await new LabelsStore({ fetchFn }).flush({ pushOnly: true });
      await new LabelsStore({ fetchFn }).flush({ pushOnly: true });
      expect(requests.map((r) => r.method)).toEqual(["POST", "POST"]);
      expect(requests[0]?.body).toMatchObject({ upserts: [legacy] });
      expect(requests[1]?.body).toMatchObject({ upserts: [{ name: "Work" }] });
    } finally {
      storage.restore();
    }
  });

  test("mutations persist; a new store reloads them", async () => {
    const storage = stubStorage();
    try {
      const { fetchFn } = makeFetch();
      const first = new LabelsStore({ fetchFn });
      first.create("Work");
      expect(storage.backing.has("keeps-labels")).toBe(true);
      const second = new LabelsStore({ fetchFn });
      expect(second.all().map((l) => l.name)).toEqual(["Work"]);
    } finally {
      storage.restore();
    }
  });

  test("acknowledged labels do not upload again on hide or reload", async () => {
    const storage = stubStorage();
    try {
      const { requests, fetchFn } = makeFetch();
      const store = new LabelsStore({ fetchFn });
      store.create("Work");
      await tick();
      expect(requests.map((r) => r.method)).toEqual(["POST"]);
      requests.length = 0;
      await store.flush({ keepalive: true });
      expect(requests).toHaveLength(0);
      const reopened = new LabelsStore({ fetchFn });
      await Promise.all([reopened.flush(), reopened.flush()]);
      expect(requests.map((r) => r.method)).toEqual(["GET"]);
    } finally {
      storage.restore();
    }
  });

  test("a disconnected edit persists for the next upload", async () => {
    const storage = stubStorage();
    try {
      const store = new LabelsStore({ fetchFn: (async () => new Response("", { status: 503 })) as unknown as typeof fetch });
      store.create("Home");
      await tick();
      const { requests, fetchFn } = makeFetch();
      const reopened = new LabelsStore({ fetchFn });
      await reopened.flush({ pushOnly: true });
      expect(requests.map((r) => r.method)).toEqual(["POST"]);
      expect(requests[0]?.body).toMatchObject({ upserts: [{ name: "Home" }] });
      expect(JSON.stringify(requests[0]?.body)).not.toContain("synced");
    } finally {
      storage.restore();
    }
  });

  test("flush({ keepalive: true }) marks every request keepalive", async () => {
    const { requests, fetchFn } = makeFetch();
    const store = new LabelsStore({ fetchFn });
    store.put({ id: "work", name: "Work", color: "default", updatedAt: 1, deleted: false });
    await store.flush({ keepalive: true });
    expect(requests.map((r) => r.method)).toEqual(["POST"]);
    expect(requests.every((r) => r.keepalive === true)).toBe(true);
  });

  test("hiding the page triggers a keepalive labels flush", async () => {
    const { requests, fetchFn } = makeFetch();
    const page = stubHiddenPage();
    try {
      const store = new LabelsStore({ fetchFn });
      store.put({ id: "work", name: "Work", color: "default", updatedAt: 1, deleted: false });
      page.fireHidden();
      await tick();
      const push = requests.find((r) => r.path === "/api/labels/sync");
      expect(push?.method).toBe("POST");
      expect(push?.keepalive).toBe(true);
      page.fireHidden();
      await tick();
      expect(requests).toHaveLength(1);
    } finally {
      page.restore();
    }
  });
});
