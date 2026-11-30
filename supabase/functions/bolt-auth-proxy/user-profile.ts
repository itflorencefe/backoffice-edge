/**
 * Subpath handler for POST /functions/v1/bolt-auth-proxy/user-profile.
 * Owns the profile command family so it can later move to a dedicated edge function.
 */
import { type BoltAuthClient, profileOp } from "@digitalvirgo/su-bolt-core";
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.49.1";
import { resolveProduct, type ResolveProductParams } from "../_shared/resolve-product.ts";

const TAG = "[bolt-auth-proxy/user-profile]";
const MAX_TEXT_LENGTH = 200;

const CONSENT_KEYS = ["ageOrParentalConsent", "termsAndConditionsAccepted"] as const;

/** Registry: where each completeProfile field is stored. */
const FIELD_REGISTRY = {
  firstName: { home: "both", suKey: "firstName", pgColumn: "first_name" },
  surname: { home: "both", suKey: "surname", pgColumn: "last_name" },
  contact_email: { home: "both", suKey: "contact_email", pgColumn: "email" },
  contact_phone: { home: "su", suKey: "contact_phone", pgColumn: null },
  ageOrParentalConsent: { home: "su", suKey: "ageOrParentalConsent", pgColumn: null },
  termsAndConditionsAccepted: { home: "su", suKey: "termsAndConditionsAccepted", pgColumn: null },
  termsAndConditionsAcceptedAt: { home: "su", suKey: "termsAndConditionsAcceptedAt", pgColumn: null },
} as const;

type FieldKey = keyof typeof FIELD_REGISTRY;

export interface UserProfileRequestBody {
  command?: string;
  userToken?: string;
  service_slug?: string;
  domain?: string;
  bundle_id?: string;
  country_code?: string;
  environment?: "staging" | "production";
  payload?: Record<string, unknown>;
}

function json(body: unknown, status: number, cors: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as { code?: unknown }).code ?? "").toUpperCase();
  const message = String((err as { message?: unknown }).message ?? "").toUpperCase();
  return code === "NOT_FOUND" || message.includes("NOT_FOUND") || message.includes("USER_PROPERTIES");
}

function readOptionalText(
  payload: Record<string, unknown> | undefined,
  key: string,
): { ok: true; value?: string } | { ok: false; message: string } {
  if (!payload || payload[key] === undefined) return { ok: true };
  const value = payload[key];
  if (typeof value !== "string" || !value.trim() || value.length > MAX_TEXT_LENGTH) {
    return { ok: false, message: `Invalid ${key}` };
  }
  return { ok: true, value: value.trim() };
}

function buildSupabaseAdmin(): { admin: SupabaseClient; error: null } | { admin: null; error: string } {
  const url = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceRoleKey) {
    return { admin: null, error: "Server misconfigured: missing Supabase credentials" };
  }
  const admin = createClient(url, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  return { admin, error: null };
}

async function ensureProfileExists(
  client: BoltAuthClient,
  userToken: string,
  properties: Record<string, unknown>,
  ts: string,
): Promise<void> {
  try {
    await client.getProfile(userToken);
  } catch (err) {
    if (!isNotFoundError(err)) throw err;
    console.log(`${TAG} ${ts} | profile missing, creating via putProfile`);
    await client.putProfile(userToken, properties);
  }
}

