// Lane A: app shell. Owns view/search state and wires Store + SyncPort
// to the card grid, inline composer, and editor dialog. Renders from the
// local store only — it never touches the network (sync lives in lane B).
import { newNote, noteText, type Note } from "../../shared/note.js";
import type { Drawing } from "../../shared/drawing.js";
import type { Store, NoteView, SyncStatus } from "../store/types.js";
import type { DrawingStore } from "../store/drawings.js";
import { escapeHtml } from "./html.js";
import { buzz } from "./haptics.js";
import { clipboardImages } from "./images.js";
import { DevicesClient, type DeviceInfo } from "./devices.js";
import { fitBody, type LabelOption, type NoteDraft, type NoteEditor } from "./note-editor.js";
import type { DrawingDraft } from "./drawing-dialog.js";
import type { CardActionKind } from "./note-card.js";
import { LabelsStore } from "../store/labels.js";
import { IDEAS_LABEL_NAME, isIdeasLabelName, type Label } from "../../shared/label.js";
import { formatMarkdown, select } from "../../cli/lib.js";
import { desktopAutostart, desktopSetAutostart, desktopSignIn, isDesktop } from "../desktop.js";

/** Minimal sync surface the shell needs (satisfied by SyncEngine). */
export interface SyncPort {
  schedulePush(): void;
  deleteForever(id: string, selected: Note): Promise<void>;
  /** A title for a note's text (POST /api/title); null when none came. */
  titleFor?(text: string): Promise<string | null>;
}

const ICONS: Record<NoteView, string> = {
  notes:
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="3" y="1.5" width="10" height="13" rx="1.5"/><line x1="5.5" y1="5.5" x2="10.5" y2="5.5"/><line x1="5.5" y1="8.5" x2="10.5" y2="8.5"/><line x1="5.5" y1="11.5" x2="8.5" y2="11.5"/></svg>',
  ideas:
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M8 1.8a4.2 4.2 0 0 0-2.5 7.6c.5.4.8 1 .8 1.6v.5h3.4V11c0-.6.3-1.2.8-1.6A4.2 4.2 0 0 0 8 1.8z"/><line x1="6.3" y1="13.2" x2="9.7" y2="13.2"/><line x1="6.9" y1="14.8" x2="9.1" y2="14.8"/></svg>',
  sketches:
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M10.8 2.6l2.6 2.6-7.6 7.6-3.3.7.7-3.3z"/><path d="M9.4 4l2.6 2.6"/></svg>',
  archive:
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="1.5" y="3" width="13" height="10" rx="1"/><line x1="1.5" y1="6" x2="14.5" y2="6"/><line x1="6.5" y1="9" x2="9.5" y2="9"/></svg>',
  trash:
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M2.5 4h11M6.5 4V2.5h3V4M4 4l.7 9.5h6.6L12 4"/><line x1="6.5" y1="6.5" x2="6.5" y2="11"/><line x1="9.5" y1="6.5" x2="9.5" y2="11"/></svg>',
  reminders:
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M8 2a4 4 0 0 1 4 4c0 3 1 4 1 4H3s1-1 1-4a4 4 0 0 1 4-4z"/><line x1="6.5" y1="12.5" x2="9.5" y2="12.5"/></svg>',
  labels:
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M2.5 2.5h4l7 7-4 4-7-7z"/><circle cx="6" cy="6" r="1"/></svg>',
  devices:
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="4.5" y="1.5" width="7" height="13" rx="1.5"/><line x1="7" y1="12.5" x2="9" y2="12.5"/></svg>',
  settings:
    '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="8" cy="8" r="2"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2L3.4 12.6"/></svg>',
};

export const TAG_ICON =
  '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M2.5 2.5h4l7 7-4 4-7-7z"/><circle cx="6" cy="6" r="1"/></svg>';

const IDEA_ICON =
  '<svg viewBox="0 0 16 16" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M8 1.8a4.2 4.2 0 0 0-2.5 7.6c.5.4.8 1 .8 1.6v.5h3.4V11c0-.6.3-1.2.8-1.6A4.2 4.2 0 0 0 8 1.8z"/><line x1="6.3" y1="13.2" x2="9.7" y2="13.2"/><line x1="6.9" y1="14.8" x2="9.1" y2="14.8"/></svg>';

const NAV_ICON =
  '<svg viewBox="0 0 16 16" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><line x1="2" y1="4" x2="14" y2="4"/><line x1="2" y1="8" x2="14" y2="8"/><line x1="2" y1="12" x2="14" y2="12"/></svg>';

const LIST_ICON =
  '<svg viewBox="0 0 16 16" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><line x1="5" y1="4" x2="14" y2="4"/><line x1="5" y1="8" x2="14" y2="8"/><line x1="5" y1="12" x2="14" y2="12"/><circle cx="2.5" cy="4" r="0.8" fill="currentColor"/><circle cx="2.5" cy="8" r="0.8" fill="currentColor"/><circle cx="2.5" cy="12" r="0.8" fill="currentColor"/></svg>';

const GRID_ICON =
  '<svg viewBox="0 0 16 16" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="2" y="2" width="5" height="5" rx="1"/><rect x="9" y="2" width="5" height="5" rx="1"/><rect x="2" y="9" width="5" height="5" rx="1"/><rect x="9" y="9" width="5" height="5" rx="1"/></svg>';

const VIEWS: { id: NoteView; label: string }[] = [
  { id: "notes", label: "Notes" },
  { id: "ideas", label: "Ideas" },
  { id: "sketches", label: "Sketches" },
  { id: "reminders", label: "Reminders" },
  { id: "archive", label: "Archive" },
  { id: "trash", label: "Trash" },
  { id: "labels", label: "Labels" },
  { id: "devices", label: "Devices" },
  { id: "settings", label: "Settings" },
];

export type Theme = "light" | "dark";

const THEME_ICONS: Record<Theme, string> = {
  // Shown is the CURRENT theme: moon in the dark, sun in the light.
  light:
    '<svg viewBox="0 0 16 16" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="8" cy="8" r="3.5"/><line x1="8" y1="1" x2="8" y2="2.5"/><line x1="8" y1="13.5" x2="8" y2="15"/><line x1="1" y1="8" x2="2.5" y2="8"/><line x1="13.5" y1="8" x2="15" y2="8"/><line x1="3" y1="3" x2="4" y2="4"/><line x1="12" y1="12" x2="13" y2="13"/><line x1="3" y1="13" x2="4" y2="12"/><line x1="12" y1="4" x2="13" y2="3"/></svg>',
  dark:
    '<svg viewBox="0 0 16 16" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M13.5 9.5A5.5 5.5 0 0 1 6.5 2.5a5.5 5.5 0 0 0 7 7z"/></svg>',
};

export class KeepsApp extends HTMLElement {
  private store: (Store & DrawingStore) | undefined;
  private sync: SyncPort | undefined;
  private view: NoteView = "notes";
  private emptyArmed = false;
  private emptyTrashTimer: number | undefined;
  private theme: Theme = "dark";
  private query = "";
  private editingId: string | null = null;
  private composerOpen = false;
  /** The open editor came from the Idea button (kept across re-renders). */
  private ideaEditor = false;
  private navOpen = false;
  private masonry: ResizeObserver | undefined;
  private unsub: (() => void) | undefined;
  private devices: DevicesClient | undefined;
  private devicesCache: DeviceInfo[] | null = null;
  /** Grid vs list layout for note buckets; persisted per browser. */
  private listMode = false;
  private onHashChange = (): void => {
    const next = KeepsApp.viewFromHash(this.ownerDocument.location?.hash ?? "");
    if (next && next !== this.view) {
      this.editingId = null;
      this.view = next;
      this.emptyArmed = false;
      void this.refresh();
    }
  };
  private toast: { message: string; undo: boolean; viewId?: string } | null = null;
  private pendingDelete: Note | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | undefined;
  private undoMs = 6_000;
  private dueFired = new Set<string>();
  private dueTimer: number | undefined;
  private onVisible = (): void => {
    if (!this.ownerDocument.hidden) void this.checkDueNow();
  };
  private labels: LabelsStore | undefined;
  private labelCache: Label[] = [];
  /** Live (non-deleted) note counts per label id, for the Labels panel. */
  private labelCounts: Record<string, number> = {};
  private activeLabelId: string | null = null;
  private editingLabelId: string | null = null;
  private labelsUnsub: (() => void) | undefined;
  /** Last sync banner, re-applied after every renderShell() (it rebuilds innerHTML). */
  private lastSyncStatus: SyncStatus = "idle";

