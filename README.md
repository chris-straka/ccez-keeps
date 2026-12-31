# [ccez-keeps](https://github.com/chris-straka/ccez-keeps)

A fast Google Keep clone: vanilla TS + Web Components SPA, local-first
(IndexedDB), syncing to Cloudflare Workers + D1, gated by Cloudflare Access.
Single user, no collaboration.

## Stack

| Layer | Choice |
|---|---|
| UI | Vanilla Web Components, light DOM, CSS-columns masonry |
| Local store | IndexedDB via `idb` (`web/store/idb-store.ts`) |
| Sync | Refresh on open, debounced uploads in `web/store/sync.ts`, LWW on `updatedAt` |
| API | Hono on a single Worker (`worker/`), Drizzle + D1 |
| Toolchain | Bun (`bun install`, `bun run build`, `bun run test`, `bunx tsc --noEmit`) |
| Deploy | `wrangler deploy` (Worker + static assets, one unit) |
| Auth | Cloudflare Access Allow (exact email), plus Worker JWT check |

## When Keeps syncs

Opening Keeps, returning to its window or tab, or signing in fetches changes
to notes, drawings and labels. Edits upload separately. A hidden tab only
sends pending changes. Offline edits retry when connectivity returns or
when you next open Keeps.

Android cancels the old 15-minute sync job on upgrade. Local reminders still
run. A reminder set on another device reaches the phone at the next sync,
so open Keeps on the phone to pick it up before it is due. App updates
still check GitHub separately.

## Ideas

The **Idea** button (web top bar, `I`, home-screen shortcut; Android top bar,
launcher long-press, widget; voice first on Android) saves a note labelled
Ideas in one tap. Ideas have their own tab (Android: Notes | Ideas under the
search bar; web: Ideas in the sidebar) and stay out of the Notes grid; a
drawer label filter still shows them. mediaforge reads those notes daily through the read-only
`GET /api/ideas` feed (contracts/api.md, docs/access.md).

## Sketches

