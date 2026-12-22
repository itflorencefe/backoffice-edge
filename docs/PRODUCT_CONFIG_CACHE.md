# Product config snapshot cache (migration `20261222120000_product_config_cache.sql`)

`get-product-config` can answer the apps with a stored snapshot instead of building the response on every call.
The back office rebuilds the snapshots of a product at the end of each promotion to production. URL and JSON do not
change for the apps; a response served from a snapshot has the header `X-GPC-Cache: hit`.

Port of the BBM cache (`bravigo-migration`, `packs/bbm`), without the `parts` / splash features that this
`get-product-config` does not have.

## Rollout

1. Deploy migration and function together (migration first): with the function alone, promotions from a back office
   that uses the cache are refused with `Configuration cache unavailable`.
2. Set the edge function secret `GPC_SNAPSHOT_CACHE=true` on the projects where apps should read the snapshots
   (`1` also works). Default off: snapshots are built at each promotion, apps read the live configuration.

A missing, expired or incomplete snapshot, or an error reading it, always falls back to the live configuration.

## Publication: `POST get-product-config`

With the session of an active `admin` or `editor` whose scopes include the product.

| Body | Effect | Answer |
|---|---|---|
| `{ product_id, action: "invalidate" }` | Takes the promotion lease (1 hour) and invalidates the product's snapshots | `{ ok, token }`, 409 if a promotion is running |
| `{ product_id, action: "refresh", token }` | Rebuilds staging and production in every active language, consumes the lease | `{ ok, configurations }`, 409 if the lease expired |
| `{ product_id, action: "release", token }` | Gives the lease back after a failure | `{ ok, token }` |

Every write of the promotion goes between `invalidate` and `refresh`: a later write invalidates the new snapshots.
Errors are `{ ok: false, error }`. A refresh publishes everything or nothing.

`GET` parameters sent with `POST` are no longer accepted: apps must use `GET`.

## Lookups stored per environment and language

| Mode | Stored when |
|---|---|
| `slug-country` | It is the only active product of its service and country |
| `domain` | The environment has a hostname |
| `bundle-country` | `native_bundle_id` is set |
| `bundle-default` | `native_bundle_id` is set and it is the default product |

A product with none of them in an environment cannot be refreshed. `show-dict=1` and the fallback to the default
product of a service always use the live path.

## Invalidation

Any insert, update or delete on a table read by `get-product-config`, staging rows included, invalidates the
snapshots of **all** products (as in BBM). Each product goes back to snapshots at its next promotion.
A new table read by `get-product-config` needs the trigger `config_cache_source_changed` in its migration.
Snapshots also expire at the next start or end date of an avatar configuration.

Tables: `backoffice.product_config_cache` and `product_config_cache_values`, service role only.