async function handleCompleteProfile(
  client: BoltAuthClient,
  body: UserProfileRequestBody,
  ts: string,
  cors: Record<string, string>,
): Promise<Response> {
  const userToken = body.userToken?.trim();
  if (!userToken) {
    return json({ ok: false, error: { message: "Missing userToken" } }, 400, cors);
  }

  const payload = body.payload ?? {};
  for (const key of CONSENT_KEYS) {
    if (payload[key] !== true) {
      return json({ ok: false, error: { message: `${key} must be true` } }, 400, cors);
    }
  }

  const firstName = readOptionalText(payload, "firstName");
  if (!firstName.ok) return json({ ok: false, error: { message: firstName.message } }, 400, cors);
  const surname = readOptionalText(payload, "surname");
  if (!surname.ok) return json({ ok: false, error: { message: surname.message } }, 400, cors);
  const contactEmail = readOptionalText(payload, "contact_email");
  if (!contactEmail.ok) return json({ ok: false, error: { message: contactEmail.message } }, 400, cors);
  const contactPhone = readOptionalText(payload, "contact_phone");
  if (!contactPhone.ok) return json({ ok: false, error: { message: contactPhone.message } }, 400, cors);

  const patch: Record<string, ReturnType<typeof profileOp.set> | ReturnType<typeof profileOp.setToNow>> = {
    ageOrParentalConsent: profileOp.set(true),
    termsAndConditionsAccepted: profileOp.set(true),
    termsAndConditionsAcceptedAt: profileOp.setToNow(),
  };
  const createProps: Record<string, unknown> = {
    ageOrParentalConsent: true,
    termsAndConditionsAccepted: true,
  };
  const pgPatch: Record<string, string> = {};
  const saved: string[] = [
    "ageOrParentalConsent",
    "termsAndConditionsAccepted",
    "termsAndConditionsAcceptedAt",
  ];

  const optionalText: Array<{ key: FieldKey; value?: string }> = [
    { key: "firstName", value: firstName.value },
    { key: "surname", value: surname.value },
    { key: "contact_email", value: contactEmail.value },
    { key: "contact_phone", value: contactPhone.value },
  ];

  for (const { key, value } of optionalText) {
    if (value === undefined) continue;
    const field = FIELD_REGISTRY[key];
    patch[field.suKey] = profileOp.set(value);
    createProps[field.suKey] = value;
    saved.push(field.suKey);
    if (field.home === "both" && field.pgColumn) {
      pgPatch[field.pgColumn] = value;
    }
  }

  const { admin, error: adminError } = buildSupabaseAdmin();
  if (!admin) {
    return json({ ok: false, error: { message: adminError, code: "SERVER_MISCONFIGURED" } }, 500, cors);
  }

  const resolutionParams: ResolveProductParams = {
    domain: body.domain,
    bundle_id: body.bundle_id,
    country_code: body.country_code,
    service_slug: body.service_slug,
    environment: body.environment,
  };

  let resolved;
  try {
    resolved = await resolveProduct(admin, resolutionParams);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Product resolution failed";
    const code = message.includes("not found") ? "PRODUCT_NOT_FOUND" : "PRODUCT_RESOLUTION_FAILED";
    return json({ ok: false, error: { message, code } }, 404, cors);
  }

  const absoluteReference = await client.fetchCurrentUser(userToken);
  if (!absoluteReference) {
    return json({
      ok: false,
      error: { message: "Could not resolve absoluteReference from userToken", code: "AUTH_INVALID_TOKEN" },
    }, 401, cors);
  }

  try {
    await ensureProfileExists(client, userToken, createProps, ts);
    await client.patchProfile(userToken, patch);
  } catch (err) {
    if (isNotFoundError(err)) {
      console.log(`${TAG} ${ts} | patch after create retry via putProfile`);
      await client.putProfile(userToken, createProps);
      await client.patchProfile(userToken, patch);
    } else {
      throw err;
    }
  }

  if (Object.keys(pgPatch).length > 0) {
    const { error: pgError } = await admin
      .schema("application")
      .from("profiles")
      .update({ ...pgPatch, updated_at: new Date().toISOString() })
      .eq("id", absoluteReference)
      .eq("service_id", resolved.service.id)
      .eq("product_id", resolved.product.id);
    if (pgError) {
      console.error(`${TAG} ${ts} | profiles update failed:`, pgError.message);
      return json({ ok: false, error: { message: pgError.message, code: "PROFILE_UPDATE_FAILED" } }, 500, cors);
    }
  }

  console.log(`${TAG} ${ts} | completeProfile saved keys:`, saved.join(","));
  return json({ ok: true, data: { saved } }, 200, cors);
}

/**
 * Handles the /user-profile subpath. Caller has already matched the path and CORS OPTIONS.
 * Expects an initialized Smart User client for the resolved service slug.
 */
export async function handleUserProfileRoute(
  req: Request,
  client: BoltAuthClient | null,
  body: UserProfileRequestBody,
  ts: string,
  cors: Record<string, string>,
): Promise<Response> {
  if (req.method === "GET") {
    return json({
      ok: true,
      commands: ["completeProfile"],
      usage: {
        method: "POST",
        path: "/functions/v1/bolt-auth-proxy/user-profile",
        body: {
          command: "completeProfile",
          userToken: "<session token>",
          domain: "<optional>",
          bundle_id: "<optional>",
          country_code: "<optional>",
          service_slug: "<optional>",
          environment: "<optional: staging | production>",
          payload: {
            ageOrParentalConsent: true,
            termsAndConditionsAccepted: true,
            firstName: "<optional>",
            surname: "<optional>",
            contact_email: "<optional>",
            contact_phone: "<optional>",
          },
        },
      },
    }, 200, cors);
  }

  if (req.method !== "POST") {
    return json({ ok: false, error: { message: "Method not allowed" } }, 405, cors);
  }

  if (!client) {
    return json({ ok: false, error: { message: "Smart User client not initialized" } }, 500, cors);
  }

  if (!body.command) {
    return json({ ok: false, error: { message: "Missing command" } }, 400, cors);
  }

  switch (body.command) {
    case "completeProfile":
      return await handleCompleteProfile(client, body, ts, cors);
    default:
      return json({ ok: false, error: { message: `Unknown command: ${body.command}` } }, 400, cors);
  }
}

/** True when the request URL path ends with /user-profile (with or without trailing slash). */
export function isUserProfilePath(pathname: string): boolean {
  const normalized = pathname.replace(/\/+$/, "");
  return normalized.endsWith("/user-profile");
}
