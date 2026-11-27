# DV Live Edge Function (BBM)

Command proxy for the DV Live voting API (Big Brother Mzansi). Lives only in the
`packs/bbm` pack. The edge function attaches a fixed DV Live API token from server
secrets; the app never sends that credential.

Import map: `@digitalvirgo/dvlive-api` → `../_shared/dvlive-sdk` (local vendor).
When the package is published under `@digitalvirgo`, change only `deno.json` to
`npm:@digitalvirgo/dvlive-api@<version>` and add a function `.npmrc` (same pattern
as `pulsar`). No call-site edits.

## Secrets

Local: `packs/bbm/supabase/functions/.env`

| Variable | Required | Notes |
|----------|:--------:|-------|
| `DVLIVE_API_TOKEN_DEV` / `DVLIVE_API_TOKEN_STAG` / `DVLIVE_API_TOKEN_PROD` | yes (matching `DVLIVE_ENV`) | Fixed DV Live bearer token for that upstream env (no `Bearer` prefix); sent as `Authorization: Bearer …`. The function reads **`DVLIVE_API_TOKEN_${DVLIVE_ENV}`** only |
| `DVLIVE_ENV` | yes | `DEV`, `STAG`, or `PROD` — selects the upstream host **and** which API token secret name is used |
| `DVLIVE_MODE` | no | `INT` or `PROD` (default `PROD`). `INT` uses internal `int-` hosts and skips ALB tokens |
| `DVLIVE_ALB_TOKEN_DEV` | no | PROD mode only: `X-Internal-Auth` when `DVLIVE_ENV=DEV` |
| `DVLIVE_ALB_TOKEN_STAG` | no | PROD mode only: `X-Internal-Auth` when `DVLIVE_ENV=STAG` |
| `DVLIVE_ALB_TOKEN_PROD` | no | PROD mode only: `X-Internal-Auth` when `DVLIVE_ENV=PROD` |
| `DVLIVE_LOG_ENABLE` | no | `TRUE` / `FALSE` |
| `DVLIVE_LOG_LEVEL` | no | `WARNING` (default), `INFO`, or `DEBUG` |
| `APP_JWT_SECRET` | yes | Already required by `bolt-auth-proxy` |

**Obsolete:** unscoped `DVLIVE_API_TOKEN` is no longer read. Set the env-scoped name that matches `DVLIVE_ENV`, then unset the old secret after verifying.

In `DVLIVE_MODE=PROD`, the function reads only `DVLIVE_ALB_TOKEN_${DVLIVE_ENV}` and omits the header if blank. Never expose ALB tokens to the app.

Remote (example: `DVLIVE_ENV=STAG`):

```bash
supabase --workdir packs/bbm secrets set \
  DVLIVE_MODE=PROD \
  DVLIVE_ENV=STAG \
  DVLIVE_API_TOKEN_STAG=... \
  DVLIVE_ALB_TOKEN_STAG=... \
  --project-ref okvvttojqgpiblrlrywq

supabase --workdir packs/bbm functions deploy dvlive --no-verify-jwt
```

Local serve:

```bash
supabase --workdir packs/bbm functions serve dvlive
```

`verify_jwt = false` is intentional: the function verifies the custom app JWT itself.

## App contract

**Endpoint:** `{SUPABASE_URL}/functions/v1/dvlive`

**Headers (every command, including show reads):**

```http
apikey: <SUPABASE_ANON_KEY>
Authorization: Bearer <access_token from bolt-auth-proxy>
```

Do **not** send `bearer-token`. Do **not** add `EXPO_PUBLIC_DVLIVE_BEARER_TOKEN`.
Show / choice UUIDs stay client query params (`uuid`, `showVoteUuid`).
`EXPO_PUBLIC_DVLIVE_SHOW_VOTE_UUID` may remain on the app; it is not a secret.

**Identity:** for `getShowVoteChoice`, `getVoter`, `createVoter`, and `castVote`, the
server sets `userRef` / `uniqRef` from JWT `absolute_reference` (top-level or
`app_metadata`). Query `userRef` and body `uniqRef` are ignored / overwritten.
`sub` is the internal profile id and is **not** the DV Live voter id. Missing
`absolute_reference` on those modes → `FORBIDDEN`.

**Envelope:**

```json
{ "ok": true, "data": { } }
```

```json
{ "ok": false, "error": { "message": "...", "code": "AUTH_REQUIRED", "details": null } }
```

Error codes: `AUTH_REQUIRED`, `FORBIDDEN`, `METHOD_NOT_ALLOWED`, `INVALID_JSON`,
`VALIDATION`, `SERVER_MISCONFIGURED`, `AUTH_SERVICE_ERROR`, `UPSTREAM_TIMEOUT`,
`UPSTREAM_ERROR`, `INTERNAL_ERROR`. Upstream HTTP errors keep the upstream status;
when DV Live returns JSON, it is placed in `error.details`.

**Catalog** (missing or unknown `mode`): `{ "ok": true, "data": { "name": "DVLive", "modes": { ... } } }` — no upstream call. JWT is not required for the catalog.

## Commands

### `getShowVote`

```http
GET /functions/v1/dvlive?mode=getShowVote&uuid={SHOW_VOTE_UUID}
Authorization: Bearer <app-jwt>
apikey: <anon-key>
```

Success `data` shape (SDK `ShowVote`): show name/dates, **`timezone`** (IANA string from
DV Live, required by the SDK), optional `round` with `choices[]`
(`uuid`, `firstname`, `lastname`, `status`, pictures, optional `isNominated?: boolean`, …).
When DV Live omits `isNominated`, the field is absent; `true` and `false` are preserved.

### `getShowVoteChoice`

```http
GET /functions/v1/dvlive?mode=getShowVoteChoice&uuid={CHOICE_UUID}
Authorization: Bearer <app-jwt>
apikey: <anon-key>
```

Requires JWT `absolute_reference`. Success `data`: participant detail (`ShowVoteChoice`)
**enriched** with the authenticated voter’s `balance` and `remainingPoints`, plus the
show’s current `round` as `{ startDay, endDay }` or `null` when absent.

### `createVoter`

```http
POST /functions/v1/dvlive?mode=createVoter&showVoteUuid={SHOW_VOTE_UUID}
Authorization: Bearer <app-jwt>
apikey: <anon-key>
Content-Type: application/json

{ "email": null, "phone": null }
```

`uniqRef` is set from `absolute_reference`. Success `data`: `{ "status", "code", "message" }`.

### `getVoter`

```http
GET /functions/v1/dvlive?mode=getVoter&showVoteUuid={SHOW_VOTE_UUID}
Authorization: Bearer <app-jwt>
apikey: <anon-key>
```

Success `data`: voter (`uniqRef`, `remainingPoints`, `userFraudStatus`, `balance`, …).

### `castVote`

```http
POST /functions/v1/dvlive?mode=castVote&showVoteUuid={SHOW_VOTE_UUID}
Authorization: Bearer <app-jwt>
apikey: <anon-key>
Content-Type: application/json

{
  "votes": [{ "choiceUuid": "...", "nbVotes": 1 }],
  "sessionToken": null,
  "phoneFingerPrint": null,
  "ip": null,
  "userAgent": null,
  "uniqSubscriptionId": null
}
```

`votes` is required (at least one entry; `nbVotes` positive integer). Optional fields
may be omitted. Success `data`: `{ "status", "code", "message", "nbVoteRemaining"? }`.

## App migration

Delta from the app-team draft adapter: [`doc/migration/app/dvlive.md`](../../../../../doc/migration/app/dvlive.md).
