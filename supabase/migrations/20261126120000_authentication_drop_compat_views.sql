/*
# BackOfficeWinfinity 2.0.0-rc2 alignment: authentication + no public compat views

1. Authentication (parts 2/3 and 3/3 of BOW `20261125133341_bbm_dual_schema_baseline.sql`, copied unchanged;
   every statement is idempotent, so projects that already received them from BOW are not affected)
   - `backoffice.product_login_methods`: type accepts email, msisdn, facebook, apple, google, discord, pub_k;
     the per-channel `mode` / `password_format` checks are replaced by `product_login_methods_config_shape_check`
     (email `config.pwd_format` = ALPHA_NUMERIC | NUMERIC). Old rows are converted.
   - `backoffice.product_signup_settings` (one row per product + environment): `login_type` (PSW | OTP),
     `suggested_countries`, `channel_settings` (email / msisdn signup, forgot, change_pwd, msisdn_pinless),
     `auth_urls` (signup, forgot, change_pwd). Legacy columns are kept as a rollback copy.
   - Rules: OTP login forbids forgot / change_pwd on both channels; MSISDN pinless forbids them on msisdn.
   - get-product-config serves it as `authentication { type, suggested_countries, url, methods }`.

2. Public compatibility views dropped
   - The 64 read-only `public.bo_<name>` / `public.<app table>` views created by `20261112120000_dual_schema.sql`
     (section 7) are removed, as in BOW 2.0.0-rc2 (no back office object in `public`). Clients must use
     `schema('backoffice')` / `schema('application')`.

3. Security
   - No RLS / grant change on the tables.
*/

-- =============================================================================
-- Part 2/3 — authentication (was 20261125133341_authentication.sql)
-- =============================================================================

/*
# Authentication (squashed) — packs/bbm

Concatenation of BackOfficeWinfinity auth migrations (BOW applied them on DEV okvvttojqgpiblrlrywq
as version 20261125133341). In backoffice-edge every statement is safe to re-run.

Sources (archived under packs/bbm/migrations_archive/authentication/):
  1. 20261124145626_authentication_structure.sql
  2. 20261125082935_authentication_forgot_url.sql
  3. 20261125083010_authentication_forgot_url.sql
  4. 20261125133341_authentication_channel_settings.sql

Final app contract (get-product-config): authentication { type, suggested_countries, methods }.
*/

-- =============================================================================
-- 1/4  20261124145626_authentication_structure.sql
-- =============================================================================

/*
# Authentication tab structure (backoffice schema)

Replaces the per-channel login "mode" with one product-level login type (PSW | OTP) and adds
the signup, forgot-password and change-password settings expected by apps under `authentication`.

1. Modified table `backoffice.product_login_methods`
   - `type` now also accepts `facebook`, `discord`, `pub_k`.
   - Old checks `product_login_methods_mode_check` / `_password_format_check` removed (per-channel mode no longer exists).
   - New check `product_login_methods_config_shape_check`:
     email -> pwd_format in (ALPHA_NUMERIC, NUMERIC); msisdn -> `countries` object.
   - Existing rows converted: email -> { email_max_length, pwd_format }; msisdn -> { countries: { <product country>: {...} } };
     google / apple keep `app_id`.

2. Modified table `backoffice.product_signup_settings` (one row per product + environment, now the auth settings row)
   - `login_type` text PSW | OTP (default PSW)
   - `triangulation` text MANDATORY | ON | OFF (default OFF)
   - `confirm_method` text OTP | TOKEN (default OTP)
   - `forgot_enabled` boolean, `forgot_types` text[] subset of RESET, OTP
   - `change_pwd_enabled` boolean, `change_pwd_url` text (http(s) URL or path starting with /)
   - Strict rule: login_type = OTP forbids forgot_enabled and change_pwd_enabled.
   - Existing rows: login_type derived from the product's current email/msisdn mode.

3. Security
   - No policy or grant change: existing admin-write / viewer-read policies on both tables still apply.
*/

ALTER TABLE backoffice.product_login_methods DROP CONSTRAINT IF EXISTS product_login_methods_type_check;
ALTER TABLE backoffice.product_login_methods DROP CONSTRAINT IF EXISTS product_login_methods_mode_check;
ALTER TABLE backoffice.product_login_methods DROP CONSTRAINT IF EXISTS product_login_methods_password_format_check;
ALTER TABLE backoffice.product_login_methods DROP CONSTRAINT IF EXISTS product_login_methods_config_shape_check;

