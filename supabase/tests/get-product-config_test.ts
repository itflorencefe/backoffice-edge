import { assertEquals, assertMatch } from "@std/assert";
import { type FakeSupabase, get, loadFunction, readJson, withFake } from "./harness.ts";

const handler = await loadFunction("get-product-config");

type Row = Record<string, unknown>;

const SERVICE = "svc-1";
const PRODUCT = "prod-it";
const LOC_IT = "loc-it";
const LOC_EN = "loc-en";

function seedProduct(fake: FakeSupabase) {
  fake.seed("backoffice.services", [{ id: SERVICE, slug: "test", display_name: "Test", status: "active" }]);
  fake.seed("backoffice.products", [
    {
      id: PRODUCT, service_id: SERVICE, slug: "it-test", display_name: "Test IT", country_code: "IT", status: "active",
      is_default: false, native_bundle_id: null, hostname_staging: "staging.test.it", hostname_production: "www.test.it",
    },
    {
      id: "prod-fr", service_id: SERVICE, slug: "fr-test", display_name: "Test FR", country_code: "FR", status: "active",
      is_default: true, native_bundle_id: null, hostname_staging: null, hostname_production: null,
    },
  ]);
  fake.seed("backoffice.product_locales", [
    { id: LOC_IT, product_id: PRODUCT, language_code: "it", display_name: "Italiano", is_default: true, status: "active", locale_override: null, footer_columns_staging: 3, footer_columns_production: 2 },
    { id: LOC_EN, product_id: PRODUCT, language_code: "en", display_name: "English", is_default: false, status: "active", locale_override: "en-GB", footer_columns_staging: 1, footer_columns_production: 1 },
    { id: "loc-fr", product_id: "prod-fr", language_code: "fr", display_name: "Français", is_default: true, status: "active", locale_override: null, footer_columns_staging: 1, footer_columns_production: 1 },
  ]);
}

async function call(params: Record<string, string>, headers?: Record<string, string>) {
  const res = await handler(get("get-product-config", params, headers));
  return { status: res.status, body: await readJson(res) };
}

const base = { slug: "test", country_code: "it", environment: "staging" };

Deno.test("get-product-config: request validation", async () => {
  const noAuth = await handler(new Request("http://edge.test/get-product-config?slug=test&country_code=IT"));
  assertEquals(noAuth.status, 401);
  assertEquals((await call({ slug: "test" })).status, 400);
  assertEquals((await call({ ...base, environment: "dev" })).body, { ok: false, error: "environment must be 'staging' or 'production'" });
  const options = await handler(new Request("http://edge.test/get-product-config", { method: "OPTIONS" }));
  assertEquals(options.status, 200);
});

Deno.test("get-product-config: unknown service or product returns 404", async () => {
  await withFake(async () => {
    const { status, body } = await call(base);
    assertEquals(status, 404);
    assertMatch(String(body.error), /Service 'test' not found/);
  });
});

Deno.test("get-product-config: resolves by slug+country, by domain and falls back to the default product", async () => {
  await withFake(async (fake) => {
    seedProduct(fake);
    const bySlug = await call(base);
    assertEquals(bySlug.status, 200);
    assertEquals(bySlug.body.detected_by, "slug+country");
    assertEquals(bySlug.body.country_fallback, false);
    assertEquals((bySlug.body.product as Row).hostname, "staging.test.it");

    const byDomain = await call({ domain: "https://www.test.it/", environment: "production" });
    assertEquals(byDomain.body.detected_by, "domain");
    assertEquals((byDomain.body.product as Row).id, PRODUCT);

    const fallback = await call({ ...base, country_code: "ES" });
    assertEquals(fallback.body.detected_by, "slug+default");
    assertEquals(fallback.body.country_fallback, true);
    assertEquals((fallback.body.product as Row).id, "prod-fr");
  });
});

