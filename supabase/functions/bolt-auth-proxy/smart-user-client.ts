import {
  type BoltAuthClient,
  type BoltAuthEnv,
  createBoltAuthClient,
  createMemoryStorage,
} from "@digitalvirgo/su-bolt-core";

/** Builds a Smart User Bolt client from `{SERVICE}_SMART_USER_APP_ID` / `_SECRET` and `SMART_USER_APP_ENV`. */
export function buildSmartUserClient(
  serviceSlug: string,
): { client: BoltAuthClient; error: null } | { client: null; error: string } {
  const slugUpper = serviceSlug.toUpperCase().replace(/-/g, "_");
  const identifierKey = `${slugUpper}_SMART_USER_APP_ID`;
  const secretKey = `${slugUpper}_SMART_USER_APP_SECRET`;

  const identifier = Deno.env.get(identifierKey) ?? "";
  const secret = Deno.env.get(secretKey) ?? "";
  const env = (Deno.env.get("SMART_USER_APP_ENV") ?? "STAG") as BoltAuthEnv;

  if (!identifier || !secret) {
    return { client: null, error: `Server misconfigured: missing ${identifierKey} or ${secretKey}` };
  }

  const client = createBoltAuthClient({
    env,
    appCredentials: { identifier, secret },
    storage: createMemoryStorage(),
    debug: true,
    logRequests: true,
  });

  return { client, error: null };
}