ALTER TABLE backoffice.product_signup_settings ADD COLUMN IF NOT EXISTS login_type text NOT NULL DEFAULT 'PSW';
ALTER TABLE backoffice.product_signup_settings ADD COLUMN IF NOT EXISTS triangulation text NOT NULL DEFAULT 'OFF';
ALTER TABLE backoffice.product_signup_settings ADD COLUMN IF NOT EXISTS confirm_method text NOT NULL DEFAULT 'OTP';
ALTER TABLE backoffice.product_signup_settings ADD COLUMN IF NOT EXISTS forgot_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE backoffice.product_signup_settings ADD COLUMN IF NOT EXISTS forgot_types text[] NOT NULL DEFAULT '{}';
ALTER TABLE backoffice.product_signup_settings ADD COLUMN IF NOT EXISTS change_pwd_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE backoffice.product_signup_settings ADD COLUMN IF NOT EXISTS change_pwd_url text;

-- Login type per product + environment, derived from the current channel modes.
INSERT INTO backoffice.product_signup_settings (product_id, environment, enabled, login_type)
SELECT DISTINCT m.product_id, m.environment, false, 'PSW'
FROM backoffice.product_login_methods m
WHERE NOT EXISTS (
  SELECT 1 FROM backoffice.product_signup_settings s WHERE s.product_id = m.product_id AND s.environment = m.environment
);

UPDATE backoffice.product_signup_settings s
SET login_type = CASE WHEN EXISTS (
      SELECT 1 FROM backoffice.product_login_methods m
      WHERE m.product_id = s.product_id AND m.environment = s.environment
        AND m.type IN ('email', 'msisdn') AND m.config->>'mode' = 'password'
    ) THEN 'PSW'
    WHEN EXISTS (
      SELECT 1 FROM backoffice.product_login_methods m
      WHERE m.product_id = s.product_id AND m.environment = s.environment
        AND m.type IN ('email', 'msisdn') AND m.config->>'mode' = 'otp'
    ) THEN 'OTP' ELSE s.login_type END
WHERE EXISTS (
  SELECT 1 FROM backoffice.product_login_methods m
  WHERE m.product_id = s.product_id AND m.environment = s.environment AND m.config ? 'mode'
);

UPDATE backoffice.product_signup_settings
SET forgot_enabled = true, forgot_types = ARRAY['RESET'], change_pwd_enabled = true, change_pwd_url = '/change-password'
WHERE login_type = 'PSW' AND NOT forgot_enabled AND NOT change_pwd_enabled AND change_pwd_url IS NULL
  AND EXISTS (
    SELECT 1 FROM backoffice.product_login_methods m
    WHERE m.product_id = product_signup_settings.product_id AND m.environment = product_signup_settings.environment
      AND (m.config->>'allow_forgot_password')::boolean IS TRUE
  );

-- Channel config conversion (only rows still in the old shape, so re-runs are no-ops).
UPDATE backoffice.product_login_methods
SET config = jsonb_build_object(
  'email_max_length', 100,
  'pwd_format', CASE WHEN config->>'password_format' = 'numeric' THEN 'NUMERIC' ELSE 'ALPHA_NUMERIC' END)
WHERE type = 'email' AND config ? 'mode';

UPDATE backoffice.product_login_methods m
SET config = jsonb_build_object('countries', jsonb_build_object(
  p.country_code,
  jsonb_build_object(
    'msisdn_prefix', COALESCE(r.prefix, ''),
    'msisdn_max_length', COALESCE(r.max_len, 15),
    'msisdn_regex', COALESCE(r.regex, '^[0-9]{6,15}$'),
    'pwd_format', CASE WHEN m.config->>'password_format' = 'numeric' THEN 'NUMERIC' ELSE 'ALPHA_NUMERIC' END)))