Any note with a drawing in it, under **Sketches** (Android tab, web sidebar);
it stays in Notes too. New there opens the drawing canvas.
[ccez-launcher](https://github.com/chris-straka/ccez-launcher) sends what's
drawn on the phone's home screen with the action
`dev.cstraka.keeps.action.SKETCH`: the words it read as `EXTRA_TEXT`, the
strokes as `dev.cstraka.keeps.EXTRA_STROKES` (UTF-8 JSON, contracts/data.md).

## Agents (`keeps` CLI)

Agents read and clean up the owner's notes with `cli/keeps.ts`
(`~/.local/bin/keeps` on z runs it). An agent is just another enrolled
device: it sends a device token (`KEEPS_TOKEN`, or
`~/.config/ccez-keeps/token`, mode 600) and uses the same note sync as the
phone, so its edits merge by last-write-wins and show up everywhere.

```sh
keeps ls                    # live notes, newest first (--archived, --trash, --label NAME, --json)
keeps show 5f57 02fd        # full text; ids take unique prefixes
keeps export --label Ideas  # markdown of every match, for pasting into an agent
keeps rm 5f57 02fd          # trash (30-day retention, restorable in the app)
keeps rm --label Ideas      # trash everything with a label
keeps archive 5f57
keeps add --title "Done" --label Ideas "shipped in ccez-llm v0.30"
```

Without the CLI, **Copy** on a label in the web app (Labels panel, or
beside the active label filter) puts the same markdown as `keeps export
--label` on the clipboard.

The z token is the device "agents on z (keeps CLI)" in the web Devices
panel; revoke it there. To give another machine one, insert a new
`device_tokens` row holding the SHA-256 of a fresh 32-byte base64url token
(`wrangler d1 execute ccez-keeps --remote`), never copy z's.

## Map

- `shared/` — frozen data contract: `Note`, validators, LWW merge
- `contracts/` — frozen API + data docs (lanes build against these)
- `web/components/` — `<keeps-app>`, `<note-card>`, `<note-editor>`
- `web/store/` — `Store` interface, IndexedDB + memory backends, sync engine
- `worker/` — Hono routes, Drizzle queries, Access JWT verification
- `db/` — Drizzle schema + generated migrations
- `tests/` — bun tests (see table below)

## Test layout

| File | Covers |
|---|---|
| `tests/sync.test.ts` | LWW merge, tiebreaks, `since` cursor |
| `tests/worker-sync.test.ts` | API routes via HTTP against in-memory SQLite |
| `tests/access-jwt.test.ts` | Access JWT verify (generated keypair, no network) |
| `tests/store.test.ts` | Store contract on both backends |
| `tests/sync-engine.test.ts` | Push shape, conflicts, debounce, 401, delete-forever |
| `tests/components.test.ts` | Shell render/search/mutations, 500-note smoke |
| `tests/devices.test.ts` | Devices API client (list/rename/revoke shapes) |
| `tests/paste.test.ts` | Pasted images attach (editor, composer, survives re-render) |
| `tests/components.test.ts` (devices panel) | Web device list UI: render, rename, revoke, error state |

## Local development

```sh
bun install
bun run build        # -> dist/
bun run test         # --isolate: each file gets fresh globals (see package.json)
wrangler d1 migrations apply DB --local
wrangler dev --local --port 8787
```

Bun owns installs (`bun.lock` is canonical). `package-lock.json` exists
only so Dependabot's npm updater can parse the tree — regenerate it with
`npm install --package-lock-only` after changing dependencies, and never
`npm install` it into `node_modules`.

Remote D1 (already migrated for the initial schema):

```sh
wrangler d1 execute ccez-keeps --remote --file=db/migrations/0000_*.sql
# later changes:
bun run db:generate  # then apply the new file --local and --remote
```

## Deploy / rollback

Live: https://keeps.ccez.uk (also `ccez-keeps.chris-e69.workers.dev`; the old `keeps.cstraka.dev` hostname was retired 2026-10-02).
Both hostnames sit behind the `ccez-keeps` Access app (worker destination);
allowlist: exact email `skylake112@outlook.com` via the `owner-only` policy.
`/api/*` on both hostnames is Bypassed by the `ccez-keeps-api` Access app
so the Android app can reach the Worker; the Worker verifies every API
call itself (Access JWT or device credential), so the Bypass opens no
unauthenticated surface.

```sh
wrangler deploy
wrangler deployments list   # rollback target
wrangler rollback <deployment-id>
```

Worker secrets: `DEEPSEEK_API_KEY` (note titles through DeepSeek,
`worker/title.ts`; set with `wrangler secret put DEEPSEEK_API_KEY`, unset
= `/api/title` answers 503) and `IDEAS_READER_SHA256` (set by
`deploy.yml`, see docs/access.md).

The Worker uses the direct Flash model selected in Words on z. Install
`cli/sync-title-model.sh` as an executable in
`~/.config/ccez-words/model-hooks.d/` on z. It copies only the Flash ID
to the repository variable `DEEPSEEK_FLASH_MODEL` and dispatches the
existing deployment on main when it changes. The workflow checks the latest
main run before queuing and again under the deployment lock. Older runs
skip publication even when both runs use the same commit. Run `ccez-words models sync`
to retry a failed deployment. Model refreshes skip Android, D1 migrations
and secret updates. Local deployments without a binding use the original
Flash ID. Title requests never contact z.

D1 point-in-time recovery: D1 Time Travel in the dashboard
(`ccez-keeps` database). IndexedDB escape hatch: the app has no UI for it
yet — export via DevTools console with the store's `exportJson()`.

## Access

- Allowlist default: exact email `skylake112@outlook.com` (change in the
  Zero Trust Access app policy for the app hostname).
- Worker env `ACCESS_TEAM_DOMAIN` + `ACCESS_AUD` enforce the JWT check
  independently of the edge gate (`worker/auth.ts`). When unset (local
  dev), the check bypasses with a console warning — never deploy to prod
  without them set.
- Verify: signed-out `curl https://<host>/` and `/api/notes` must not
  return notes (Access login redirect / 403).

## Android app (`android/`)

Native Kotlin app, same sync contract. See [plan-android.md](plan-android.md).

- Modules: `:synclogic` (pure Kotlin: `Note`, LWW port, API DTOs — parity
  tested against `tests/sync.test.ts`) and `:app` (Compose UI, Room,
  OkHttp, WorkManager, EncryptedSharedPreferences token store).
- Auth: per-device Bearer token. First launch opens the Access login in a
  Custom Tab; the server 302s to `keeps://enroll?code=...` and the app
  exchanges it via `POST /api/devices/exchange`. Browser never opens again.
- New server routes: `POST /api/devices/enroll`, `GET /api/devices`,
  `POST /api/devices/revoke`, `POST /api/devices/rename`,
  `POST /api/devices/rotate`, `GET /api/devices/code`,
  `POST /api/devices/exchange` (see `contracts/api.md`).
- Motion + haptics: Compose `AnimatedContent`/`animateItem`/FAB
  scale-fade plus `HapticFeedbackType` ticks on toggles, trash, saves,
  and settings; web `buzz()` vibration on the same actions
  (`web/components/haptics.ts`, silent where unsupported).
- Build/test: `cd android && ./gradlew :app:assembleDebug :synclogic:test`
  (needs JDK 17+ and the Android SDK; APK at
  `app/build/outputs/apk/debug/app-debug.apk`).
- Release signing (keys never committed):
  `KEEPS_KEYSTORE_PATH`, `KEEPS_KEYSTORE_PASSWORD`, `KEEPS_KEY_ALIAS`,
  `KEEPS_KEY_PASSWORD`, then `./gradlew :app:bundleRelease`. Without
  them a local release build uses the debug key. CI requires the release key.
- A version tag publishes the signed APK and checksum as soon as Android
  passes its checks. [Mac downloads](docs/desktop.md#release) follow on
  the same release. A Mac build failure leaves the APK available.
- Play Store assets live in `android/store/` (listing copy, 512 icon,
  feature graphic, 4 real emulator screenshots, console checklist).

## PWA / perf

- `web/sw.js` caches the app shell; `/api/*` always bypasses the cache.
- 500-note render smoke lives in `tests/components.test.ts` (~50ms
  measured; virtualization stays deferred unless this regresses).
- Install icons: `web/icon-192.png`, `web/icon-512.png` (rendered from
  `web/icon.svg`).

## Mac app (`desktop/`)

Tauri 2 app around the same web build, so Keeps keeps running when the
browser quits: own Dock icon and window (closing hides it, Cmd+Q quits),
remembered window, offline from its bundled shell and IndexedDB, synced
with its own device token. First launch: "Sign in with your browser" opens
`/api/devices/code?to=keeps://enroll` once and the app exchanges the code
like Android does. Self-updates from the GitHub release (`latest.json`).
See [docs/desktop.md](docs/desktop.md).

```sh
bunx tauri build --bundles app   # Keeps.app
cd desktop && cargo test
```
