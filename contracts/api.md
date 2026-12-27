# API contract (frozen, Phase 0)

Base: same Worker origin as the SPA. All routes behind Cloudflare Access;
the Worker additionally checks the Access JWT identity header (lane C/D).

## GET /api/notes?since=\<cursor\>

- `since`: non-negative number, an opaque server cursor (NOT a timestamp).
  Returns rows written after it, in write order. Clients must use the
  `cursor` from the last response, never a wall-clock value.
- 400 when `since` is missing-garbage (non-numeric or negative).
- Response: `{ notes: Note[], cursor: number }`

## POST /api/notes/sync

- Request: `{ upserts: Note[], tombstones: Note[], since?: number }`
  (`tombstones` are `Note` rows with `deleted: true`; kept as a separate
  key so intent survives transport. `since` defaults to 0.)
- 400 when any upsert/tombstone fails `isNote`, when a tombstone has
  `deleted: false`, or when `since` is negative/non-numeric.
- Merge rule: per-id last-write-wins on `updatedAt`; equal timestamps
  tiebreak to the lexicographically larger JSON (see `shared/sync.ts` —
  client and server run the same rule). Intra-batch duplicate ids collapse
  by the same rule.
- Response: `{ applied: number, deltas: Note[], cursor: number }`.
  `applied` counts incoming rows that became the stored version.
  `deltas` are rows with seq greater than `since` plus any stored version
  that beat the client's copy (conflict losers always reach the client).
  Deltas include tombstones; the client applies them as deletes. The
  client stores `cursor` as its next `since`.

## Auth

Prod: every `/api/*` request must carry `Cf-Access-JWT-Assertion`,
verified RS256 against the team's certs (`worker/auth.ts`), OR
`Authorization: Bearer <device-token>` matching an unrevoked row in
`device_tokens` (plan-android.md; enrolled phones). Env
`ACCESS_TEAM_DOMAIN` + `ACCESS_AUD` (agent D sets both). 401 when both
credentials are missing/unverifiable/expired, certs unloadable, or the
device token is unknown/revoked; 403 when the Access signature is valid
but the audience is wrong. When env is unset (local dev), the Access
check is bypassed with a console warning (device-token check still runs).

Edge: the `ccez-keeps-api` Access app Bypasses `/api/*` on both hostnames
so non-browser clients can reach the Worker; the Worker gate above is the
real enforcement there. The SPA (`/`, assets) stays behind the
`ccez-keeps` Allow app. Do not remove the Bypass app without also breaking
all enrolled phones.

## Device enrollment (plan-android.md)

- `POST /api/devices/enroll {deviceName?}` — Access JWT REQUIRED (a
  device token can never mint another device). Response:
  `{deviceId, token}`; the raw token is returned exactly once and only
  its SHA-256 is stored. 400 on bad JSON or `deviceName` over 120 chars.
- `GET /api/devices` — either gate. Response: `{devices:
  [{id, deviceName, createdAt, lastSeenAt, revoked}]}`; hashes and raw
  tokens are never returned.
- `POST /api/devices/revoke {deviceId}` — either gate. 404 on unknown
  id; revoked tokens fail closed with 401 on every later call.
- `POST /api/devices/rename {deviceId, deviceName}` — either gate.
  Renames a device (phone settings, web list). 400 on missing id or
  `deviceName` over 120 chars; 404 on unknown id.
- `POST /api/devices/rotate {deviceId}` — either gate. Mints a fresh raw
  token (`{deviceId, token}`, same shape as enroll) and replaces the
  stored hash; the old token 401s immediately. 404 on unknown or revoked
  ids.
- `GET /api/devices/code?to=keeps://...` — Access JWT REQUIRED. Mints a
  single-use enrollment code (10-minute TTL, hash stored only) and 302s to
  the `to` callback with `?code=<raw>` appended. 400 unless `to` starts
  with `keeps://`. Exists because a Custom Tab cannot hand the Access JWT
  to the app (httpOnly browser cookie). Without an Access session (a
  fresh browser: `/api/*` is Bypassed at the edge) it 302s to
  `/enroll?to=...` instead, an Access-gated path that logs the browser in
  and 302s back here with `&retry=1`; the retry leg 401s rather than loop.