FROM backoffice.products p
LEFT JOIN (VALUES
  ('ZA', '+27', 10, '^(?:\+?27|0)?[6-8][0-9]{8}$'),
  ('FR', '+33', 10, '^[0-9]{10}$'),
  ('IT', '+39', 10, '^(?:(?:\+)?39)?([3]\d{9,12})$'),
  ('GB', '+44', 11, '^(?:\+?44|0)?7[0-9]{9}$'),
  ('DE', '+49', 12, '^(?:\+?49|0)?1[5-7][0-9]{8,9}$'),
  ('ES', '+34', 9, '^(?:\+?34)?[67][0-9]{8}$'),
  ('US', '+1', 10, '^(?:\+?1)?[2-9][0-9]{9}$'),
  ('BR', '+55', 11, '^(?:\+?55)?[1-9]{2}9?[0-9]{8}$')
) AS r(code, prefix, max_len, regex) ON r.code = p.country_code
WHERE m.type = 'msisdn' AND m.config ? 'mode' AND p.id = m.product_id;

UPDATE backoffice.product_login_methods
SET config = jsonb_build_object('app_id', COALESCE(config->>'app_id', config->>'google_client_id', config->>'apple_id', ''))
WHERE type IN ('google', 'apple') AND (config ? 'google_client_id' OR config ? 'apple_id' OR NOT config ? 'app_id');

ALTER TABLE backoffice.product_login_methods ADD CONSTRAINT product_login_methods_type_check
  CHECK (type = ANY (ARRAY['email','msisdn','facebook','apple','google','discord','pub_k']));
-- backoffice-edge: the msisdn `countries` requirement of this intermediate check is left out (4/4 removes it
-- anyway), so re-running on a project already converted (msisdn config = {}) does not fail.
ALTER TABLE backoffice.product_login_methods ADD CONSTRAINT product_login_methods_config_shape_check
  CHECK (type <> 'email' OR COALESCE(config->>'pwd_format', '') IN ('ALPHA_NUMERIC', 'NUMERIC'));

ALTER TABLE backoffice.product_signup_settings DROP CONSTRAINT IF EXISTS product_signup_settings_login_type_check;
ALTER TABLE backoffice.product_signup_settings ADD CONSTRAINT product_signup_settings_login_type_check CHECK (login_type IN ('PSW', 'OTP'));
ALTER TABLE backoffice.product_signup_settings DROP CONSTRAINT IF EXISTS product_signup_settings_triangulation_check;
-- backoffice-edge: OPTIONAL accepted here too (4/4 converts ON to OPTIONAL), so a re-run on converted rows works.
ALTER TABLE backoffice.product_signup_settings ADD CONSTRAINT product_signup_settings_triangulation_check CHECK (triangulation IN ('MANDATORY', 'ON', 'OFF', 'OPTIONAL'));
ALTER TABLE backoffice.product_signup_settings DROP CONSTRAINT IF EXISTS product_signup_settings_confirm_method_check;
ALTER TABLE backoffice.product_signup_settings ADD CONSTRAINT product_signup_settings_confirm_method_check CHECK (confirm_method IN ('OTP', 'TOKEN'));
ALTER TABLE backoffice.product_signup_settings DROP CONSTRAINT IF EXISTS product_signup_settings_forgot_types_check;
ALTER TABLE backoffice.product_signup_settings ADD CONSTRAINT product_signup_settings_forgot_types_check
  CHECK (forgot_types <@ ARRAY['RESET','OTP']::text[] AND (NOT forgot_enabled OR cardinality(forgot_types) > 0));
ALTER TABLE backoffice.product_signup_settings DROP CONSTRAINT IF EXISTS product_signup_settings_change_pwd_url_check;
ALTER TABLE backoffice.product_signup_settings ADD CONSTRAINT product_signup_settings_change_pwd_url_check
  CHECK ((change_pwd_url IS NULL OR change_pwd_url ~ '^(https?://\S+|/\S*)$') AND (NOT change_pwd_enabled OR change_pwd_url IS NOT NULL));
ALTER TABLE backoffice.product_signup_settings DROP CONSTRAINT IF EXISTS product_signup_settings_otp_rule_check;
ALTER TABLE backoffice.product_signup_settings ADD CONSTRAINT product_signup_settings_otp_rule_check
  CHECK (login_type <> 'OTP' OR (NOT forgot_enabled AND NOT change_pwd_enabled));

