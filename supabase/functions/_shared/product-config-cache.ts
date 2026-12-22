import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

export type SnapshotLookupMode =
  | "domain"
  | "slug-country"
  | "bundle-country"
  | "bundle-default";

export function snapshotCacheEnabled(): boolean {
  const raw = (Deno.env.get("GPC_SNAPSHOT_CACHE") ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function normalizeHostname(h: string): string {
  return h.replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

/** `value` is JSON text: jsonb would reorder the object keys. */
type CacheValueRow = { key: string; value: string };
type CacheCandidateRow = {
  language_code: string;
  is_default_lang: boolean;
  expected_key_count: number;
  valid_until: string | null;
  product_config_cache_values: CacheValueRow[] | null;
};

export async function readSnapshotPayload(
  admin: SupabaseClient,
  args: {
    environment: string;
    lookup_mode: SnapshotLookupMode;
    domain?: string | null;
    slug?: string | null;
    country_code?: string | null;
    language_code?: string | null;
  },
): Promise<Record<string, unknown> | null> {
  let lookup = admin
    .schema("backoffice")
    .from("product_config_cache")
    .select(
      "language_code,is_default_lang,expected_key_count,valid_until,product_config_cache_values(key,value)",
    )
    .eq("environment", args.environment)
    .eq("status", "active")
    .eq("lookup_mode", args.lookup_mode);

  if (args.lookup_mode === "domain") {
    lookup = lookup.eq("domain", args.domain!);
  } else if (args.lookup_mode === "bundle-default") {
    lookup = lookup.eq("slug", args.slug!);
  } else {
    lookup = lookup.eq("slug", args.slug!).eq("country_code", args.country_code!);
  }

  const { data: candidates, error } = await lookup;
  if (error) {
    console.error("[error] [get-product-config] snapshot lookup failed", error.message);
    return null;
  }

  const rows = (candidates || []) as CacheCandidateRow[];
  const requested = args.language_code?.toLowerCase() ?? null;
  const complete = rows.flatMap((row) => {
    const values = row.product_config_cache_values;
    if (row.valid_until && Date.parse(row.valid_until) <= Date.now()) return [];
    if (
      !Array.isArray(values) ||
      values.length !== row.expected_key_count ||
      new Set(values.map((v) => v.key)).size !== values.length
    ) {
      return [];
    }
    const payload = Object.fromEntries(values.map((v) => [v.key, JSON.parse(v.value)])) as Record<string, unknown>;
    const language = payload.language as { code?: string } | undefined;
    if (
      payload.ok !== true ||
      !payload.product ||
      language?.code !== row.language_code ||
      !Array.isArray(payload.available_languages)
    ) {
      return [];
    }
    return [{
      payload,
      language_code: row.language_code,
      is_default_lang: row.is_default_lang,
    }];
  });

  // The default language only answers for a language the product does not have: when the requested one
  // is stored but expired or incomplete, the live path must build it.
  const hit = rows.some((r) => r.language_code === requested)
    ? complete.find((c) => c.language_code === requested)
    : complete.find((c) => c.is_default_lang === true);
  return hit?.payload ?? null;
}

export function earliestValidUntil(boundaries: number[]): string | null {
  if (!boundaries.length) return null;
  return new Date(Math.min(...boundaries)).toISOString();
}

export function collectFutureBoundaries(
  rows: Array<{ valid_from?: string | null; valid_to?: string | null }> | null | undefined,
  into: number[],
  nowMs = Date.now(),
): void {
  for (const row of rows || []) {
    for (const raw of [row.valid_from, row.valid_to]) {
      if (!raw) continue;
      const ms = Date.parse(raw);
      if (!Number.isNaN(ms) && ms > nowMs) into.push(ms);
    }
  }
}

/** Resolve which snapshot lookup mode a public GET may use. Unsafe → null (live path). */
export function resolveGetLookupMode(args: {
  domain: string | null;
  slug: string | null;
  country_code: string | null;
  bundle_id: string | null;
}): { mode: SnapshotLookupMode; slug: string; country_code: string; domain: string | null } | null {
  // Same normalization as the live path (resolve-product.ts).
  const bundleId = args.bundle_id?.trim() || null;
  const countryCode = args.country_code?.toUpperCase() || null;
  if (args.domain) {
    return {
      mode: "domain",
      slug: "",
      country_code: "",
      domain: normalizeHostname(args.domain),
    };
  }
  if (bundleId && countryCode) {
    return {
      mode: "bundle-country",
      slug: bundleId,
      country_code: countryCode,
      domain: null,
    };
  }
  if (bundleId && !countryCode && !args.slug) {
    return {
      mode: "bundle-default",
      slug: bundleId,
      country_code: "",
      domain: null,
    };
  }
  if (args.slug && countryCode) {
    return {
      mode: "slug-country",
      slug: args.slug,
      country_code: countryCode,
      domain: null,
    };
  }
  return null;
}
