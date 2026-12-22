import { assertEquals, assertMatch } from "@std/assert";
import { type FakeSupabase, get, loadFunction, post, readJson, withFake } from "./harness.ts";

const handler = await loadFunction("get-product-config");

type Row = Record<string, unknown>;

const SERVICE = "svc-1";
const PRODUCT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const LEASE = "33333333-3333-4333-8333-333333333333";
const PUBLICATION = "44444444-4444-4444-8444-444444444444";
const CACHE = "backoffice.product_config_cache";

function seed(fake: FakeSupabase, operator: Row = {}, product: Row = {}) {
  fake.addAuthUser({ id: "user-1", email: "op@test.it", token: "op-token" });
  fake.seed("backoffice.backoffice_users", [
    { user_id: "user-1", role: "editor", is_active: true, service_scope: [], product_scope: [], ...operator },
  ]);
  fake.seed("backoffice.services", [{ id: SERVICE, slug: "test", display_name: "Test", status: "active" }]);
  fake.seed("backoffice.products", [{
    id: PRODUCT, service_id: SERVICE, slug: "it-test", display_name: "Test IT", country_code: "IT", status: "active",
    is_default: true, native_bundle_id: "com.test.app", hostname_staging: "staging.test.it", hostname_production: "www.test.it", ...product,
  }]);
  fake.seed("backoffice.product_locales", ["it", "en"].map((code) => ({
    id: `loc-${code}`, product_id: PRODUCT, language_code: code, display_name: code, is_default: code === "it", status: "active", locale_override: null,
  })));
}

/** Stands in for the config_cache_* functions; `publish` stores the snapshots like the migration does. */
function fakeRpc(fake: FakeSupabase, errors: Record<string, string> = {}) {
  const calls: { name: string; body: Row }[] = [];
  const answer = async (name: string, req: Request): Promise<Response> => {
    const body = await req.clone().json() as Row;
    calls.push({ name, body });
    if (errors[name]) return Response.json({ code: "P0001", message: errors[name], details: null, hint: null }, { status: 400 });
    if (name === "begin") return Response.json(PUBLICATION);
    if (name === "lock") {
      if (!body.p_token) fake.seed(CACHE, [lease()]);
      return Response.json(body.p_token ?? LEASE);
    }
    const configs = body.p_configs as Row[];
    fake.seed(CACHE, configs.map(({ payload, ...columns }) => ({
      ...columns,
      status: "active",
      is_default_lang: ((payload as Row).language as Row).is_default,
      expected_key_count: Object.keys(payload as Row).length,
      product_config_cache_values: Object.entries(payload as Row).map(([key, value]) => ({ key, value: JSON.stringify(value) })),
    })));
    return Response.json(configs.length);
  };
  fake.route((req, url) => {
    const name = url.pathname.match(/\/rest\/v1\/rpc\/config_cache_(\w+)$/)?.[1];
    return name ? answer(name, req) : undefined;
  });
  return calls;
}

const lease = (timestamp = new Date().toISOString()): Row => ({
  product_id: PRODUCT, publication_id: LEASE, slug: "__promotion_lock__", status: "failed", timestamp,
});

async function publish(body: unknown, token = "op-token") {
  const res = await handler(post("get-product-config", body, { Authorization: `Bearer ${token}` }));
  return { status: res.status, body: await readJson(res) };
}

const refresh = () => publish({ product_id: PRODUCT, action: "refresh", token: LEASE });

async function read(params: Record<string, string>) {
  const res = await handler(get("get-product-config", params));
  return { hit: res.headers.get("X-GPC-Cache") === "hit", status: res.status, body: await readJson(res) };
}

async function withCacheOn(fn: () => Promise<void>) {
  Deno.env.set("GPC_SNAPSHOT_CACHE", "true");
  try {
    await fn();
  } finally {
    Deno.env.delete("GPC_SNAPSHOT_CACHE");
  }
}

Deno.test("config cache: only operators in scope can publish", async () => {
  const body = { product_id: PRODUCT, action: "invalidate" };
  const statusFor = (operator: Row, token?: string) =>
    withFake(async (fake) => {
      seed(fake, operator);
      fakeRpc(fake);
      return (await publish(body, token)).status;
    });
  assertEquals(await statusFor({}, "someone-else"), 401);
  assertEquals(await statusFor({ is_active: false }), 403);
  assertEquals(await statusFor({ role: "viewer" }), 403);
  assertEquals(await statusFor({ service_scope: ["other"] }), 403);
  assertEquals(await statusFor({ product_scope: ["fr-test"] }), 403);
  assertEquals(await statusFor({ service_scope: ["test"], product_scope: ["it-test"] }), 200);
  assertEquals(await statusFor({ role: "admin", service_scope: ["other"] }), 200);
});

Deno.test("config cache: invalid requests", async () => {
  await withFake(async (fake) => {
    seed(fake);
    const calls = fakeRpc(fake);
    for (const body of ["{", { product_id: "x", action: "invalidate" }, { product_id: PRODUCT, action: "drop" }, { product_id: PRODUCT, action: "refresh" }, { product_id: PRODUCT, action: "release" }]) {
      assertEquals((await publish(body)).status, 400);
    }
    assertEquals((await publish({ product_id: OTHER, action: "invalidate" })).status, 404);
    assertEquals(calls.length, 0);
  });
});