Deno.test("get-product-config: resolves by bundle_id (with country, or the default product of the bundle)", async () => {
  await withFake(async (fake) => {
    seedProduct(fake);
    for (const p of fake.rows("backoffice.products")) p.native_bundle_id = "com.test.app";

    const withCountry = await call({ bundle_id: "com.test.app", country_code: "it", environment: "production" });
    assertEquals(withCountry.status, 200);
    assertEquals(withCountry.body.detected_by, "bundle_id+country");
    assertEquals((withCountry.body.product as Row).id, PRODUCT);

    const bundleOnly = await call({ bundle_id: " com.test.app ", environment: "production" });
    assertEquals(bundleOnly.status, 200);
    assertEquals(bundleOnly.body.detected_by, "bundle_id+default");
    assertEquals((bundleOnly.body.product as Row).id, "prod-fr");

    const unknownCountry = await call({ bundle_id: "com.test.app", country_code: "es", environment: "production" });
    assertEquals(unknownCountry.body.detected_by, "bundle_id+default");

    const unknownBundle = await call({ bundle_id: "com.other.app", environment: "production" });
    assertEquals(unknownBundle.status, 404);

    const blank = await call({ bundle_id: "  ", environment: "production" });
    assertEquals(blank.status, 400);
    assertMatch(String(blank.body.error), /'bundle_id'/);
  });
});

Deno.test("get-product-config: language resolution and locale codes", async () => {
  await withFake(async (fake) => {
    seedProduct(fake);
    const def = await call(base);
    assertEquals(def.body.language, { code: "it", display_name: "Italiano", is_default: true, locale: "it-IT" });
    assertEquals(def.body.footer_columns, 3);

    const en = await call({ ...base, language_code: "EN" });
    assertEquals((en.body.language as Row).code, "en");
    assertEquals((en.body.language as Row).locale, "en-GB");

    const unknown = await call({ ...base, language_code: "de" });
    assertEquals((unknown.body.language as Row).code, "it");
    assertEquals((def.body.available_languages as Row[]).map((l) => l.code), ["it", "en"]);
  });
});

Deno.test("get-product-config: product without active languages returns 404", async () => {
  await withFake(async (fake) => {
    seedProduct(fake);
    fake.seed("backoffice.product_locales", []);
    const { status, body } = await call(base);
    assertEquals(status, 404);
    assertEquals(body.error, "No active language configured for this product");
  });
});

Deno.test("get-product-config: locale values override service defaults", async () => {
  await withFake(async (fake) => {
    seedProduct(fake);
    const env = { environment: "staging" };
    fake.seed("backoffice.service_branding_defaults", [
      { service_id: SERVICE, ...env, colors: { primary: "#000", secondary: "#111" }, fonts: { body: "Inter" } },
    ]);
    fake.seed("backoffice.product_branding", [{ product_locale_id: LOC_IT, ...env, colors: { primary: "#f00" } }]);
    fake.seed("backoffice.service_translations_defaults", [
      { service_id: SERVICE, ...env, language_code: "it", namespace: "home", key: "title", value: "Servizio" },
      { service_id: SERVICE, ...env, language_code: "it", namespace: "home", key: "cta", value: "Gioca" },
      { service_id: SERVICE, ...env, language_code: "en", namespace: "home", key: "title", value: "English" },
    ]);
    fake.seed("backoffice.product_translations", [
      { product_locale_id: LOC_IT, ...env, namespace: "home", key: "title", value: "Prodotto" },
      { product_locale_id: LOC_IT, environment: "production", namespace: "home", key: "cta", value: "Prod" },
    ]);
    // One table, three owners: service < product < locale.
    fake.seed("backoffice.product_public_config", [
      { service_id: SERVICE, ...env, key: "A", value: "svc" },
      { service_id: SERVICE, ...env, key: "B", value: "svc" },
      { service_id: SERVICE, ...env, key: "C", value: "svc" },
      { product_id: PRODUCT, ...env, key: "B", value: "prd" },
      { product_id: PRODUCT, ...env, key: "C", value: "prd" },
      { product_locale_id: LOC_IT, ...env, key: "B", value: "loc" },
    ]);
    fake.seed("backoffice.service_feature_flags_defaults", [
      { service_id: SERVICE, ...env, flag_key: "quiz", enabled: false },
      { service_id: SERVICE, ...env, flag_key: "games", enabled: true },
    ]);
    fake.seed("backoffice.product_feature_flags", [{ product_locale_id: LOC_IT, ...env, flag_key: "quiz", enabled: true }]);

    const { body } = await call(base);
    assertEquals((body.branding as Row).colors, { primary: "#f00", secondary: "#111" });
    assertEquals((body.branding as Row).fonts, { body: "Inter" });
    assertEquals(body.translations, { home: { title: "Prodotto", cta: "Gioca" } });
    assertEquals(body.config, { A: "svc", B: "loc", C: "prd" });
    assertEquals(body.feature_flags, { quiz: true, games: true });

    const dict = await call({ ...base, "show-dict": "1" });
    assertEquals(dict.body.translations, { home: { title: "title", cta: "cta" } });
  });
});