  async connect(
    store: Store & DrawingStore,
    sync: SyncPort,
    devices?: DevicesClient,
    labels?: LabelsStore,
  ): Promise<void> {
    this.store = store;
    this.sync = sync;
    this.devices = devices ?? new DevicesClient();
    this.labels = labels ?? new LabelsStore();
    this.unsub = store.subscribe(() => {
      void this.refresh();
    });
    this.labelsUnsub = this.labels.subscribe(() => {
      void this.refresh();
    });
    // Due-reminder watch: the web has no background path, so check on
    // every render plus a 30s tick and tab refocus while open.
    this.dueTimer = window.setInterval(() => void this.checkDueNow(), 30_000);
    this.ownerDocument.addEventListener("visibilitychange", this.onVisible);
    this.addEventListener("card-action", (event) => {
      const { id, kind } = (event as CustomEvent).detail as {
        id: string;
        kind: CardActionKind;
      };
      void this.onCardAction(id, kind);
    });
    this.addEventListener("note-save", (event) => {
      void this.onSave((event as CustomEvent).detail as NoteDraft);
    });
    this.addEventListener("drawing-open", () => {
      (
        this.querySelector("drawing-dialog") as unknown as {
          open: () => void;
        }
      ).open();
    });
    this.addEventListener("drawing-save", (event) => {
      void this.onDrawingSave(
        (event as CustomEvent).detail as DrawingDraft,
      );
    });
    this.addEventListener("note-cancel", () => {
      this.editingId = null;
    });
    this.addEventListener("click", (event) => this.onClick(event));
    this.addEventListener("input", (event) => this.onInput(event));
    this.addEventListener("change", (event) => this.onChange(event));
    this.addEventListener("keydown", (event) => this.onKeyDown(event));
    this.addEventListener("paste", (event) => this.onComposerPaste(event as ClipboardEvent));
    this.ownerDocument.addEventListener("paste", this.onPagePaste);
    this.addEventListener("dragstart", (event) => this.onDragStart(event));
    this.addEventListener("dragover", (event) => this.onDragOver(event));
    this.addEventListener("dragleave", (event) => this.onDragLeave(event));
    this.addEventListener("drop", (event) => {
      void this.onDrop(event as DragEvent);
    });
    // Deep-linkable views: `#/reminders` opens the agenda, back returns.
    const routed = KeepsApp.viewFromHash(
      this.ownerDocument.location?.hash ?? "",
    );
    if (routed) this.view = routed;
    this.ownerDocument.defaultView?.addEventListener("hashchange", this.onHashChange);
    try {
      this.listMode = globalThis.localStorage?.getItem("keeps-list") === "1";
    } catch {
      this.listMode = false;
    }
    this.initTheme();
    await this.refresh();
  }

  /** Hamburger + the `M` shortcut. Public so the boot key handler can use it. */
  toggleNav(): void {
    this.navOpen = !this.navOpen;
    this.querySelector(".layout")?.classList.toggle("nav-open", this.navOpen);
    this.querySelector("[data-nav]")?.setAttribute(
      "aria-expanded",
      String(this.navOpen),
    );
  }

  /** Narrow viewports overlay the drawer; keep it open on desktop. */
  private isNarrow(): boolean {
    try {
      return (
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(max-width: 760px)").matches
      );
    } catch {
      return false;
    }
  }

  /** Write the view to the URL without re-rendering (nav already did). */
  private setHash(view: NoteView): void {
    try {
      const win = this.ownerDocument.defaultView;
      if (!win) return;
      const next = `#/${view}`;
      if (win.location.hash !== next) win.location.hash = next;
    } catch {
      // Hash routing is a nicety; navigation works without it.
    }
  }

  /** `#/notes` … `#/settings`; unknown hashes fall back to notes. */
  private static viewFromHash(hash: string): NoteView | null {
    const id = hash.replace(/^#\/?/, "").split("?")[0] ?? "";
    const known: NoteView[] = [
      "notes",
      "ideas",
      "sketches",
      "reminders",
      "archive",
      "trash",
      "labels",
      "devices",
      "settings",
    ];
    return (known as string[]).includes(id) ? (id as NoteView) : null;
  }

  /** Theme: stored choice wins, otherwise the OS preference (followed live). */
  private initTheme(): void {
    let stored: string | null = null;
    try {
      stored = globalThis.localStorage?.getItem("keeps-theme") ?? null;
    } catch {
      stored = null;
    }
    const media =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: light)")
        : null;
    this.theme =
      stored === "light" || stored === "dark"
        ? stored
        : media?.matches
          ? "light"
          : "dark";
    this.applyTheme();
    if (!stored && media && typeof media.addEventListener === "function") {
      media.addEventListener("change", (event) => {
        try {
          if (globalThis.localStorage?.getItem("keeps-theme")) return;
        } catch {
          return;
        }
        this.theme = event.matches ? "light" : "dark";
        this.applyTheme();
      });
    }
  }

  private applyTheme(): void {
    this.ownerDocument.documentElement.dataset["theme"] = this.theme;
    // The toggle shows the CURRENT theme (moon in the dark) with a label.
    const button = this.querySelector(".theme-toggle");
    if (button) {
      button.setAttribute(
        "aria-label",
        this.theme === "dark" ? "Switch to light theme" : "Switch to dark theme",
      );
      button.innerHTML = `${THEME_ICONS[this.theme] ?? ""}<span>${this.theme === "dark" ? "Dark mode" : "Light mode"}</span>`;
    }
  }

  private toggleTheme(): void {
    this.theme = this.theme === "dark" ? "light" : "dark";
    try {
      globalThis.localStorage?.setItem("keeps-theme", this.theme);
    } catch {
      // A stored theme is a nicety; the toggle still works for the session.
    }
    buzz("tap");
    this.applyTheme();
  }

  disconnectedCallback(): void {
    this.clearToastTimer();
    this.unsub?.();
    this.labelsUnsub?.();
    if (this.dueTimer !== undefined) {
      window.clearInterval(this.dueTimer);
      this.dueTimer = undefined;
    }
    this.ownerDocument.removeEventListener("visibilitychange", this.onVisible);
    this.ownerDocument.removeEventListener("paste", this.onPagePaste);
    this.ownerDocument.defaultView?.removeEventListener("hashchange", this.onHashChange);
  }

  private requireLabels(): LabelsStore {
    if (!this.labels) throw new Error("keeps-app: connect() first");
    return this.labels;
  }

  private labelNameMap(): Record<string, string> {
    const map: Record<string, string> = {};
    for (const l of this.labelCache) map[l.id] = l.name;
    return map;
  }

  private labelColorMap(): Record<string, string> {
    const map: Record<string, string> = {};
    for (const l of this.labelCache) map[l.id] = l.color;
    return map;
  }

  private labelOptions(): LabelOption[] {
    return this.labelCache.map((l) => ({ id: l.id, name: l.name }));
  }

  private applyLabelFilter(notes: Note[]): Note[] {
    if (!this.activeLabelId) return notes;
    return notes.filter((n) => (n.labelIds ?? []).includes(this.activeLabelId as string));
  }