-- =============================================================================
-- 2/4  20261125082935_authentication_forgot_url.sql
-- =============================================================================

/*
# Forgot password URL (backoffice schema)

Adds the page address used by the "Forgot password" reset-link flow, delivered to apps as
`authentication.forgot.url` by get-product-config.

1. Modified table `backoffice.product_signup_settings`
   - New column `forgot_url` text, nullable: http(s) URL or path starting with /.

2. Checks
   - `product_signup_settings_forgot_url_format_check`: forgot_url is NULL or a valid URL / path.
   - `product_signup_settings_forgot_url_required_check` (NOT VALID): when forgot is enabled with the
     RESET type, forgot_url must be set. Created NOT VALID so existing rows stay untouched; it is
     enforced on every new insert / update (the backoffice form requires the URL before saving).
   - The OTP rule (OTP forbids forgot) is unchanged.

3. Security
   - No policy or grant change: existing admin-write / viewer-read policies still apply.
*/

ALTER TABLE backoffice.product_signup_settings ADD COLUMN IF NOT EXISTS forgot_url text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'product_signup_settings_forgot_url_format_check') THEN
    ALTER TABLE backoffice.product_signup_settings
      ADD CONSTRAINT product_signup_settings_forgot_url_format_check
      CHECK (forgot_url IS NULL OR forgot_url ~ '^(https?://\S+|/\S*)$');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'product_signup_settings_forgot_url_required_check') THEN
    ALTER TABLE backoffice.product_signup_settings
      ADD CONSTRAINT product_signup_settings_forgot_url_required_check
      CHECK (NOT forgot_enabled OR NOT ('RESET' = ANY (forgot_types)) OR forgot_url IS NOT NULL) NOT VALID;
  END IF;
END $$;

-- =============================================================================
-- 3/4  20261125083010_authentication_forgot_url.sql
-- =============================================================================

/*
# Forgot password URL (backoffice schema)

Adds the page address used by the "Forgot password" reset-link flow, delivered to apps as
`authentication.forgot.url` by get-product-config.

1. Modified table `backoffice.product_signup_settings`
   - New column `forgot_url` text, nullable: http(s) URL or path starting with /.

2. Checks
   - `product_signup_settings_forgot_url_format_check`: forgot_url is NULL or a valid URL / path.
   - "Required with RESET" is enforced by the backoffice form only, not by the database: some existing
     rows already have RESET enabled without a URL, and a DB check would block promote / clone of them.
   - The OTP rule (OTP forbids forgot) is unchanged.

3. Security
   - No policy or grant change: existing admin-write / viewer-read policies still apply.
*/

ALTER TABLE backoffice.product_signup_settings ADD COLUMN IF NOT EXISTS forgot_url text;

ALTER TABLE backoffice.product_signup_settings DROP CONSTRAINT IF EXISTS product_signup_settings_forgot_url_required_check;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'product_signup_settings_forgot_url_format_check') THEN
    ALTER TABLE backoffice.product_signup_settings
      ADD CONSTRAINT product_signup_settings_forgot_url_format_check
      CHECK (forgot_url IS NULL OR forgot_url ~ '^(https?://\S+|/\S*)$');
  END IF;
END $$;

-- =============================================================================
-- 4/4  20261125133341_authentication_channel_settings.sql
-- =============================================================================

/*
# Authentication: per-channel flows and product suggested countries

1. Modified tables
- `backoffice.product_signup_settings`
  - `suggested_countries` (jsonb, not null, default '{}'): product-level MSISDN country rules keyed by ISO code
    ({msisdn_prefix, msisdn_max_length, msisdn_regex, pwd_format}); always served, even when MSISDN is disabled.
  - `channel_settings` (jsonb, not null, default '{}'): signup / forgot / change_pwd per channel:
    {"email": {signup, forgot, change_pwd}, "msisdn": {msisdn_pinless, signup, forgot, change_pwd}}.
  - Legacy product-level columns (signup_url, triangulation, confirm_method, forgot_*, change_pwd_*) are kept
    untouched for rollback but are no longer read or written by the Backoffice / get-product-config.
- `backoffice.product_login_methods`
  - `config_shape_check` no longer requires `config.countries` on MSISDN (countries moved to suggested_countries).

2. Data conversion
- suggested_countries <- the MSISDN method `config.countries` of the same product + environment.
- channel_settings.email / .msisdn <- the current product-level signup / forgot / change_pwd values; msisdn_pinless = false.
- Rows already converted (channel_settings <> '{}') are not touched, so the migration is safe to re-run.

3. Rules (checks)
- triangulation values are MANDATORY | OFF | OPTIONAL (ON becomes OPTIONAL) on the legacy column and on both channels.
- OTP login: forgot and change_pwd cannot be enabled on email nor msisdn.
- MSISDN pinless: msisdn forgot and change_pwd cannot be enabled.
- The legacy product-level OTP rule is replaced by the per-channel rule (legacy columns are frozen).

4. Security
- No RLS / grant change: existing policies on both tables still apply.
*/