Deno.test("get-product-config: authentication block (type, suggested countries, url, enabled methods only)", async () => {
  await withFake(async (fake) => {
    seedProduct(fake);
    fake.seed("backoffice.product_login_methods", [
      { product_id: PRODUCT, environment: "staging", type: "google", enabled: true, config: { app_id: "g-1", secret: "x" } },
      { product_id: PRODUCT, environment: "staging", type: "email", enabled: true, config: { email_max_length: 80, pwd_format: "NUMERIC" } },
      { product_id: PRODUCT, environment: "staging", type: "msisdn", enabled: true, config: { countries: { IT: {} } } },
      { product_id: PRODUCT, environment: "staging", type: "pub_k", enabled: true, config: { key: "K", app_id: "no" } },
      { product_id: PRODUCT, environment: "staging", type: "apple", enabled: false, config: { app_id: "off" } },
      { product_id: PRODUCT, environment: "production", type: "discord", enabled: true, config: { app_id: "prod" } },
    ]);
    const flows = (pinless: boolean) => ({
      ...(pinless ? { msisdn_pinless: true } : {}),
      signup: { enable: true, triangulation: "OPTIONAL", confirm_method: "TOKEN", url: "/legacy" },
      forgot: { enable: true, type: ["RESET", "OTP"] },
      change_pwd: { enable: true },
    });
    fake.seed("backoffice.product_signup_settings", [
      {
        product_id: PRODUCT, environment: "staging", login_type: "PSW",
        suggested_countries: { IT: { msisdn_prefix: "+39", msisdn_max_length: "10", msisdn_regex: "^3\\d+$", pwd_format: "NUMERIC", extra: 1 } },
        auth_urls: { signup: "/subscribe", forgot: "https://x.test/forgot" },
        channel_settings: { email: flows(false), msisdn: flows(true) },
      },
    ]);
    const auth = (await call(base)).body.authentication as Row;
    assertEquals(Object.keys(auth), ["type", "suggested_countries", "url", "methods"]);
    assertEquals(auth.type, "PSW");
    assertEquals(auth.suggested_countries, { IT: { msisdn_prefix: "+39", msisdn_max_length: 10, msisdn_regex: "^3\\d+$", pwd_format: "NUMERIC" } });
    assertEquals(auth.url, { signup: "/subscribe", forgot: "https://x.test/forgot", change_pwd: "" });
    const methods = auth.methods as Record<string, Row>;
    assertEquals(Object.keys(methods), ["email", "msisdn", "google", "pub_k"]);
    assertEquals(methods.email, {
      email_max_length: 80, pwd_format: "NUMERIC",
      signup: { enable: true, triangulation: "OPTIONAL", confirm_method: "TOKEN" },
      forgot: { enable: true, type: ["RESET", "OTP"] },
      change_pwd: { enable: true },
    });
    // Pinless MSISDN: forgot / change password forced off.
    assertEquals(methods.msisdn, {
      msisdn_pinless: true,
      signup: { enable: true, triangulation: "OPTIONAL", confirm_method: "TOKEN" },
      forgot: { enable: false, type: ["RESET", "OTP"] },
      change_pwd: { enable: false },
    });
    assertEquals(methods.google, { app_id: "g-1" });
    assertEquals(methods.pub_k, { key: "K" });
    assertEquals("login_methods" in (await call(base)).body, false);
  });
});