  /**
   * Ideas get their own view: Ideas keeps notes with an ideas label, and
   * Notes leaves them out (unless a label filter is picking explicitly).
   */
  private applyIdeasSplit(notes: Note[]): Note[] {
    if (this.view !== "notes" && this.view !== "ideas") return notes;
    if (this.view === "notes" && this.activeLabelId) return notes;
    const ideasIds = new Set(
      this.labelCache.filter((l) => isIdeasLabelName(l.name)).map((l) => l.id),
    );
    const isIdea = (n: Note): boolean => (n.labelIds ?? []).some((id) => ideasIds.has(id));
    return notes.filter((n) => (this.view === "ideas" ? isIdea(n) : !isIdea(n)));
  }

  setSyncStatus(status: SyncStatus): void {
    this.lastSyncStatus = status;
    this.renderSyncStatus();
  }

  private renderSyncStatus(): void {
    // Panel views (devices/labels/settings) have no banner element.
    const el = this.querySelector(".sync-status");
    if (!el) return;
    el.classList.toggle("is-syncing", this.lastSyncStatus === "syncing");
    if (this.lastSyncStatus === "auth") {
      // A dead Access session never heals by retrying: offer the way out.
      el.innerHTML = isDesktop()
        ? `Not signed in — <button data-reauth>Sign in with your browser</button>`
        : `Session expired — <button data-reauth>Sign in again</button>`;
      return;
    }
    el.textContent =
      this.lastSyncStatus === "idle"
        ? ""
        : this.lastSyncStatus === "syncing"
          ? "Syncing…"
          : this.lastSyncStatus === "offline"
            ? "Offline — changes saved locally"
            : this.lastSyncStatus === "failed"
              ? "Sync failed — will retry on next change"
              : "Sync error — will retry";
  }

  /**
   * Shed the cached shell and its worker, then reload into the network so
   * Access re-issues the session cookie and sync converges. Every step is
   * best-effort — the reload is what matters.
   */
  private async reauthenticate(): Promise<void> {
    // The Mac app signs in through the browser once, then stays signed in.
    if (desktopSignIn()) return;
    const view = this.ownerDocument.defaultView;
    try {
      const regs = (await view?.navigator.serviceWorker?.getRegistrations()) ?? [];
      await Promise.all(regs.map((reg) => reg.unregister()));
      const names = (await view?.caches?.keys()) ?? [];
      await Promise.all(names.map((name) => view?.caches?.delete(name)));
    } catch {
      // Cleanup failed; the reload below still forces a fresh login.
    }
    try {
      view?.location.reload();
    } catch {
      // Non-navigating environments (tests) have no reload.
    }
  }

  private toastHtml(): string {
    if (!this.toast) return "";
    const action = this.toast.undo
      ? `<button data-toast="undo">Undo</button>`
      : this.toast.viewId
        ? `<button data-toast="view" data-id="${escapeHtml(this.toast.viewId)}">View</button>`
        : "";
    return `<div class="toast" role="status"><span>${escapeHtml(this.toast.message)}</span>${action}</div>`;
  }

  private renderToast(): void {
    this.querySelector(".toast")?.remove();
    if (this.toast) this.insertAdjacentHTML("beforeend", this.toastHtml());
  }

  private clearToastTimer(): void {
    if (this.toastTimer !== undefined) {
      clearTimeout(this.toastTimer);
      this.toastTimer = undefined;
    }
  }

  private dismissToast(): void {
    this.clearToastTimer();
    this.toast = null;
    this.pendingDelete = null;
    this.querySelector(".toast")?.remove();
  }

  private showToast(message: string, deleted: Note | null): void {
    this.clearToastTimer();
    this.toast = { message, undo: deleted !== null };
    this.pendingDelete = deleted;
    this.renderToast();
    this.toastTimer = setTimeout(() => this.dismissToast(), this.undoMs);
  }

  /** Notes whose reminders are due and not yet announced. */
  private async checkDueNow(): Promise<void> {
    const store = this.requireStore();
    const notes = (await store.list("notes")).concat(await store.list("archive"));
    this.checkDue(notes);
  }

  private checkDue(notes: Note[]): void {
    const now = Date.now();
    const due = notes
      .filter(
        (n) =>
          !n.deleted &&
          n.reminderAt !== null &&
          n.reminderAt <= now &&
          !this.dueFired.has(`${n.id}@${n.reminderAt}`),
      )
      .sort((a, b) => (b.reminderAt ?? 0) - (a.reminderAt ?? 0));
    const first = due[0];
    if (!first?.reminderAt) return;
    this.dueFired.add(`${first.id}@${first.reminderAt}`);
    this.clearToastTimer();
    this.toast = {
      message: `Reminder: ${first.title || "Untitled note"}`,
      undo: false,
      viewId: first.id,
    };
    this.pendingDelete = null;
    this.renderToast();
    this.toastTimer = setTimeout(() => this.dismissToast(), 10_000);
  }

  private async openNoteById(id: string): Promise<void> {
    const note = await this.requireStore().get(id);
    if (!note || note.deleted) return;
    this.openEditor(id, {
      title: note.title,
      body: note.body,
      color: note.color,
      labelIds: note.labelIds,
      reminderAt: note.reminderAt,
      repeat: note.repeat,
      checklist: note.checklist,
      attachments: note.attachments,
    });
  }

  private async onUndoDelete(): Promise<void> {
    const snapshot = this.pendingDelete;
    this.dismissToast();
    if (!snapshot) return;
    await this.requireStore().put(snapshot);
    buzz("tap");
    this.sync?.schedulePush();
  }