ALTER TABLE backoffice.product_signup_settings ADD COLUMN IF NOT EXISTS suggested_countries jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE backoffice.product_signup_settings ADD COLUMN IF NOT EXISTS channel_settings jsonb NOT NULL DEFAULT '{}'::jsonb;

UPDATE backoffice.product_signup_settings SET triangulation = 'OPTIONAL' WHERE triangulation = 'ON';
ALTER TABLE backoffice.product_signup_settings DROP CONSTRAINT IF EXISTS product_signup_settings_triangulation_check;
ALTER TABLE backoffice.product_signup_settings ADD CONSTRAINT product_signup_settings_triangulation_check
  CHECK (triangulation = ANY (ARRAY['MANDATORY','OFF','OPTIONAL']));

UPDATE backoffice.product_signup_settings s
SET suggested_countries = m.config->'countries'
FROM backoffice.product_login_methods m
WHERE m.product_id = s.product_id AND m.environment = s.environment AND m.type = 'msisdn'
  AND jsonb_typeof(m.config->'countries') = 'object'
  AND s.suggested_countries = '{}'::jsonb;

UPDATE backoffice.product_signup_settings s
SET channel_settings = jsonb_build_object(
  'email', flows.f,
  'msisdn', jsonb_build_object('msisdn_pinless', false) || flows.f
)
FROM (
  SELECT id, jsonb_build_object(
    'signup', jsonb_build_object('enable', enabled, 'url', coalesce(signup_url, ''), 'triangulation', triangulation, 'confirm_method', confirm_method),
    'forgot', jsonb_build_object('enable', forgot_enabled AND login_type = 'PSW', 'type', to_jsonb(forgot_types), 'url', coalesce(forgot_url, '')),
    'change_pwd', jsonb_build_object('enable', change_pwd_enabled AND login_type = 'PSW', 'url', coalesce(change_pwd_url, ''))
  ) AS f
  FROM backoffice.product_signup_settings
) flows
WHERE flows.id = s.id AND s.channel_settings = '{}'::jsonb;

ALTER TABLE backoffice.product_signup_settings DROP CONSTRAINT IF EXISTS product_signup_settings_otp_rule_check;

ALTER TABLE backoffice.product_signup_settings DROP CONSTRAINT IF EXISTS product_signup_settings_suggested_countries_check;
ALTER TABLE backoffice.product_signup_settings ADD CONSTRAINT product_signup_settings_suggested_countries_check
  CHECK (jsonb_typeof(suggested_countries) = 'object');