Deno.test("get-product-config: OTP login forces forgot / change password off; no settings row gives the defaults", async () => {
  await withFake(async (fake) => {
    seedProduct(fake);
    fake.seed("backoffice.product_login_methods", [
      { product_id: PRODUCT, environment: "staging", type: "email", enabled: true, config: { email_max_length: 100, pwd_format: "ALPHA_NUMERIC" } },
    ]);
    fake.seed("backoffice.product_signup_settings", [
      {
        product_id: PRODUCT, environment: "staging", login_type: "OTP", suggested_countries: {}, auth_urls: {},
        channel_settings: { email: { forgot: { enable: true, type: ["RESET"] }, change_pwd: { enable: true } } },
      },
    ]);
    const email = ((await call(base)).body.authentication as { methods: Record<string, Row> }).methods.email;
    assertEquals(email.forgot, { enable: false, type: ["RESET"] });
    assertEquals(email.change_pwd, { enable: false });
    assertEquals(email.signup, { enable: false, triangulation: "OFF", confirm_method: "OTP" });

    // No rows at all: PSW, empty countries / urls / methods, no service fallback.
    fake.seed("backoffice.product_login_methods", []);
    fake.seed("backoffice.product_signup_settings", []);
    fake.seed("backoffice.service_login_methods_defaults", [
      { service_id: SERVICE, environment: "staging", method_key: "msisdn", enabled: true, display_order: 0, config: {} },
    ]);
    assertEquals((await call(base)).body.authentication, {
      type: "PSW", suggested_countries: {}, url: { signup: "", forgot: "", change_pwd: "" }, methods: {},
    });
  });
});

Deno.test("get-product-config: ATOM_PRODUCT_ID comes from the product columns of the environment", async () => {
  await withFake(async (fake) => {
    seedProduct(fake);
    fake.seed("backoffice.product_public_config", [
      { product_locale_id: LOC_IT, environment: "staging", key: "ATOM_PRODUCT_ID", value: "from-config" },
      { product_locale_id: LOC_IT, environment: "production", key: "ATOM_PRODUCT_ID", value: "from-config" },
    ]);
    const products = fake.rows("backoffice.products");
    fake.seed("backoffice.products", products.map((p) => (p.id === PRODUCT ? { ...p, atom_product_id_staging: 2883, atom_product_id_production: null } : p)));
    assertEquals(((await call(base)).body.config as Row).ATOM_PRODUCT_ID, "2883");
    // Production id unset: the public config value is kept.
    assertEquals(((await call({ ...base, environment: "production" })).body.config as Row).ATOM_PRODUCT_ID, "from-config");
  });
});

Deno.test("get-product-config: assets merge service < product < language, staging fallback, empty URLs skipped", async () => {
  await withFake(async (fake) => {
    seedProduct(fake);
    const asset = (key: string, url: string, extra: Row) => ({ asset_key: key, url, mime_type: "image/png", metadata: {}, ...extra });
    fake.seed("backoffice.service_assets_defaults", [
      asset("logo", "svc-logo", { service_id: SERVICE, environment: "staging" }),
      asset("bg", "svc-bg", { service_id: SERVICE, environment: "staging" }),
      asset("icon", "svc-icon", { service_id: SERVICE, environment: "staging" }),
      asset("empty", "  ", { service_id: SERVICE, environment: "staging" }),
    ]);
    fake.seed("backoffice.product_level_assets", [
      asset("logo", "prod-logo", { product_id: PRODUCT, environment: "staging" }),
      asset("bg", "prod-bg", { product_id: PRODUCT, environment: "staging" }),
      asset("splash", "prod-splash", { product_id: PRODUCT, environment: "production" }),
    ]);
    fake.seed("backoffice.product_assets", [asset("bg", "loc-bg", { product_locale_id: LOC_IT, environment: "staging" })]);

    const urls = (assets: unknown) => Object.fromEntries(Object.entries(assets as Record<string, Row>).map(([k, v]) => [k, v.url]));
    assertEquals(urls((await call(base)).body.assets), { logo: "prod-logo", bg: "loc-bg", icon: "svc-icon" });
    // Production: the service has no production rows, so its staging rows are used.
    assertEquals(urls((await call({ ...base, environment: "production" })).body.assets), {
      logo: "svc-logo", bg: "svc-bg", icon: "svc-icon", splash: "prod-splash",
    });
  });
});

