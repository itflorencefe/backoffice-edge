/*
  BBM pack seed: authentication for product za-bbm and service bbm defaults.
  Product rows (msisdn + google + email) and the authentication settings row (login type OTP,
  suggested country ZA) feed get-product-config `authentication`.
  Service defaults are the clone-service template (not a runtime fallback).
  Google config.app_id is the OAuth web client ID (optional at the DB layer;
  empty remains valid — the app may fall back to EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID).

  backoffice-edge: same data as BackOfficeWinfinity 2.0.0-rc2 seed 11, but product method configs use
  the authentication shape required by 20261126120000 (email { email_max_length, pwd_format }, msisdn {}),
  since seeds run after the migrations.
*/
DO $$
DECLARE
  v_service uuid;
  v_product uuid;
  v_google_app_id text := '479967496515-tn894uhnme68r1gcj67amp4v5c1kqgvl.apps.googleusercontent.com';
BEGIN
  SELECT s.id, p.id INTO v_service, v_product
  FROM backoffice.services s
  JOIN backoffice.products p ON p.service_id = s.id
  WHERE s.slug = 'bbm' AND p.slug = 'za-bbm';

  IF v_service IS NULL OR v_product IS NULL THEN
    RAISE NOTICE 'Skipped seed 11: service bbm / product za-bbm not found';
    RETURN;
  END IF;

  INSERT INTO backoffice.product_login_methods (
    id, product_id, environment, type, enabled, is_default, display_order,
    label_i18n_key, icon, allow_signup, feature_flag, min_app_version, max_app_version,
    config, signup_url, updated_by
  )
  SELECT v.id, v_product, v.environment, v.type, v.enabled, v.is_default, v.display_order,
         v.label_i18n_key, v.icon, false, v.feature_flag, v.min_app_version, v.max_app_version,
         v.config, NULL, v.updated_by
  FROM (VALUES
  ('f3a163f9-c2b7-4f4e-bb66-314600dc36ad'::uuid, 'staging', 'msisdn', true, false, 20,
   'login.tab.msisdn', 'phone', NULL, NULL, NULL,
   '{}'::jsonb, NULL::uuid),
  ('47378a51-5ddf-44b6-bcab-4e3cefab6043'::uuid, 'production', 'msisdn', true, false, 20,
   'login.tab.msisdn', 'phone', NULL, NULL, NULL,
   '{}'::jsonb, 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'::uuid),
  ('8f57fe52-054f-40d4-96a3-76f5dc9f7093'::uuid, 'staging', 'google', true, false, 30,
   'login.tab.google', 'google', NULL, NULL, NULL,
   jsonb_build_object('app_id', v_google_app_id), NULL::uuid),
  ('a674d554-081b-442c-a336-834bb3351dcb'::uuid, 'production', 'google', true, false, 30,
   'login.tab.google', 'google', NULL, NULL, NULL,
   jsonb_build_object('app_id', v_google_app_id), 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'::uuid),
  ('4d304bab-8010-4dbf-a934-0aa4dc8042b6'::uuid, 'staging', 'email', true, false, 40,
   'login.tab.email', 'mail', NULL, NULL, NULL,
   '{"email_max_length":100,"pwd_format":"ALPHA_NUMERIC"}'::jsonb, 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'::uuid),
  ('bbb4dccf-1088-45d8-a586-f905413836da'::uuid, 'production', 'email', true, false, 40,
   'login.tab.email', 'mail', NULL, NULL, NULL,
   '{"email_max_length":100,"pwd_format":"ALPHA_NUMERIC"}'::jsonb, 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'::uuid)
  ) AS v(
    id, environment, type, enabled, is_default, display_order,
    label_i18n_key, icon, feature_flag, min_app_version, max_app_version,
    config, updated_by
  )
  ON CONFLICT (product_id, environment, type) DO NOTHING;

  -- Fill a blank Google app_id on already-seeded product rows without touching other keys.
  UPDATE backoffice.product_login_methods
  SET
    config = jsonb_set(coalesce(config, '{}'::jsonb), '{app_id}', to_jsonb(v_google_app_id)),
    updated_at = now()
  WHERE product_id = v_product
    AND type = 'google'
    AND coalesce(config->>'app_id', '') = '';

  -- Authentication settings (OTP login: forgot / change password stay off on both channels).
  INSERT INTO backoffice.product_signup_settings (
    product_id, environment, enabled, login_type, suggested_countries, channel_settings, auth_urls
  )
  SELECT v_product, env, false, 'OTP',
    '{"ZA":{"msisdn_prefix":"+27","msisdn_max_length":10,"msisdn_regex":"^(?:\\+?27|0)?[6-8][0-9]{8}$","pwd_format":"ALPHA_NUMERIC"}}'::jsonb,
    '{"email":{"signup":{"enable":false,"triangulation":"OFF","confirm_method":"OTP"},"forgot":{"enable":false,"type":[]},"change_pwd":{"enable":false}},"msisdn":{"msisdn_pinless":false,"signup":{"enable":false,"triangulation":"OFF","confirm_method":"OTP"},"forgot":{"enable":false,"type":[]},"change_pwd":{"enable":false}}}'::jsonb,
    '{"signup":"","forgot":"","change_pwd":""}'::jsonb
  FROM unnest(ARRAY['staging', 'production']) AS env
  ON CONFLICT (product_id, environment) DO NOTHING;

  INSERT INTO backoffice.service_login_methods_defaults (
    service_id, environment, method_key, enabled, display_order, config
  )
  SELECT v_service, v.environment, v.method_key, v.enabled, v.display_order, v.config
  FROM (VALUES
  ('staging', 'msisdn', true, 20,
   '{"mode":"otp","otp_length":6,"otp_channel":"sms","otp_ttl_seconds":300,"otp_max_attempts":5,"otp_numeric_only":true,"otp_resend_seconds":30,"error_message_i18n_key":"login.msisdn.error"}'::jsonb),
  ('production', 'msisdn', true, 20,
   '{"mode":"otp","otp_length":6,"otp_channel":"sms","otp_ttl_seconds":300,"otp_max_attempts":5,"otp_numeric_only":true,"otp_resend_seconds":30,"error_message_i18n_key":"login.msisdn.error"}'::jsonb),
  ('staging', 'google', true, 30,
   '{"app_id":"479967496515-tn894uhnme68r1gcj67amp4v5c1kqgvl.apps.googleusercontent.com"}'::jsonb),
  ('production', 'google', true, 30,
   '{"app_id":"479967496515-tn894uhnme68r1gcj67amp4v5c1kqgvl.apps.googleusercontent.com"}'::jsonb),
  ('staging', 'email', true, 40,
   '{"mode":"otp","otp_length":6,"email_regex":"^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$","otp_channel":"email","otp_ttl_seconds":300,"otp_max_attempts":5,"otp_numeric_only":true,"email_regex_flags":"i","otp_resend_seconds":30,"error_message_i18n_key":"login.email.error"}'::jsonb),
  ('production', 'email', true, 40,
   '{"mode":"otp","otp_length":6,"email_regex":"^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$","otp_channel":"email","otp_ttl_seconds":300,"otp_max_attempts":5,"otp_numeric_only":true,"email_regex_flags":"i","otp_resend_seconds":30,"error_message_i18n_key":"login.email.error"}'::jsonb)
  ) AS v(environment, method_key, enabled, display_order, config)
  ON CONFLICT (service_id, environment, method_key) DO NOTHING;

  UPDATE backoffice.service_login_methods_defaults
  SET
    config = jsonb_set(coalesce(config, '{}'::jsonb), '{app_id}', to_jsonb(v_google_app_id)),
    updated_at = now()
  WHERE service_id = v_service
    AND method_key = 'google'
    AND coalesce(config->>'app_id', '') = '';
END $$;