- `POST /api/devices/exchange {code, deviceName?}` — NO auth (the unused,
  unexpired code is the credential). Response: `{deviceId, token}` like
  enroll. 404 on unknown/used codes, 410 on expired ones.

## Drawings (plan.md amendment)

Mirror of the notes endpoints with an independent `seq` cursor, same dual
gate. Shapes: `Drawing { id, strokes, updatedAt, deleted }` (caps in
`contracts/data.md`).

- `GET /api/drawings?since=<seq>` -> `{drawings, cursor}`. 400 on bad
  `since`.
- `POST /api/drawings/sync {upserts, tombstones, since?}` ->
  `{applied, deltas, cursor}`. 400 on malformed bodies or invalid
  drawings. Conflict rule and cursor semantics identical to notes.

## Labels (plan.md amendment)

Mirror of the notes endpoints with an independent `seq` cursor, same dual
gate. Shapes: `Label { id, name, color, updatedAt, deleted }` (caps in
`contracts/data.md`). No endpoint exists for reminders: `reminderAt` rides
the notes lane (below) and clients schedule notifications locally.

- `GET /api/labels?since=<seq>` -> `{labels, cursor}`. 400 on bad
  `since`.
- `POST /api/labels/sync {upserts, tombstones, since?}` ->
  `{applied, deltas, cursor}`. 400 on malformed bodies or invalid
  labels. Conflict rule and cursor semantics identical to notes.

## Note label + reminder fields (plan.md amendment)

Notes carry `labelIds: string[]` (at most 20 ids, each at most 64 chars,
referencing `Label` ids by value — no server-side join or cascade),
`reminderAt: number|null` (unix epoch ms fire time, `null` = none), and
`repeat: "daily"|"weekly"|null` (`null` = fires once; missing on input is
accepted as `null` for pre-repeat clients). All three ride note sync free
under the same per-note LWW and are validated by `isNote` (400 on
violation, like any other malformed note).

## Ideas feed (read-only, for mediaforge intake)

- `GET /api/ideas?since=<updatedAt ms>` -> `{ideas: [{id, title, text,
  labels, archived, updatedAt}], serverTime}`. Live notes carrying a
  label whose name is "Ideas"/"Idea" in any case (`isIdeasLabelName`),
  changed after `since` (a wall-clock `updatedAt`, not a seq cursor).
  `text` is the body plus checklist rows; attachments, drawings and
  reminders are never returned.
- Auth: `Authorization: Bearer <ideas reader token>` only, matched against
  the Worker secret `IDEAS_READER_SHA256`. Neither an Access session nor a
  device token opens it, and this token opens no other route (it is not
  in `device_tokens`). Non-GET -> 405; wrong/missing token -> 401; secret
  unset -> 503. Secret set by `deploy.yml` from the GitHub secret of the
  same name; the raw token lives only on the intake host.

## Conflict rule (both sides, identical)

Newer `updatedAt` wins; equal timestamps → lexicographically larger JSON
wins. A newer tombstone deletes; an older tombstone loses to a newer live
edit. No duplicates: merge is keyed by `id`.

Empty Trash and Delete forever resend the selected note's original
deletion timestamp. A newer restore still wins if it arrives during
the write. Clients only remove an unchanged local copy once the sync
request containing that deletion succeeds.

## Two clocks

`updatedAt` (client wall clock) decides conflicts only. Dissemination uses
`seq`, a server counter. Each successful write gets a fresh seq,
so a late-arriving old-timestamp row is still newer than every
outstanding cursor and can never go unseen. `since`/`cursor` are seq
values; clients treat them as opaque.

## POST /api/title

`{ "text": string }` → `{ "title": string }`. A few words naming a note's
text (worker/title.ts, DeepSeek with the Worker's `DEEPSEEK_API_KEY`
secret). Same gate as sync (device token or Access). 400 without text,
503 when the key is unset, 502 when no title came back (its `error` names
DeepSeek's reason: wrong key 401, balance used up 402, rate limit 429).
Clients write the title into the note themselves and sync it as an
ordinary edit, only if the note's text is still what was named.