Deno.test("get-product-config: menu items from Service, Product and Language rows", async () => {
  await withFake(async (fake) => {
    seedProduct(fake);
    const item = (id: string, owner: Row, key: string, order: number, extra: Row = {}) => ({
      id, environment: "staging", item_key: key, label: key, url: "", icon: "", icon_url: null, display_order: order,
      parent_key: null, visible: true, enabled: true, service_id: null, product_id: null, product_locale_id: null,
      route: null, external_url: null, auth_required: false, label_i18n_key: null, feature_flag: null, badge_text: null,
      badge_i18n_key: null, badge_color: null, min_app_version: null, max_app_version: null, screen_slug: null, ...owner, ...extra,
    });
    fake.seed("backoffice.product_menu_items", [
      item("s-home", { service_id: SERVICE }, "home", 0, { label: "Service home" }),
      item("p-home", { product_id: PRODUCT }, "home", 0, { label: "Product home", screen_slug: "home" }),
      item("s-vip", { service_id: SERVICE }, "vip", 1),
      item("l-vip", { product_locale_id: LOC_IT }, "vip", 1, { enabled: false }),
      item("s-news", { service_id: SERVICE }, "news", 2, { badge_i18n_key: "menuItems.newsBadge" }),
      // The starter menus model can repeat a key across menus of the same language.
      item("l-help-a", { product_locale_id: LOC_IT }, "help", 3, { label: "Help (main)" }),
      item("l-help-b", { product_locale_id: LOC_IT }, "help", 4, { label: "Help (footer)" }),
      item("en-only", { product_locale_id: LOC_EN }, "en", 0),
      item("other-svc", { service_id: "svc-2" }, "other", 0),
    ]);
    fake.seed("backoffice.product_menu_item_tiers", [
      { menu_item_id: "p-home", tier: "guest", visible: true, enabled: false, locked_action: "login", route: null, external_url: null, label: null, label_i18n_key: null, badge_text: null, badge_i18n_key: null, badge_color: null, display_order: 0, screen_slug: "login" },
    ]);
    const items = (await call(base)).body.menu_items as Row[];
    assertEquals(items.map((m) => [m.key, m.label]), [
      ["home", "Product home"], ["news", "news"], ["help", "Help (main)"], ["help", "Help (footer)"],
    ]);
    assertEquals(items[0].screen_slug, "home");
    assertEquals((items[0].tiers as Row[])[0].screen_slug, "login");
    assertEquals(items[1].badge_i18n_key, "menuItems.newsBadge");
  });
});

Deno.test("get-product-config: page behaviour merges Service > Product > Language per path", async () => {
  await withFake(async (fake) => {
    seedProduct(fake);
    const env = { environment: "staging", label: null, service_id: null, product_id: null, product_locale_id: null };
    fake.seed("backoffice.page_behaviour_rules", [
      { ...env, id: "s-games", service_id: SERVICE, path: "/games", position: 1, enabled: true },
      { ...env, id: "p-games", product_id: PRODUCT, path: "/games", position: 1, enabled: true, label: "Games" },
      { ...env, id: "s-vip", service_id: SERVICE, path: "/vip", position: 0, enabled: true },
      { ...env, id: "l-vip", product_locale_id: LOC_IT, path: "/vip", position: 0, enabled: false },
      { ...env, id: "s-quiz", service_id: SERVICE, path: "/quiz", position: 1, enabled: true },
      { ...env, id: "en-only", product_locale_id: LOC_EN, path: "/en", position: 0, enabled: true },
      { ...env, id: "other-svc", service_id: "svc-2", path: "/other", position: 0, enabled: true },
      { ...env, id: "prod-env", service_id: SERVICE, path: "/prod", position: 0, enabled: true, environment: "production" },
    ]);
    fake.seed("backoffice.page_behaviour_tier_rules", [
      { rule_id: "s-games", tier: "guest", action: "redirect", redirect_url: "/service", screen_slug: null },
      { rule_id: "p-games", tier: "guest", action: "redirect", redirect_url: "/login", screen_slug: null },
      { rule_id: "p-games", tier: "free", action: "screen", redirect_url: null, screen_slug: "upsell" },
      { rule_id: "p-games", tier: "premium", action: "none", redirect_url: null, screen_slug: null },
    ]);
    const rules = (await call(base)).body.page_behaviour as Row[];
    assertEquals(rules, [
      {
        path: "/games", label: "Games", position: 1,
        tiers: { guest: { type: "redirect", to: "/login" }, free: { type: "screen", to: "upsell" }, premium: { type: null, to: null } },
      },
      {
        path: "/quiz", position: 1,
        tiers: { guest: { type: null, to: null }, free: { type: null, to: null }, premium: { type: null, to: null } },
      },
    ]);
  });
});