  private async onExport(): Promise<void> {
    const json = await this.requireStore().exportJson();
    const doc = this.ownerDocument;
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = doc.createElement("a");
    link.href = url;
    link.download = "keeps-export.json";
    doc.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  private async onImportFile(input: HTMLInputElement): Promise<void> {
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    let text: string;
    try {
      text = await file.text();
      await this.requireStore().importJson(text);
    } catch {
      buzz("error");
      this.showToast("Import failed — invalid file", null);
      return;
    }
    buzz("confirm");
    this.sync?.schedulePush();
  }

  private requireStore(): Store & DrawingStore {
    if (!this.store) throw new Error("keeps-app: connect() first");
    return this.store;
  }

  private async refresh(): Promise<void> {
    const store = this.requireStore();
    this.labelCache = this.requireLabels().all();
    if (this.activeLabelId && !this.labelCache.some((l) => l.id === this.activeLabelId)) {
      this.activeLabelId = null;
    }
    const found = this.query
      ? await store.search(this.query, this.view, this.labelNameMap())
      : await store.list(this.view);
    const notes = this.applyIdeasSplit(this.applyLabelFilter(found));
    const counts: Record<string, number> = {};
    for (const n of await store.all()) {
      if (n.deleted) continue;
      for (const id of n.labelIds ?? []) counts[id] = (counts[id] ?? 0) + 1;
    }
    this.labelCounts = counts;
    const doc = this.ownerDocument;
    const searchHadFocus =
      doc.activeElement?.classList?.contains("search") ?? false;
    // renderShell rebuilds innerHTML, which would destroy an open editor
    // or composer draft the moment a background sync lands. Stash the
    // live field values and restore them after. (Undo history inside the
    // editor resets; the text itself survives.)
    const stash = this.stashDialogs();
    this.renderShell();
    this.renderGrid(notes);
    if (this.view === "devices") {
      await this.paintDevices();
    }
    if (this.view === "settings") {
      await this.paintAutostart();
    }
    this.restoreDialogs(stash);
    void this.paintDrawings().catch((error) => {
      console.error("[keeps] paint drawings failed:", error);
    });
    void this.checkDueNow();
    if (searchHadFocus) {
      const input = this.querySelector<HTMLInputElement>(".search");
      input?.focus();
      input?.setSelectionRange(input.value.length, input.value.length);
    }
  }

  private stashDialogs(): {
    editor: NoteDraft | null;
    composer: { title: string; body: string } | null;
  } {
    // The whole draft, staged photos and checklist rows included.
    const editor =
      this.querySelector(".editor") === null ? null : this.editor().draft();
    const composer = !this.composerOpen
      ? null
      : {
          title: "",
          body: this.querySelector<HTMLTextAreaElement>(".composer-body")?.value ?? "",
        };
    return { editor, composer };
  }

  private restoreDialogs(stash: {
    editor: NoteDraft | null;
    composer: { title: string; body: string } | null;
  }): void {
    if (stash.editor) {
      (
        this.querySelector("note-editor") as unknown as {
          open: (draft: NoteDraft, labels?: LabelOption[], opts?: { idea?: boolean }) => void;
        }
        // An idea stays an idea across a background re-render (creating
        // the Ideas label itself triggers one): placeholder, body focus.
      ).open(stash.editor, this.labelOptions(), this.ideaEditor ? { idea: true } : undefined);
    }
    if (stash.composer && this.composerOpen) {
      const body = this.querySelector<HTMLTextAreaElement>(".composer-body");
      if (body) {
        body.value = stash.composer.body;
        fitBody(body);
      }
    }
  }

  private renderShell(): void {
    const showComposer = this.view === "notes" || this.view === "reminders";
    this.innerHTML = `
      <header class="topbar">
        <button class="nav-toggle" data-nav="toggle" aria-label="Toggle navigation (M)" title="Menu (M)" aria-expanded="${this.navOpen}">${NAV_ICON}</button>
        <div class="search-wrap">
          <input class="search" placeholder="Search notes  ( / )" aria-label="Search notes" value="${escapeHtml(this.query)}" />
        </div>
        ${this.isBucketView() ? `<button class="layout-toggle" data-layout-toggle aria-label="${this.listMode ? "Grid view" : "List view"}" title="${this.listMode ? "Grid view" : "List view"}">${this.listMode ? GRID_ICON : LIST_ICON}</button>` : ""}
        <button class="idea-note" data-idea aria-label="New idea" title="New idea (I)">${IDEA_ICON}<span>Idea</span></button>
        <button class="new-note" data-new="open">${this.view === "reminders" ? "+ New reminder" : this.view === "sketches" ? "+ New sketch" : "+ New"}</button>
      </header>
      <div class="layout${this.navOpen ? " nav-open" : ""}">
        <nav class="sidebar" aria-label="Views">
          ${VIEWS.map((v) => {
            const droppable = v.id === "notes" || v.id === "archive" || v.id === "trash";
            return `<button data-view="${v.id}"${droppable ? ` data-drop="${v.id}"` : ""}${v.id === this.view ? ' aria-current="page"' : ""}>${ICONS[v.id]}<span>${v.label}</span></button>`;
          }).join("")}
          <div class="sidebar-footer">
            <button class="theme-toggle" data-theme-toggle></button>
            <div class="nav-hint"><kbd>M</kbd> menu · <kbd>/</kbd> search</div>
          </div>
        </nav>
        <main class="content">
          ${this.panelHtml(showComposer)}
        </main>
      </div>
      ${this.toastHtml()}
      <note-editor></note-editor>
      <drawing-dialog></drawing-dialog>`;
    this.applyTheme();
    this.renderSyncStatus();
  }

  private isBucketView(): boolean {
    return (
      this.view === "notes" ||
      this.view === "ideas" ||
      this.view === "sketches" ||
      this.view === "reminders" ||
      this.view === "archive" ||
      this.view === "trash"
    );
  }

  private panelHtml(showComposer: boolean): string {
    if (this.view === "devices") return this.devicesHtml();
    if (this.view === "labels") return this.labelsHtml();
    if (this.view === "settings") return this.settingsHtml();
    return `${showComposer ? this.composerHtml() : ""}
      <div class="sync-status" role="status"></div>
      <div class="grid${this.listMode ? " is-list" : ""}"></div>`;
  }

  private composerHtml(): string {
    if (!this.composerOpen) {
      return `<button class="composer-closed" data-composer="open">Take a note…</button>`;
    }
    return `
      <div class="composer">
        <textarea class="composer-body" placeholder="Take a note..."></textarea>
        <div class="composer-row">
          <span class="editor-spacer"></span>
          <button data-composer="close">Close</button>
          <button data-composer="save">Save</button>
        </div>
      </div>`;
  }

  private devicesHtml(): string {
    return `
      <div class="devices">
        <div class="devices-head">
          <h2>Devices</h2>
          <button data-device-action="refresh">Refresh</button>
        </div>
        <p class="devices-sub">Each phone gets its own login. Revoking one
        signs out that phone without affecting anything else.</p>
        <div class="device-list"></div>
        <div class="devices-status" role="status"></div>
      </div>`;
  }

  /** Label manager: filter, rename, delete, create — with live counts. */
  private labelsHtml(): string {
    const counts = this.labelCounts;
    const rows = this.labelCache
      .map((l) =>
        this.editingLabelId === l.id
          ? `<div class="label-row" data-label-row="${escapeHtml(l.id)}">
               ${TAG_ICON}
               <input class="label-rename-input" value="${escapeHtml(l.name)}" maxlength="120" aria-label="Label name" />
               <button data-label-rename-save="${escapeHtml(l.id)}">Save</button>
               <button data-label-rename-cancel>Cancel</button>
             </div>`
          : `<div class="label-row" data-label-row="${escapeHtml(l.id)}" data-drop-label="${escapeHtml(l.id)}">
               <button data-label-filter="${escapeHtml(l.id)}"${l.id === this.activeLabelId ? ' aria-current="page" class="is-active"' : ""}>${TAG_ICON}<span>${escapeHtml(l.name)}</span><span class="label-count">${counts[l.id] ?? 0}</span></button>
               <button data-label-copy="${escapeHtml(l.id)}" title="Copy every note with this label as markdown">Copy</button>
               <button data-label-rename="${escapeHtml(l.id)}" title="Rename label">Rename</button>
               <button data-label-delete="${escapeHtml(l.id)}" title="Delete label">Delete</button>
             </div>`,
      )
      .join("");
    return `
      <div class="panel">
        <div class="panel-head"><h2>Labels</h2></div>
        <p class="panel-sub">Filter the grid, rename, or delete. Drop a note
        on a label to file it there.</p>
        <div class="label-list" aria-label="Labels">${rows || `<div class="empty">No labels yet.</div>`}</div>
        <div class="label-create-row">
          <input class="label-create-input" placeholder="New label" maxlength="120" aria-label="New label name" />
          <button data-label-create>Create</button>
        </div>
      </div>`;
  }

  private settingsHtml(): string {
    return `
      <div class="panel">
        <div class="panel-head"><h2>Settings</h2></div>
        <div class="setting-row">
          <div><strong>Backup</strong><p class="panel-sub">Download every note as JSON, or restore from a backup file.</p></div>
          <div class="setting-actions">
            <button data-export>Export</button>
            <button data-import>Import</button>
            <input class="import-file" type="file" accept="application/json,.json" hidden />
          </div>
        </div>
        ${isDesktop() ? `
        <div class="setting-row">
          <div><strong>Start at Login</strong><p class="panel-sub">Open Keeps when you log in. Off unless you turn it on.</p></div>
          <div class="setting-actions">
            <label><input type="checkbox" data-autostart /> <span data-autostart-state>…</span></label>
          </div>
        </div>` : ""}
        <div class="setting-row">
          <div><strong>Shortcuts</strong><p class="panel-sub"><kbd>M</kbd> menu · <kbd>/</kbd> search · <kbd>Ctrl/⌘ Enter</kbd> save a note · <kbd>Ctrl/⌘ Z</kbd> undo in the editor.</p></div>
        </div>
        <div class="setting-row">
          <div><strong>About</strong><p class="panel-sub">Keeps is open source.</p></div>
          <div class="setting-actions">
            <a href="https://github.com/chris-straka/ccez-keeps" target="_blank" rel="noopener">GitHub</a>
          </div>
        </div>
      </div>`;
  }

  private requireDevices(): DevicesClient {
    if (!this.devices) throw new Error("keeps-app: connect() first");
    return this.devices;
  }

  /** Fill the Start-at-Login checkbox (Mac app settings only). */
  private async paintAutostart(): Promise<void> {
    const box = this.querySelector<HTMLInputElement>("[data-autostart]");
    if (!box) return;
    const state = this.querySelector("[data-autostart-state]");
    try {
      const on = await desktopAutostart();
      box.checked = on === true;
      box.disabled = on === null;
      if (state) state.textContent = on === null ? "" : on ? "On" : "Off";
    } catch {
      if (state) state.textContent = "Couldn't read the login setting.";
    }
  }

  private async onAutostartToggle(box: HTMLInputElement): Promise<void> {
    const want = box.checked;
    box.disabled = true;
    const ok = await desktopSetAutostart(want);
    box.disabled = false;
    box.checked = ok ? want : !want;
    const state = this.querySelector("[data-autostart-state]");
    if (state) state.textContent = ok ? (want ? "On" : "Off") : "Couldn't change the login setting.";
    buzz(ok ? "tap" : "error");
  }

  private setDevicesStatus(text: string): void {
    const el = this.querySelector(".devices-status");
    if (el) el.textContent = text;
  }

  private static formatTime(ts: number): string {
    if (!Number.isFinite(ts) || ts <= 0) return "never";
    return new Date(ts).toLocaleString();
  }

  /** Render the cached device list; fetches once per open/refresh. */
  private async paintDevices(): Promise<void> {
    const list = this.querySelector(".device-list");
    if (!list) return;
    if (this.devicesCache === null) {
      try {
        this.devicesCache = await this.requireDevices().list();
      } catch {
        buzz("error");
        list.innerHTML = `<div class="empty">Couldn't load devices. Check your connection and refresh.</div>`;
        return;
      }
    }
    const doc = this.ownerDocument;
    list.textContent = "";
    if (this.devicesCache.length === 0) {
      const empty = doc.createElement("div");
      empty.className = "empty";
      empty.textContent = "No phones enrolled yet.";
      list.appendChild(empty);
      return;
    }
    for (const d of this.devicesCache) {
      const row = doc.createElement("div");
      row.className = "device-row";
      row.dataset["id"] = d.id;
      row.innerHTML = d.revoked
        ? `<span class="device-name is-revoked">${escapeHtml(d.deviceName || "Unnamed phone")}</span>
           <span class="device-meta">added ${escapeHtml(KeepsApp.formatTime(d.createdAt))}</span>
           <span class="device-badge">Revoked</span>`
        : `<input class="device-name" value="${escapeHtml(d.deviceName)}" aria-label="Device name" maxlength="120" />
           <span class="device-meta">last seen ${escapeHtml(KeepsApp.formatTime(d.lastSeenAt))}</span>
           <button data-device-action="rename">Rename</button>
           <button data-device-action="revoke">Revoke</button>`;
      list.appendChild(row);
    }
  }

  /** Two-step empty-trash: arm on first click, delete on second. */
  private async onEmptyTrash(): Promise<void> {
    if (!this.emptyArmed) {
      this.emptyArmed = true;
      buzz("tap");
      await this.refresh();
      window.clearTimeout(this.emptyTrashTimer);
      this.emptyTrashTimer = window.setTimeout(() => {
        this.emptyArmed = false;
        void this.refresh();
      }, 5000);
      return;
    }
    window.clearTimeout(this.emptyTrashTimer);
    this.emptyArmed = false;
    try {
      const trash = await this.requireStore().list("trash");
      for (const note of trash) await this.sync?.deleteForever(note.id, note);
      buzz("destructive");
    } catch {
      buzz("error");
      const el = this.querySelector(".sync-status");
      if (el) el.textContent = "Connect to finish emptying trash";
    }
    await this.refresh();
  }

  private async onDeviceAction(button: HTMLElement, action: string): Promise<void> {
    if (action === "refresh") {
      buzz("tap");
      this.devicesCache = null;
      await this.refresh();
      return;
    }
    const row = button.closest(".device-row") as HTMLElement | null;
    const id = row?.dataset["id"];
    if (!id) return;
    try {
      if (action === "rename") {
        const name =
          row?.querySelector<HTMLInputElement>(".device-name")?.value ?? "";
        await this.requireDevices().rename(id, name);
        buzz("confirm");
        this.setDevicesStatus("Renamed.");
      } else if (action === "revoke") {
        await this.requireDevices().revoke(id);
        buzz("destructive");
        this.setDevicesStatus("Revoked — that phone is signed out.");
      } else {
        return;
      }
    } catch {
      buzz("error");
      this.setDevicesStatus("That didn't work. Check your connection and try again.");
      return;
    }
    // refresh() rebuilds the panel, so set the confirmation after it.
    const done =
      action === "rename" ? "Renamed." : "Revoked — that phone is signed out.";
    this.devicesCache = null;
    await this.refresh();
    this.setDevicesStatus(done);
  }

  private renderGrid(notes: Note[]): void {
    const grid = this.querySelector(".grid");
    if (!grid) return;
    grid.textContent = "";
    if (notes.length > 0) (grid as HTMLElement).style.setProperty("--cards", String(notes.length));
    else (grid as HTMLElement).style.removeProperty("--cards");
    const doc = this.ownerDocument;
    if (this.view === "trash" && notes.length > 0) {
      const head = doc.createElement("div");
      head.className = "trash-head";
      const count = doc.createElement("span");
      count.textContent = `${notes.length} item${notes.length === 1 ? "" : "s"}`;
      const empty = doc.createElement("button");
      empty.dataset["emptyTrash"] = "";
      empty.textContent = this.emptyArmed ? "Click again to confirm" : "Empty trash";
      head.append(count, empty);
      grid.appendChild(head);
    }
    if (this.activeLabelId) {
      const name = this.labelNameMap()[this.activeLabelId] ?? "Label";
      const chip = doc.createElement("div");
      chip.className = "filter-chip-row";
      chip.innerHTML = `<button class="filter-chip" data-label-filter="${escapeHtml(this.activeLabelId)}">${TAG_ICON}<span>${escapeHtml(name)}</span><span aria-hidden="true">×</span></button><button class="filter-copy" data-label-copy="${escapeHtml(this.activeLabelId)}" title="Copy every note with this label as markdown">Copy as markdown</button>`;
      grid.appendChild(chip);
    }
    const names = this.labelNameMap();
    const colors = this.labelColorMap();
    for (const note of notes) {
      const el = doc.createElement("note-card");
      (el as unknown as { labelNames: Record<string, string> }).labelNames = names;
      (el as unknown as { labelColors: Record<string, string> }).labelColors = colors;
      (el as unknown as { note: Note }).note = note;
      el.setAttribute("draggable", "true");
      el.dataset["noteId"] = note.id;
      grid.appendChild(el);
    }
    if (notes.length === 0) {
      const empty = doc.createElement("div");
      empty.className = "empty";
      empty.textContent =
        this.view === "trash"
          ? "Trash is empty"
          : this.view === "reminders"
            ? "No upcoming reminders"
            : this.view === "ideas"
              ? "No ideas yet"
              : this.view === "sketches"
                ? "No sketches yet"
                : "No notes yet";
      grid.appendChild(empty);
    }
    this.layoutMasonry(grid as HTMLElement);
  }

  /**
   * Keep-style masonry on top of the CSS grid: 1px rows, each child spans
   * its own height plus the gap, so short cards pack under short cards
   * instead of waiting for the row's tallest. DOM order (and so keyboard
   * and drag order) stays row-major. No-op in list mode and without
   * ResizeObserver (tests, old browsers): plain grid rows still work.
   */
  private layoutMasonry(grid: HTMLElement): void {
    this.masonry?.disconnect();
    this.masonry = undefined;
    if (this.listMode || typeof ResizeObserver === "undefined") return;
    grid.classList.add("is-masonry");
    const gap = parseFloat(getComputedStyle(grid).columnGap) || 0;
    const span = (el: Element): void => {
      const h = el.getBoundingClientRect().height;
      (el as HTMLElement).style.gridRowEnd = `span ${Math.max(1, Math.ceil(h + gap))}`;
    };
    this.masonry = new ResizeObserver((entries) => {
      for (const entry of entries) span(entry.target);
    });
    for (const child of grid.children) this.masonry.observe(child);
  }

  /**
   * One tap to an idea: a new note already carrying the Ideas label (an
   * existing one under any spelling, else created), body focused for
   * dictation. Closing an empty idea saves nothing, like any new note.
   */
  openIdea(): void {
    const labels = this.requireLabels();
    const ideas =
      labels.all().find((l) => isIdeasLabelName(l.name)) ?? labels.create(IDEAS_LABEL_NAME);
    this.labelCache = labels.all();
    buzz("tap");
    this.openEditor(
      null,
      { title: "", body: "", color: "default", labelIds: [ideas.id] },
      { idea: true },
    );
  }

  private editor(): NoteEditor {
    return this.querySelector("note-editor") as unknown as NoteEditor;
  }

  private openEditor(
    id: string | null,
    draft: NoteDraft,
    opts?: { focusReminder?: boolean; idea?: boolean },
  ): void {
    this.editingId = id;
    this.ideaEditor = opts?.idea === true;
    (
      this.querySelector("note-editor") as unknown as {
        open: (
          draft: NoteDraft,
          labels?: LabelOption[],
          opts?: { focusReminder?: boolean; idea?: boolean },
        ) => void;
      }
    ).open(draft, this.labelOptions(), opts);
  }

  /**
   * Every live note with the label, as the same markdown `keeps export
   * --label` prints, onto the clipboard for pasting into an agent.
   */
  private async copyLabelMarkdown(id: string): Promise<void> {
    const label = this.labelCache.find((l) => l.id === id);
    if (!label) return;
    // Select against just this label so a duplicate name can't pick a
    // different one; format with all labels so other tags still print.
    const notes = select(
      { notes: await this.requireStore().all(), labels: [label], cursor: 0 },
      { label: label.name },
    );
    if (notes.length === 0) {
      this.showToast(`No notes labelled ${label.name}`, null);
      return;
    }
    try {
      await this.ownerDocument.defaultView!.navigator.clipboard.writeText(
        formatMarkdown(notes, this.labelCache),
      );
    } catch {
      buzz("error");
      this.showToast("Couldn't copy to the clipboard", null);
      return;
    }
    buzz("confirm");
    this.showToast(
      `Copied ${notes.length} note${notes.length === 1 ? "" : "s"} labelled ${label.name}`,
      null,
    );
  }

  private onLabelClick(button: HTMLElement): boolean {
    const ds = (button as HTMLElement).dataset;
    if (ds["labelCreate"] !== undefined) {
      const input = this.querySelector<HTMLInputElement>(".label-create-input");
      const name = input?.value.trim() ?? "";
      if (name.length === 0) return true;
      try {
        this.requireLabels().create(name);
        buzz("confirm");
      } catch {
        buzz("error");
      }
      void this.refresh();
      return true;
    }
    const copyId = ds["labelCopy"];
    if (copyId !== undefined) {
      void this.copyLabelMarkdown(copyId);
      return true;
    }
    const filterId = ds["labelFilter"];
    if (filterId !== undefined) {
      this.activeLabelId = filterId === this.activeLabelId ? null : filterId;
      buzz("tap");
      // Filtering shows the grid, wherever it was picked.
      if (this.view === "labels" || this.view === "settings" || this.view === "devices") {
        this.view = "notes";
        this.setHash("notes");
      }
      void this.refresh();
      return true;
    }
    const renameId = ds["labelRename"];
    if (renameId !== undefined) {
      this.editingLabelId = renameId;
      void this.refresh();
      return true;
    }
    if (ds["labelRenameCancel"] !== undefined) {
      this.editingLabelId = null;
      void this.refresh();
      return true;
    }
    const renameSaveId = ds["labelRenameSave"];
    if (renameSaveId !== undefined) {
      const input = this.querySelector<HTMLInputElement>(".label-rename-input");
      const name = input?.value.trim() ?? "";
      this.editingLabelId = null;
      if (name.length > 0) {
        try {
          this.requireLabels().rename(renameSaveId, name);
          buzz("confirm");
        } catch {
          buzz("error");
        }
      }
      void this.refresh();
      return true;
    }
    const deleteId = ds["labelDelete"];
    if (deleteId !== undefined) {
      if (this.activeLabelId === deleteId) this.activeLabelId = null;
      this.requireLabels().remove(deleteId);
      buzz("destructive");
      void this.refresh();
      return true;
    }
    return false;
  }

  private onClick(event: MouseEvent): void {
    const target = event.target as HTMLElement;
    if (target.closest("[data-theme-toggle]")) {
      this.toggleTheme();
      return;
    }
    if (target.closest("[data-reauth]")) {
      void this.reauthenticate();
      return;
    }
    const navBtn = target.closest("[data-nav]");
    if (navBtn) {
      // Class toggle only: a full refresh would wipe an open editor,
      // the composer draft, and search focus. renderShell() still stamps
      // the persisted navOpen on full re-renders.
      this.toggleNav();
      return;
    }
    if (target.closest("[data-idea]")) {
      this.openIdea();
      return;
    }
    const newBtn = target.closest("[data-new]");
    if (newBtn && this.view === "ideas") {
      this.openIdea();
      return;
    }
    if (newBtn && this.view === "sketches") {
      this.dispatchEvent(new CustomEvent("drawing-open"));
      return;
    }
    if (newBtn) {
      // From the agenda the new note is a reminder: land on its time field.
      this.openEditor(
        null,
        { title: "", body: "", color: "default" },
        this.view === "reminders" ? { focusReminder: true } : undefined,
      );
      return;
    }
    const layoutBtn = target.closest("[data-layout-toggle]");
    if (layoutBtn) {
      this.listMode = !this.listMode;
      try {
        globalThis.localStorage?.setItem("keeps-list", this.listMode ? "1" : "0");
      } catch {
        // Layout sticks for the session; persistence is a nicety.
      }
      buzz("tap");
      void this.refresh();
      return;
    }
    const viewBtn = target.closest("[data-view]");
    if (viewBtn) {
      const id = (viewBtn as HTMLElement).dataset["view"] as NoteView;
      this.editingId = null;
      // Mobile overlays the drawer; desktop keeps it open.
      if (this.isNarrow()) this.navOpen = false;
      this.view = id;
      if (id === "devices") this.devicesCache = null;
      this.emptyArmed = false;
      window.clearTimeout(this.emptyTrashTimer);
      this.setHash(id);
      void this.refresh();
      return;
    }
    if (target.closest("[data-empty-trash]")) {
      void this.onEmptyTrash();
      return;
    }
    const toastBtn = target.closest("[data-toast]");
    if (toastBtn) {
      const kind = (toastBtn as HTMLElement).dataset["toast"];
      if (kind === "undo") {
        void this.onUndoDelete();
      } else if (kind === "view") {
        const id = (toastBtn as HTMLElement).dataset["id"] ?? "";
        this.dismissToast();
        if (id) void this.openNoteById(id);
      } else {
        this.dismissToast();
      }
      return;
    }
    const exportBtn = target.closest("[data-export]");
    if (exportBtn) {
      void this.onExport();
      return;
    }
    const importBtn = target.closest("[data-import]");
    if (importBtn) {
      this.querySelector<HTMLInputElement>(".import-file")?.click();
      return;
    }
    const deviceBtn = target.closest("[data-device-action]");
    if (deviceBtn) {
      void this.onDeviceAction(
        deviceBtn as HTMLElement,
        (deviceBtn as HTMLElement).dataset["device-action"] ?? "",
      );
      return;
    }
    const labelBtn = target.closest(
      '[data-label-create],[data-label-copy],[data-label-filter],[data-label-rename],[data-label-rename-save],[data-label-rename-cancel],[data-label-delete]',
    );
    if (labelBtn && this.onLabelClick(labelBtn as HTMLElement)) return;
    const composerBtn = target.closest("[data-composer]");
    if (composerBtn) {
      const action = (composerBtn as HTMLElement).dataset["composer"];
      if (action === "open") {
        this.composerOpen = true;
        void this.refresh();
      } else if (action === "close") {
        this.composerOpen = false;
        void this.refresh();
      } else if (action === "save") {
        void this.saveComposer();
      }
    }
  }

  /** Cmd/Ctrl+Enter in the inline composer saves it, like the editor. */
  private onKeyDown(event: KeyboardEvent): void {
    const target = event.target as HTMLElement;
    if (!target.closest?.(".composer")) return;
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void this.saveComposer();
    }
  }

