/*
# Snapshot cache of get-product-config (docs/PRODUCT_CONFIG_CACHE.md)

Port of the BBM migration `20261218120000_product_config_cache.sql` (bravigo-migration, packs/bbm).
Derived tables: only the service role writes them, through the config_cache_* functions.

- Lookup modes: domain, slug-country, bundle-country, bundle-default. For bundle-* `slug` holds native_bundle_id.
- The promotion lease is a row with slug `__promotion_lock__` and status `failed`.

Differences from BBM: values are JSON text (jsonb, also used by PostgREST for embedded rows, reorders
object keys: apps would see another order than the live response), rows are deleted with their product, a source change and a publication exclude each
other, app_screens / app_screen_sections are not sources (this get-product-config does not read them).
*/

CREATE TABLE backoffice.product_config_cache (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id uuid NOT NULL REFERENCES backoffice.products(id) ON DELETE CASCADE,
  publication_id uuid NOT NULL,
  slug text NOT NULL,
  country_code text NOT NULL,
  language_code text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('staging', 'production')),
  domain text,
  lookup_mode text NOT NULL CHECK (
    lookup_mode IN ('domain', 'slug-country', 'bundle-country', 'bundle-default')
  ),
  status text NOT NULL CHECK (
    status IN ('building', 'active', 'superseded', 'failed', 'invalidated')
  ),
  timestamp timestamptz NOT NULL DEFAULT clock_timestamp(),
  valid_until timestamptz,
  expected_key_count integer NOT NULL CHECK (expected_key_count > 0),
  is_default_lang boolean NOT NULL DEFAULT false,
  CHECK (
    (lookup_mode = 'domain' AND domain IS NOT NULL)
    OR (
      lookup_mode IN ('slug-country', 'bundle-country', 'bundle-default')
      AND domain IS NULL
    )
  )
);

CREATE TABLE backoffice.product_config_cache_values (
  config_id uuid NOT NULL REFERENCES backoffice.product_config_cache(id) ON DELETE CASCADE,
  key text NOT NULL CHECK (length(key) > 0),
  value text NOT NULL,
  timestamp timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (config_id, key)
);

CREATE INDEX product_config_cache_product
  ON backoffice.product_config_cache (product_id, publication_id);

CREATE UNIQUE INDEX product_config_cache_active_domain
  ON backoffice.product_config_cache (domain, environment, language_code)
  WHERE status = 'active' AND lookup_mode = 'domain';

CREATE UNIQUE INDEX product_config_cache_active_slug
  ON backoffice.product_config_cache (slug, country_code, environment, language_code)
  WHERE status = 'active' AND lookup_mode = 'slug-country';

CREATE UNIQUE INDEX product_config_cache_active_bundle_country
  ON backoffice.product_config_cache (slug, country_code, environment, language_code)
  WHERE status = 'active' AND lookup_mode = 'bundle-country';

CREATE UNIQUE INDEX product_config_cache_active_bundle_default
  ON backoffice.product_config_cache (slug, environment, language_code)
  WHERE status = 'active' AND lookup_mode = 'bundle-default';

-- No policies: anon and authenticated never read or write these tables.
ALTER TABLE backoffice.product_config_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE backoffice.product_config_cache_values ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON backoffice.product_config_cache, backoffice.product_config_cache_values FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON backoffice.product_config_cache, backoffice.product_config_cache_values TO service_role;

CREATE OR REPLACE FUNCTION backoffice.config_cache_invalidate()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, backoffice, public
AS $$
BEGIN
  -- Shared with the exclusive lock of config_cache_publish: the update below sees the rows of a
  -- publication that just committed, and a publication waits for the changes in progress.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('backoffice.product_config_cache', 0));
  UPDATE backoffice.product_config_cache
  SET status = 'invalidated'
  WHERE status IN ('active', 'building');
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION backoffice.config_cache_invalidate() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'products',
    'services',
    'product_locales',
    'service_branding_defaults',
    'product_branding',
    'service_assets_defaults',
    'product_level_assets',
    'product_assets',
    'service_translations_defaults',
    'product_translations',
    'product_public_config',
    'service_feature_flags_defaults',
    'product_feature_flags',
    'product_signup_settings',
    'product_login_methods',
    'product_menu_items',
    'service_footer_items_defaults',
    'product_footer_items',
    'service_avatar_defaults',
    'product_avatar',
    'locale_avatar',
    'product_menu_item_tiers',
    'product_footer_hidden_pages',
    'page_behaviour_rules',
    'page_behaviour_tier_rules',
    'product_documents',
    'product_document_versions',
    'product_content_consumption_rules',
    'product_unsubscribe_methods'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER config_cache_source_changed AFTER INSERT OR UPDATE OR DELETE ON backoffice.%I FOR EACH STATEMENT EXECUTE FUNCTION backoffice.config_cache_invalidate()',
      tbl
    );
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION backoffice.config_cache_begin(p_product uuid)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = pg_catalog, backoffice, public
AS $$
DECLARE
  pub uuid := gen_random_uuid();
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_product::text, 0));
  UPDATE backoffice.product_config_cache
  SET status = 'invalidated'
  WHERE product_id = p_product AND status IN ('active', 'building');
  INSERT INTO backoffice.product_config_cache (
    product_id, publication_id, slug, country_code, language_code,
    environment, lookup_mode, status, expected_key_count
  ) VALUES (
    p_product, pub, '', '', '', 'staging', 'slug-country', 'building', 1
  );
  RETURN pub;
