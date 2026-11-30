# Authentication (`get-product-config` → `authentication`)

Migration [`20261126120000_authentication_drop_compat_views.sql`](../supabase/migrations/20261126120000_authentication_drop_compat_views.sql),
ported from BackOfficeWinfinity 2.0.0-rc2 (parts 2/3 and 3/3 of `20261125133341_bbm_dual_schema_baseline.sql`).
It supersedes the `login_methods` block described in [LOGIN_MENU_ASSETS.md](LOGIN_MENU_ASSETS.md).

## Breaking change for the apps

`get-product-config` no longer returns `login_methods` (array of methods, signup setting, country phone rules).
It returns one `authentication` object:

```json
"authentication": {
  "type": "PSW",
  "suggested_countries": {
    "ZA": { "msisdn_prefix": "+27", "msisdn_max_length": 10, "msisdn_regex": "^(?:\\+?27|0)?[6-8][0-9]{8}$", "pwd_format": "ALPHA_NUMERIC" }
  },
  "url": { "signup": "/subscribe", "forgot": "/forgot-password", "change_pwd": "/change-password" },
  "methods": {
    "email": {
      "email_max_length": 100,
      "pwd_format": "ALPHA_NUMERIC",
      "signup": { "enable": true, "triangulation": "OFF", "confirm_method": "OTP" },
      "forgot": { "enable": true, "type": ["RESET", "OTP"] },
      "change_pwd": { "enable": true }
    },
    "msisdn": {
      "msisdn_pinless": false,
      "signup": { "enable": true, "triangulation": "MANDATORY", "confirm_method": "OTP" },
      "forgot": { "enable": true, "type": ["OTP"] },
      "change_pwd": { "enable": false }
    },
    "google": { "app_id": "xxxx.apps.googleusercontent.com" },
    "pub_k": { "key": "MIIBIjANBgkq..." }
  }
}
```

| Rule | |
|---|---|
| Key order | `type`, `suggested_countries`, `url`, `methods` |
| `type` | `PSW` or `OTP`; `PSW` when the product has no settings row |
| `suggested_countries` | always present (`{}` when empty); each entry has exactly the 4 keys shown |
| `url` | always present with the 3 keys; unset values are `""` |
| `methods` | only **enabled** methods, in the order email, msisdn, facebook, apple, google, discord, pub_k; `{}` when none |
| email / msisdn flows | `signup`, `forgot`, `change_pwd` always present (defaults: `enable: false`, `triangulation: "OFF"`, `confirm_method: "OTP"`, `type: []`) |
| Values | `triangulation` MANDATORY / OFF / OPTIONAL; `confirm_method` OTP / TOKEN; forgot `type` items RESET / OTP |
| OTP login | `forgot.enable` and `change_pwd.enable` are `false` on email and msisdn |
| MSISDN pinless | msisdn `forgot.enable` and `change_pwd.enable` are `false` |
| Social / pub_k | social methods expose only `app_id`; `pub_k` only `key` |

There is no service fallback: a product without rows gets the defaults above. Phone rules are no longer injected from
the product country: the apps use `suggested_countries`.

## Database (`backoffice`)

`product_signup_settings` (one row per product + environment, `UNIQUE (product_id, environment)`):

| Column | |
|---|---|
| `login_type` | `PSW` / `OTP` (default `PSW`) |
| `suggested_countries` | jsonb object `{ ISO: { msisdn_prefix, msisdn_max_length, msisdn_regex, pwd_format } }` |
| `channel_settings` | jsonb `{ email: { signup, forgot, change_pwd }, msisdn: { msisdn_pinless, signup, forgot, change_pwd } }` |
| `auth_urls` | jsonb `{ signup, forgot, change_pwd }` |
| legacy | `enabled`, `signup_url`, `triangulation`, `confirm_method`, `forgot_*`, `change_pwd_*`: kept as a rollback copy, not written |

Checks: login type values, JSON objects, channel triangulation values, OTP rule and pinless rule (both per channel).
Required URLs are checked by the back office only, so promote / clone of older rows never fail.

`product_login_methods`: `type` in email, msisdn, facebook, apple, google, discord, pub_k (the per-channel `mode` /
`password_format` checks are gone). `config` per type: email `{ email_max_length, pwd_format: ALPHA_NUMERIC | NUMERIC }`
(check `product_login_methods_config_shape_check`), msisdn `{}`, social `{ app_id }`, pub_k `{ key }`. Legacy
`allow_signup` / `signup_url` are written `false` / `null`.

The migration converts existing rows (login type from the old modes, email / msisdn configs, suggested countries from
the msisdn countries, channel flows and URLs from the legacy columns) and can be re-run safely, also on a project that
already received BOW's version (`20261125133341`).

`clone-product` and `clone-service` copy the new columns with the settings row.

## Other changes in the same release

- `get-product-config` → `config.ATOM_PRODUCT_ID` comes from `products.atom_product_id_<environment>` when set (the
  public config value is kept otherwise).
- The 64 read-only `public` compatibility views of the dual schema are dropped (see [DUAL_SCHEMA.md](DUAL_SCHEMA.md)).
- `get-product-packs` requires an app JWT (see [ATOM_BACKOFFICE_INTEGRATION.md](ATOM_BACKOFFICE_INTEGRATION.md)).