Deno.test("config cache: invalidate takes the lease, release gives it back", async () => {
  await withFake(async (fake) => {
    seed(fake);
    const calls = fakeRpc(fake);
    assertEquals((await publish({ product_id: PRODUCT, action: "invalidate" })).body, { ok: true, token: LEASE });
    assertEquals((await publish({ product_id: PRODUCT, action: "release", token: LEASE })).body.ok, true);
    assertEquals(calls.map((c) => c.body), [{ p_product: PRODUCT, p_token: null }, { p_product: PRODUCT, p_token: LEASE }]);
  });
  for (const [message, status] of [["Promotion already running", 409], ["function does not exist", 500]] as const) {
    await withFake(async (fake) => {
      seed(fake);
      fakeRpc(fake, { lock: message });
      assertEquals((await publish({ product_id: PRODUCT, action: "invalidate" })).status, status);
    });
  }
});

Deno.test("config cache: refresh needs a lease that is not expired", async () => {
  await withFake(async (fake) => {
    seed(fake);
    const calls = fakeRpc(fake);
    assertEquals((await refresh()).status, 409);
    fake.seed(CACHE, [lease(new Date(Date.now() - 61 * 60 * 1000).toISOString())]);
    assertEquals((await refresh()).status, 409);
    assertEquals(calls.length, 0);
  });
});

Deno.test("config cache: a snapshot equals the live response for every lookup, language and environment", async () => {
  await withFake(async (fake) => {
    seed(fake);
    fake.seed("backoffice.product_translations", [
      { product_locale_id: "loc-en", environment: "production", namespace: "home", key: "title", value: "Hi" },
    ]);
    fakeRpc(fake);
    fake.seed(CACHE, [lease()]);
    assertEquals((await refresh()).body, { ok: true, configurations: 16 });

    const lookups: Record<string, string>[] = [
      { slug: "test", country_code: "it" },
      { domain: "https://www.test.it/" },
      { domain: "staging.test.it", environment: "staging" },
      { bundle_id: " com.test.app ", country_code: "IT", environment: "staging" },
      { bundle_id: "com.test.app" },
    ];
    for (const lookup of lookups) {
      for (const language of [{}, { language_code: "EN" }, { language_code: "de" }]) {
        const params = { ...lookup, ...language } as Record<string, string>;
        const live = await read(params);
        assertEquals([live.status, live.hit], [200, false]);
        await withCacheOn(async () => {
          const cached = await read(params);
          assertEquals(cached.hit, true, JSON.stringify(params));
          assertEquals(cached.body, live.body);
        });
      }
    }

    await withCacheOn(async () => {
      assertEquals((await read({ slug: "test", country_code: "IT", "show-dict": "1" })).hit, false);
      // Country without a product: the live path falls back to the default one.
      const fallback = await read({ slug: "test", country_code: "ES" });
      assertEquals([fallback.hit, fallback.body.detected_by], [false, "slug+default"]);
      const noAuth = await handler(new Request("http://edge.test/get-product-config?domain=www.test.it"));
      assertEquals(noAuth.status, 401);
    });
  });
});

Deno.test("config cache: an unusable snapshot of the requested language is built live, not served in the default one", async () => {
  await withFake(async (fake) => {
    seed(fake);
    fake.seed("backoffice.locale_avatar", [
      { product_locale_id: "loc-en", environment: "production", enabled: true, event: "xmas", valid_from: "2099-01-01T00:00:00Z", valid_to: null },
    ]);
    fakeRpc(fake);
    fake.seed(CACHE, [lease()]);
    assertEquals((await refresh()).status, 200);
    const en = fake.rows(CACHE).filter((r) => r.language_code === "en" && r.environment === "production");
    assertEquals(new Set(en.map((r) => r.valid_until)), new Set(["2099-01-01T00:00:00.000Z"]));

    for (const broken of [{ valid_until: "2020-01-01T00:00:00Z" }, { valid_until: null, expected_key_count: 1 }]) {
      for (const r of en) Object.assign(r, broken);
      await withCacheOn(async () => {
        const res = await read({ domain: "www.test.it", language_code: "en" });
        assertEquals([res.hit, (res.body.language as Row).code], [false, "en"]);
      });
    }
    fake.fail(CACHE);
    await withCacheOn(async () => assertEquals((await read({ domain: "www.test.it" })).status, 200));
  });
});

Deno.test("config cache: nothing is published when a configuration is ambiguous, incomplete or changed meanwhile", async () => {
  const failure = (setup: (fake: FakeSupabase) => void, rpcErrors?: Record<string, string>, product?: Row) =>
    withFake(async (fake) => {
      seed(fake, {}, product);
      const calls = fakeRpc(fake, rpcErrors);
      fake.seed(CACHE, [lease()]);
      setup(fake);
      const res = await refresh();
      assertEquals(res.status, 500);
      return { error: String(res.body.error), published: calls.some((c) => c.name === "publish") };
    });

  // Two active products in the country, no hostname and no bundle.
  const ambiguous = await failure(
    (fake) => fake.rows("backoffice.products").push({ ...fake.rows("backoffice.products")[0], id: OTHER, is_default: false }),
    {},
    { native_bundle_id: null, hostname_staging: null, hostname_production: null },
  );
  assertMatch(ambiguous.error, /hostname or bundle id is required for this product in staging/);
  assertEquals(ambiguous.published, false);

  const incomplete = await failure((fake) => fake.fail("backoffice.product_translations"));
  assertMatch(incomplete.error, /could not be read completely/);
  assertEquals(incomplete.published, false);

  assertMatch((await failure((fake) => fake.seed("backoffice.product_locales", []))).error, /No active languages/);
  assertMatch((await failure(() => {}, { publish: "Publication invalidated" })).error, /retry promotion/);
});