END;
$$;

CREATE OR REPLACE FUNCTION backoffice.config_cache_publish(
  p_product uuid,
  p_publication uuid,
  p_configs json
)
RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, backoffice, public
AS $$
DECLARE
  item json;
  ident uuid;
  stamp timestamptz;
  total integer := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('backoffice.product_config_cache', 0));
  PERFORM pg_advisory_xact_lock(hashtextextended(p_product::text, 0));
  SELECT timestamp INTO stamp
  FROM backoffice.product_config_cache
  WHERE product_id = p_product
    AND publication_id = p_publication
    AND status = 'building'
  FOR UPDATE;
  IF stamp IS NULL THEN
    RAISE EXCEPTION 'Publication invalidated by a source change or newer publication';
  END IF;
  IF json_typeof(p_configs) <> 'array'
     OR json_array_length(p_configs) = 0
     OR NOT EXISTS (
       SELECT 1 FROM json_array_elements(p_configs) c WHERE c->>'environment' = 'staging'
     )
     OR NOT EXISTS (
       SELECT 1 FROM json_array_elements(p_configs) c WHERE c->>'environment' = 'production'
     )
  THEN
    RAISE EXCEPTION 'Both environments required';
  END IF;

  UPDATE backoffice.product_config_cache
  SET status = 'superseded'
  WHERE product_id = p_product AND status = 'active';

  FOR item IN SELECT * FROM json_array_elements(p_configs) LOOP
    IF item->'payload'->>'ok' IS DISTINCT FROM 'true'
       OR item->'payload'->'product'->>'id' IS DISTINCT FROM p_product::text
       OR json_typeof(item->'payload'->'language'->'is_default') IS DISTINCT FROM 'boolean'
    THEN
      RAISE EXCEPTION 'Invalid configuration';
    END IF;
    ident := gen_random_uuid();
    INSERT INTO backoffice.product_config_cache (
      id, product_id, publication_id, slug, country_code, language_code,
      environment, domain, lookup_mode, status, timestamp, valid_until,
      expected_key_count, is_default_lang
    ) VALUES (
      ident,
      p_product,
      p_publication,
      item->>'slug',
      item->>'country_code',
      item->>'language_code',
      item->>'environment',
      item->>'domain',
      item->>'lookup_mode',
      'active',
      stamp,
      (item->>'valid_until')::timestamptz,
      (SELECT count(*) FROM json_object_keys(item->'payload')),
      (item->'payload'->'language'->>'is_default')::boolean
    );
    INSERT INTO backoffice.product_config_cache_values (config_id, key, value, timestamp)
    SELECT ident, key, value::text, stamp
    FROM json_each(item->'payload');
    total := total + 1;
  END LOOP;

  DELETE FROM backoffice.product_config_cache_values
  WHERE config_id IN (
    SELECT id FROM backoffice.product_config_cache
    WHERE product_id = p_product
      AND (publication_id <> p_publication OR status <> 'active')
  );
  DELETE FROM backoffice.product_config_cache
  WHERE product_id = p_product
    AND (publication_id <> p_publication OR status <> 'active');

  RETURN total;
END;
$$;

CREATE OR REPLACE FUNCTION backoffice.config_cache_lock(
  p_product uuid,
  p_token uuid DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = pg_catalog, backoffice, public
AS $$
DECLARE
  token uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(p_product::text, 0));
  IF p_token IS NOT NULL THEN
    DELETE FROM backoffice.product_config_cache
    WHERE product_id = p_product
      AND publication_id = p_token
      AND slug = '__promotion_lock__'
      AND status = 'failed';
    RETURN p_token;
  END IF;
  IF EXISTS (
    SELECT 1
    FROM backoffice.product_config_cache
    WHERE product_id = p_product
      AND slug = '__promotion_lock__'
      AND status = 'failed'
      AND timestamp > clock_timestamp() - interval '1 hour'
  ) THEN
    RAISE EXCEPTION 'Promotion already running';
  END IF;
  token := gen_random_uuid();
  INSERT INTO backoffice.product_config_cache (
    product_id, publication_id, slug, country_code, language_code,
    environment, lookup_mode, status, expected_key_count
  ) VALUES (
    p_product, token, '__promotion_lock__', '', '', 'staging', 'slug-country', 'failed', 1
  );
  UPDATE backoffice.product_config_cache
  SET status = 'invalidated'
  WHERE product_id = p_product AND status IN ('active', 'building');
  RETURN token;
END;
$$;

REVOKE EXECUTE ON FUNCTION backoffice.config_cache_begin(uuid) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION backoffice.config_cache_publish(uuid, uuid, json) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION backoffice.config_cache_lock(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION backoffice.config_cache_begin(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION backoffice.config_cache_publish(uuid, uuid, json) TO service_role;
GRANT EXECUTE ON FUNCTION backoffice.config_cache_lock(uuid, uuid) TO service_role;