ALTER TABLE backoffice.product_signup_settings DROP CONSTRAINT IF EXISTS product_signup_settings_channel_triangulation_check;
ALTER TABLE backoffice.product_signup_settings ADD CONSTRAINT product_signup_settings_channel_triangulation_check
  CHECK (
    coalesce(channel_settings#>>'{email,signup,triangulation}', 'OFF') IN ('MANDATORY','OFF','OPTIONAL')
    AND coalesce(channel_settings#>>'{msisdn,signup,triangulation}', 'OFF') IN ('MANDATORY','OFF','OPTIONAL')
  );

ALTER TABLE backoffice.product_signup_settings DROP CONSTRAINT IF EXISTS product_signup_settings_channel_otp_rule_check;
ALTER TABLE backoffice.product_signup_settings ADD CONSTRAINT product_signup_settings_channel_otp_rule_check
  CHECK (
    login_type <> 'OTP' OR (
      coalesce(channel_settings#>>'{email,forgot,enable}', 'false') <> 'true'
      AND coalesce(channel_settings#>>'{email,change_pwd,enable}', 'false') <> 'true'
      AND coalesce(channel_settings#>>'{msisdn,forgot,enable}', 'false') <> 'true'
      AND coalesce(channel_settings#>>'{msisdn,change_pwd,enable}', 'false') <> 'true'
    )
  );

ALTER TABLE backoffice.product_signup_settings DROP CONSTRAINT IF EXISTS product_signup_settings_pinless_rule_check;
ALTER TABLE backoffice.product_signup_settings ADD CONSTRAINT product_signup_settings_pinless_rule_check
  CHECK (
    coalesce(channel_settings#>>'{msisdn,msisdn_pinless}', 'false') <> 'true' OR (
      coalesce(channel_settings#>>'{msisdn,forgot,enable}', 'false') <> 'true'
      AND coalesce(channel_settings#>>'{msisdn,change_pwd,enable}', 'false') <> 'true'
    )
  );

ALTER TABLE backoffice.product_login_methods DROP CONSTRAINT IF EXISTS product_login_methods_config_shape_check;
ALTER TABLE backoffice.product_login_methods ADD CONSTRAINT product_login_methods_config_shape_check
  CHECK ((type <> 'email') OR (coalesce(config->>'pwd_format', '') = ANY (ARRAY['ALPHA_NUMERIC','NUMERIC'])));

-- =============================================================================
-- Part 3/3 — authentication URLs (was 20261125161013_authentication_urls.sql)
-- =============================================================================

/*
# Product-level authentication URLs

1. Modified Tables
- `backoffice.product_signup_settings`
  - New column `auth_urls` (jsonb, NOT NULL, default '{}'): product-level URLs
    `{ "signup": text, "forgot": text, "change_pwd": text }` shared by every login channel.
    Delivered by get-product-config as `authentication.url`.
  - New check `product_signup_settings_auth_urls_check`: value must be a JSON object.

2. Data conversion
- Existing rows get `auth_urls` filled from `channel_settings`: the email channel value
  is used first, falling back to the msisdn channel value when the email one is empty.
- Only rows whose `auth_urls` is still empty are converted, so re-running is safe.

3. Important notes
1. The per-channel `url` keys inside `channel_settings` are left untouched as a
   rollback copy; the Backoffice and get-product-config no longer read or write them.
2. Requiredness (e.g. forgot URL when RESET is used) is enforced in the Backoffice UI,
   not by a database check, so promote/clone of older rows never fails.
3. No RLS or grant changes: the table keeps its existing policies and privileges.
*/

ALTER TABLE backoffice.product_signup_settings
  ADD COLUMN IF NOT EXISTS auth_urls jsonb NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'product_signup_settings_auth_urls_check'
      AND conrelid = 'backoffice.product_signup_settings'::regclass
  ) THEN
    ALTER TABLE backoffice.product_signup_settings
      ADD CONSTRAINT product_signup_settings_auth_urls_check
      CHECK (jsonb_typeof(auth_urls) = 'object');
  END IF;
END $$;

UPDATE backoffice.product_signup_settings
SET auth_urls = jsonb_build_object(
  'signup', COALESCE(NULLIF(btrim(channel_settings #>> '{email,signup,url}'), ''), NULLIF(btrim(channel_settings #>> '{msisdn,signup,url}'), ''), ''),
  'forgot', COALESCE(NULLIF(btrim(channel_settings #>> '{email,forgot,url}'), ''), NULLIF(btrim(channel_settings #>> '{msisdn,forgot,url}'), ''), ''),
  'change_pwd', COALESCE(NULLIF(btrim(channel_settings #>> '{email,change_pwd,url}'), ''), NULLIF(btrim(channel_settings #>> '{msisdn,change_pwd,url}'), ''), '')
)
WHERE auth_urls = '{}'::jsonb;

-- =============================================================================
-- Drop the public compatibility views (20261112120000_dual_schema.sql, section 7)
-- =============================================================================
DROP VIEW IF EXISTS public."bo_app_screen_labels";
DROP VIEW IF EXISTS public."bo_app_screen_sections";
DROP VIEW IF EXISTS public."bo_app_screens";
DROP VIEW IF EXISTS public."bo_atom_legal_documents";
DROP VIEW IF EXISTS public."bo_backoffice_audit_log";
DROP VIEW IF EXISTS public."bo_backoffice_users";
DROP VIEW IF EXISTS public."bo_locale_avatar";
DROP VIEW IF EXISTS public."bo_locale_instant_games";
DROP VIEW IF EXISTS public."bo_page_behaviour_rules";
DROP VIEW IF EXISTS public."bo_page_behaviour_tier_rules";
DROP VIEW IF EXISTS public."bo_product_assets";
DROP VIEW IF EXISTS public."bo_product_avatar";
DROP VIEW IF EXISTS public."bo_product_branding";
DROP VIEW IF EXISTS public."bo_product_branding_templates";
DROP VIEW IF EXISTS public."bo_product_content_consumption_rules";
DROP VIEW IF EXISTS public."bo_product_document_versions";
DROP VIEW IF EXISTS public."bo_product_documents";
DROP VIEW IF EXISTS public."bo_product_feature_flags";
DROP VIEW IF EXISTS public."bo_product_footer_hidden_pages";
DROP VIEW IF EXISTS public."bo_product_footer_items";
DROP VIEW IF EXISTS public."bo_product_instant_games";
DROP VIEW IF EXISTS public."bo_product_level_assets";
DROP VIEW IF EXISTS public."bo_product_level_branding_templates";
DROP VIEW IF EXISTS public."bo_product_level_menu_items";
DROP VIEW IF EXISTS public."bo_product_level_menus";
DROP VIEW IF EXISTS public."bo_product_level_social_links";
DROP VIEW IF EXISTS public."bo_product_locales";
DROP VIEW IF EXISTS public."bo_product_login_methods";
DROP VIEW IF EXISTS public."bo_product_menu_item_tiers";
DROP VIEW IF EXISTS public."bo_product_menu_items";
DROP VIEW IF EXISTS public."bo_product_menus";
DROP VIEW IF EXISTS public."bo_product_packs";
DROP VIEW IF EXISTS public."bo_product_secrets";
DROP VIEW IF EXISTS public."bo_product_signup_settings";
DROP VIEW IF EXISTS public."bo_product_social_links";
DROP VIEW IF EXISTS public."bo_product_translations";
DROP VIEW IF EXISTS public."bo_product_unsubscribe_methods";
DROP VIEW IF EXISTS public."bo_products";
DROP VIEW IF EXISTS public."bo_service_assets_defaults";
DROP VIEW IF EXISTS public."bo_service_avatar_defaults";
DROP VIEW IF EXISTS public."bo_service_branding_defaults";
DROP VIEW IF EXISTS public."bo_service_branding_templates";
DROP VIEW IF EXISTS public."bo_service_feature_flags_defaults";
DROP VIEW IF EXISTS public."bo_service_footer_items_defaults";
DROP VIEW IF EXISTS public."bo_service_instant_games_defaults";
DROP VIEW IF EXISTS public."bo_service_login_methods_defaults";
DROP VIEW IF EXISTS public."bo_service_menu_items_defaults";
DROP VIEW IF EXISTS public."bo_service_menus";
DROP VIEW IF EXISTS public."bo_service_social_links_defaults";
DROP VIEW IF EXISTS public."bo_service_translations_defaults";
DROP VIEW IF EXISTS public."bo_services";
DROP VIEW IF EXISTS public."bo_translation_keys";
DROP VIEW IF EXISTS public."bo_translation_overrides";
DROP VIEW IF EXISTS public."bo_translation_sections";
DROP VIEW IF EXISTS public.bo_product_public_config;
DROP VIEW IF EXISTS public.bo_product_level_public_config;
DROP VIEW IF EXISTS public.bo_service_public_config_defaults;
DROP VIEW IF EXISTS public."profiles";
DROP VIEW IF EXISTS public."avatar_generations";
DROP VIEW IF EXISTS public."badges";
DROP VIEW IF EXISTS public."user_badges";
DROP VIEW IF EXISTS public."quiz_attempts";
DROP VIEW IF EXISTS public."content_attempts";
DROP VIEW IF EXISTS public."redeemed_reward_assets";