  /**
   * The inline composer has no photo row: an image pasted into it moves
   * the draft into the full editor with the image attached.
   */
  private onComposerPaste(event: ClipboardEvent): void {
    if (!(event.target as HTMLElement).closest?.(".composer")) return;
    const images = clipboardImages(event.clipboardData);
    if (images.length === 0) return;
    event.preventDefault();
    const body = this.querySelector<HTMLTextAreaElement>(".composer-body")?.value ?? "";
    this.composerOpen = false;
    void this.refresh().then(() => {
      this.openEditor(null, { title: "", body, color: "default" });
      void this.editor().attachFiles(images);
    });
  }

  /**
   * An image pasted with nothing to type in (the home page, owner
   * 2026-11-10) starts a new note holding it. Fields, the composer and an
   * open editor handle their own pastes.
   */
  private onPagePaste = (event: Event): void => {
    const e = event as ClipboardEvent;
    if (e.defaultPrevented) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest?.("input, textarea, [contenteditable], .composer, .editor, dialog")) return;
    if (this.querySelector(".editor")) return;
    const images = clipboardImages(e.clipboardData);
    if (images.length === 0) return;
    e.preventDefault();
    this.openEditor(null, { title: "", body: "", color: "default" });
    void this.editor().attachFiles(images);
  };

  private onChange(event: Event): void {
    const target = event.target as HTMLElement;
    if (target.classList.contains("import-file")) {
      void this.onImportFile(target as HTMLInputElement);
    }
    if (target.matches?.("[data-autostart]")) {
      void this.onAutostartToggle(target as HTMLInputElement);
    }
  }

  /** Drag cards onto sidebar views or label rows to file them there. */
  private onDragStart(event: Event): void {
    const e = event as DragEvent;
    const card = (e.target as HTMLElement).closest("note-card") as HTMLElement | null;
    const id = card?.dataset["noteId"];
    if (!id || !e.dataTransfer) return;
    e.dataTransfer.setData("text/plain", id);
    e.dataTransfer.effectAllowed = "move";
  }

  private dropTarget(el: HTMLElement | null): HTMLElement | null {
    return el?.closest("[data-drop],[data-drop-label]") as HTMLElement | null;
  }

  private onDragOver(event: Event): void {
    const e = event as DragEvent;
    if (!e.dataTransfer) return;
    const t = this.dropTarget(e.target as HTMLElement);
    if (t) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      t.classList.add("is-drop");
      return;
    }
    const card = this.reorderTarget(e);
    if (!card) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    card.classList.add("is-drop", this.dropAfter(card, e) ? "drop-after" : "drop-before");
  }

  private onDragLeave(event: Event): void {
    const e = event as DragEvent;
    // Only clear when truly leaving the target (children bubble dragleave).
    const to = e.relatedTarget as Node | null;
    const clear = (t: HTMLElement | null) => {
      if (t && (!to || !t.contains(to))) {
        t.classList.remove("is-drop", "drop-before", "drop-after");
      }
    };
    clear(this.dropTarget(e.target as HTMLElement));
    clear(this.reorderTarget(e));
  }

  /** Card under the pointer during a note drag, if reordering applies. */
  private reorderTarget(e: DragEvent): HTMLElement | null {
    // Reminders sort by fire time; manual order only applies where
    // compareNotes does (notes/archive/trash, label-filtered included).
    if (this.view === "reminders") return null;
    const el = e.target as HTMLElement | null;
    const card = el?.closest?.("note-card") as HTMLElement | null;
    if (card) return card;
    // Gaps between cards (and past the row end) hit the grid itself:
    // resolve to the nearest card so those drops land somewhere sane.
    if (!el?.closest?.(".grid")) return null;
    return this.nearestCard(e.clientX, e.clientY);
  }

  /** Visible card whose center is closest to the point, if any. */
  private nearestCard(x: number, y: number): HTMLElement | null {
    let best: HTMLElement | null = null;
    let bestDist = Infinity;
    for (const node of this.querySelectorAll("note-card")) {
      const card = node as HTMLElement;
      const rect = card.getBoundingClientRect();
      const dx = x - (rect.left + rect.width / 2);
      const dy = y - (rect.top + rect.height / 2);
      const dist = dx * dx + dy * dy;
      if (dist < bestDist) {
        bestDist = dist;
        best = card;
      }
    }
    return best;
  }

  /** Insertion side from the pointer: x-midpoint in grid, y-midpoint in list. */
  private dropAfter(card: HTMLElement, e: DragEvent): boolean {
    const rect = card.getBoundingClientRect();
    if (this.listMode) return e.clientY > rect.top + rect.height / 2;
    // Gap drops above/below the card's row band sort before/after it;
    // drops over the card (or beside it in-band) split on x.
    if (e.clientY < rect.top) return false;
    if (e.clientY > rect.bottom) return true;
    return e.clientX > rect.left + rect.width / 2;
  }

  private async onDrop(event: DragEvent): Promise<void> {
    const t = this.dropTarget(event.target as HTMLElement);
    const id = event.dataTransfer?.getData("text/plain");
    this.querySelectorAll(".is-drop").forEach((el) =>
      el.classList.remove("is-drop", "drop-before", "drop-after"),
    );
    if (!t || !id) {
      await this.dropReorder(event, id);
      return;
    }
    event.preventDefault();
    const store = this.requireStore();
    const note = await store.get(id);
    if (!note || note.deleted) return;
    const labelId = t.dataset["dropLabel"];
    if (labelId !== undefined) {
      const labelIds = note.labelIds ?? [];
      if (!labelIds.includes(labelId)) {
        await store.put({ ...note, labelIds: [...labelIds, labelId], updatedAt: Date.now() });
        buzz("confirm");
      }
    } else if (t.dataset["drop"] === "trash") {
      await store.remove(id);
      buzz("destructive");
    } else if (t.dataset["drop"] === "archive" && !note.archived) {
      await store.put({ ...note, archived: true, updatedAt: Date.now() });
      buzz("confirm");
    } else if (t.dataset["drop"] === "notes" && (note.archived || note.deleted)) {
      await store.restore(id);
      buzz("confirm");
    } else {
      return;
    }
    this.sync?.schedulePush();
    await this.refresh();
  }

  /** Drop onto another card (or a grid gap near it): slot before/after it. */
  private async dropReorder(event: DragEvent, id: string | undefined): Promise<void> {
    if (!id) return;
    const card = this.reorderTarget(event);
    const targetId = card?.dataset["noteId"];
    if (!card || !targetId || targetId === id) return;
    event.preventDefault();
    const store = this.requireStore();
    const note = await store.get(id);
    if (!note || note.deleted) return;
    // Rendered DOM order is what the user sees: splice there, then
    // fractionate between the new neighbors (missing orders count as 0,
    // matching compareNotes; filtered views may share a slot with a
    // hidden neighbor and settle on the next drop).
    const ids = [...this.querySelectorAll("note-card")]
      .map((el) => (el as HTMLElement).dataset["noteId"] ?? "")
      .filter((v) => v.length > 0 && v !== id);
    const at = ids.indexOf(targetId);
    if (at === -1) return;
    ids.splice(this.dropAfter(card, event) ? at + 1 : at, 0, id);
    const pos = ids.indexOf(id);
    const prevId = pos > 0 ? ids[pos - 1] : undefined;
    const nextId = pos < ids.length - 1 ? ids[pos + 1] : undefined;
    const prev = prevId ? await store.get(prevId) : undefined;
    const next = nextId ? await store.get(nextId) : undefined;
    const prevOrder = prev?.order ?? 0;
    const nextOrder = next?.order ?? 0;
    const order =
      prev && next
        ? (prevOrder + nextOrder) / 2
        : prev
          ? prevOrder + 1
          : next
            ? nextOrder - 1
            : (note.order ?? 0);
    await store.put({ ...note, order, updatedAt: Date.now() });
    buzz("confirm");
    this.sync?.schedulePush();
    await this.refresh();
  }

  private onInput(event: Event): void {
    const target = event.target as HTMLElement;
    if (target.classList.contains("search")) {
      this.query = (target as HTMLInputElement).value;
      void this.refreshGridOnly();
    }
    // The composer grows with its note, like the editor, instead of scrolling a few lines.
    if (target.classList.contains("composer-body")) fitBody(target as HTMLTextAreaElement);
  }

  private async refreshGridOnly(): Promise<void> {
    const store = this.requireStore();
    const found = this.query
      ? await store.search(this.query, this.view, this.labelNameMap())
      : await store.list(this.view);
    this.renderGrid(this.applyLabelFilter(found));
  }

  private async saveComposer(): Promise<void> {
    const body = this.querySelector<HTMLTextAreaElement>(".composer-body")?.value ?? "";
    if (body.trim() === "") {
      this.composerOpen = false;
      await this.refresh();
      return;
    }
    const store = this.requireStore();
    const id = crypto.randomUUID();
    await store.put(newNote({ id, title: "", body, order: await store.topOrder() }));
    this.composerOpen = false;
    buzz("confirm");
    this.sync?.schedulePush();
    void this.nameNote(id);
  }

  /**
   * Titles name themselves (owner, 2026-11-10): after a save, a note whose
   * text changed, or that has no title yet, gets one from /api/title. The
   * answer lands only if the text is still what was named.
   */
  private async nameNote(id: string, previousText?: string): Promise<void> {
    const titleFor = this.sync?.titleFor;
    if (!titleFor) return;
    const store = this.requireStore();
    const note = await store.get(id);
    if (!note || note.deleted) return;
    const text = noteText(note);
    if (text.trim() === "") return;
    if (note.title !== "" && previousText === text) return;
    const title = await titleFor.call(this.sync, text).catch(() => null);
    if (!title) return;
    const now = await store.get(id);
    if (!now || now.deleted || noteText(now) !== text || now.title === title) return;
    await store.put({ ...now, title, updatedAt: Date.now() });
    this.sync?.schedulePush();
  }

  private async onCardAction(id: string, kind: CardActionKind): Promise<void> {
    const store = this.requireStore();
    const note = await store.get(id);
    if (!note) return;
    switch (kind) {
      case "open": {
        if (note.deleted) return;
        this.openEditor(id, {
          title: note.title,
          body: note.body,
          color: note.color,
          labelIds: note.labelIds,
          reminderAt: note.reminderAt,
          repeat: note.repeat,
          checklist: note.checklist,
          attachments: note.attachments,
        });
        return;
      }
      case "pin":
        await store.put({ ...note, pinned: !note.pinned, updatedAt: Date.now() });
        buzz("tap");
        break;
      case "archive":
        await store.put({ ...note, archived: !note.archived, updatedAt: Date.now() });
        buzz("tap");
        break;
      case "delete":
        await store.remove(id);
        buzz("destructive");
        this.showToast("Deleted", note);
        break;
      case "restore":
        await store.restore(id);
        buzz("tap");
        break;
      case "delete-forever": {
        try {
          await this.sync?.deleteForever(id, note);
          buzz("confirm");
        } catch {
          buzz("error");
          const el = this.querySelector(".sync-status");
          if (el) el.textContent = "Connect to finish deleting forever";
        }
        return;
      }
    }
    this.sync?.schedulePush();
  }

  private async onSave(draft: NoteDraft): Promise<void> {
    const store = this.requireStore();
    const extras =
      draft.labelIds !== undefined ||
      draft.reminderAt !== undefined ||
      draft.repeat !== undefined ||
      draft.checklist !== undefined ||
      draft.attachments !== undefined
        ? {
            ...(draft.labelIds !== undefined ? { labelIds: draft.labelIds } : {}),
            ...(draft.reminderAt !== undefined ? { reminderAt: draft.reminderAt } : {}),
            ...(draft.repeat !== undefined ? { repeat: draft.repeat } : {}),
            ...(draft.checklist !== undefined ? { checklist: draft.checklist } : {}),
            ...(draft.attachments !== undefined ? { attachments: draft.attachments } : {}),
          }
        : {};
    const hasContent =
      draft.title.trim() !== "" ||
      draft.body.trim() !== "" ||
      (draft.checklist ?? []).length > 0 ||
      (draft.attachments ?? []).length > 0;
    let savedId: string;
    let before: string | undefined;
    if (this.editingId) {
      const existing = await store.get(this.editingId);
      this.editingId = null;
      if (!existing) return;
      before = noteText(existing);
      savedId = existing.id;
      await store.put({ ...existing, ...draft, ...extras, updatedAt: Date.now() });
    } else {
      if (!hasContent) return;
      savedId = crypto.randomUUID();
      await store.put(
        newNote({ id: savedId, ...draft, ...extras, order: await store.topOrder() }),
      );
      // A new idea lands where it now lives (Notes no longer shows it).
      if (this.ideaEditor && this.view === "notes" && !this.activeLabelId) {
        this.view = "ideas";
        this.setHash("ideas");
        void this.refresh();
      }
    }
    buzz("confirm");
    this.sync?.schedulePush();
    void this.nameNote(savedId, before);
  }

  private async onDrawingSave(draft: DrawingDraft): Promise<void> {
    const store = this.requireStore();
    const id = crypto.randomUUID();
    const drawing: Drawing = {
      id,
      strokes: draft.strokes,
      updatedAt: Date.now(),
      deleted: false,
    };
    if (draft.strokes.length === 0) return;
    await store.putDrawing(drawing);
    buzz("confirm");
    // Attach to the open editor (the Draw button only exists there).
    const body = this.querySelector<HTMLTextAreaElement>(".editor-body");
    if (body) {
      const marker = `![drawing](${id})`;
      const caret = body.selectionStart ?? body.value.length;
      const prefix = body.value.length === 0 || body.value.endsWith("\n") ? "" : "\n";
      body.value = `${body.value.slice(0, caret)}${prefix}${marker}\n${body.value.slice(caret)}`;
      body.focus();
      body.dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      // Drawn from the Sketches view: the sketch is the note.
      await store.put(newNote({ id: crypto.randomUUID(), body: `![drawing](${id})`, order: await store.topOrder() }));
    }
    this.sync?.schedulePush();
  }

  /** Paint every drawing canvas in the grid from the local store. */
  private async paintDrawings(): Promise<void> {
    const store = this.requireStore();
    const canvases = this.querySelectorAll<HTMLCanvasElement>("canvas.drawing");
    for (const canvas of canvases) {
      const id = canvas.dataset["drawing"];
      if (!id) continue;
      const drawing = id ? await store.getDrawing(id) : undefined;
      if (!drawing || drawing.deleted) continue;
      const ctx = canvas.getContext("2d");
      if (!ctx) continue;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (const stroke of drawing.strokes) {
        if (stroke.points.length < 2) continue;
        ctx.strokeStyle = stroke.color;
        ctx.lineWidth = stroke.width * (canvas.width / 600);
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.beginPath();
        stroke.points.forEach((p, i) => {
          const x = p.x * canvas.width;
          const y = p.y * canvas.height;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();
      }
    }
  }
}

if (typeof customElements !== "undefined" && !customElements.get("keeps-app")) {
  customElements.define("keeps-app", KeepsApp);
}
