import { assertEquals } from "@std/assert";
import { create as createJwt } from "jsr:@zaubrik/djwt@3.0.2";
import { get, loadFunction, post, readJson, withFake } from "./harness.ts";

const SECRET = "test-secret-test-secret-test-secret-00";
const handler = await loadFunction("get-product-packs", { APP_JWT_SECRET: SECRET });

const APP = {
  sub: "profile-1", app_role: "app_user", absolute_reference: "abs-1",
  service_id: "11111111-1111-4111-8111-111111111111", product_id: "22222222-2222-4222-8222-222222222222",
};

async function appJwt(claims: Record<string, unknown> = APP): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const now = Math.floor(Date.now() / 1000);
  return await createJwt({ alg: "HS256", typ: "JWT" }, { iat: now, exp: now + 600, ...claims }, key);
}

const auth = async (claims?: Record<string, unknown>) => ({ Authorization: `Bearer ${await appJwt(claims)}` });

const row = {
  productId: 2930, packId: "50", packName: "Configured pack", value: 150,
  labels: [{ label: "Most popular", color: { type: "solid", value: "#6650CF" } }],
  offerId: "offer-9", price: 4.99, currency: "PEN",
};

Deno.test("get-product-packs: returns the configured packs of one Atom product, in saved order", async () => {
  await withFake(async (fake) => {
    fake.seed("backoffice.product_packs", [
      { ...row, packId: "60", sortOrder: 1, price: "1.50", providerName: "hidden", packOfferId: "link" },
      { ...row, sortOrder: 0, providerName: "hidden", packValidityEnd: "2099-01-01" },
      { ...row, productId: 1, packId: "other", sortOrder: 0 },
    ]);
    const headers = await auth();
    for (const res of [
      await handler(get("get-product-packs", { atomProductID: "2930" }, headers)),
      await handler(get("get-product-packs", { atom_product_id: "2930" }, headers)),
      await handler(post("get-product-packs", { atom_product_id: 2930 }, headers)),
    ]) {
      assertEquals(res.status, 200);
      assertEquals(res.headers.get("Cache-Control"), "no-store");
      assertEquals(await readJson(res), { ok: true, packs: [row, { ...row, packId: "60", price: 1.5 }] });
    }
    const empty = await handler(get("get-product-packs", { atomProductID: "77" }, headers));
    assertEquals(await readJson(empty), { ok: true, packs: [] });
  });
});

Deno.test("get-product-packs: an app JWT with the product identity is required", async () => {
  await withFake(async (fake) => {
    fake.seed("backoffice.product_packs", [{ ...row, sortOrder: 0 }]);
    const missing = await handler(new Request("http://edge.test/get-product-packs?atomProductID=2930"));
    assertEquals(missing.status, 401);
    await missing.body?.cancel();
    const forged = await handler(get("get-product-packs", { atomProductID: "2930" }, { Authorization: "Bearer a.b.c" }));
    assertEquals(forged.status, 401);
    await forged.body?.cancel();
    const noProduct = await handler(get("get-product-packs", { atomProductID: "2930" }, await auth({ ...APP, product_id: "" })));
    assertEquals(noProduct.status, 403);
    assertEquals(await readJson(noProduct), { ok: false, error: "Missing or invalid product identity in token." });
  });
});

Deno.test("get-product-packs: validation, methods and database failures", async () => {
  await withFake(async (fake) => {
    const headers = await auth();
    const options = await handler(new Request("http://edge.test/get-product-packs", { method: "OPTIONS" }));
    assertEquals(options.status, 204);
    const del = await handler(new Request("http://edge.test/get-product-packs?atom_product_id=1", { method: "DELETE" }));
    assertEquals(del.status, 405);
    await del.body?.cancel();
    for (const id of ["", "abc", "-1", "0", "1.5", "2147483648"]) {
      const res = await handler(get("get-product-packs", { atomProductID: id }, headers));
      assertEquals(res.status, 400, id);
      await res.body?.cancel();
    }
    const errors: unknown[] = [];
    const realError = console.error;
    console.error = (...args: unknown[]) => errors.push(args);
    try {
      fake.fail("backoffice.product_packs", "GET");
      const failed = await handler(get("get-product-packs", { atomProductID: "2930" }, headers));
      assertEquals(failed.status, 500);
      assertEquals(await readJson(failed), { ok: false, error: "Unable to load product packs." });
    } finally {
      console.error = realError;
    }
    assertEquals(errors.length, 1);
  });
});
