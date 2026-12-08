import { ConnectorError } from "../../framework/errors.js";
import { credOptional } from "../../framework/define.js";
import type { ActionContext } from "../../framework/types.js";
import { signRs256Jwt } from "./util.js";

// The token endpoint is FIXED: a service-account file's own token_uri is ignored so a tampered credential cannot redirect the signed assertion.
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

export interface ServiceAccount { client_email: string; private_key: string; project_id?: string }

export function serviceAccount(ctx: ActionContext): ServiceAccount | undefined {
  const raw = credOptional(ctx, "serviceAccountJson");
  if (!raw) return undefined;
  try {
    const j = JSON.parse(raw) as ServiceAccount;
    if (!j.client_email || !j.private_key) throw new Error("missing");
    return j;
  } catch {
    throw new ConnectorError("credential_mismatch", "serviceAccountJson is not a valid service-account key file");
  }
}

/** Access token for the given OAuth scope: a supplied `accessToken`, or a service-account JWT exchange. */
export async function googleAccessToken(ctx: ActionContext, scope: string): Promise<string> {
  const direct = credOptional(ctx, "accessToken", "token");
  if (direct) return direct;
  const sa = serviceAccount(ctx);
  if (!sa) throw new ConnectorError("credential_missing", 'Credential needs "serviceAccountJson" or "accessToken"');
  const now = Math.floor(Date.now() / 1000);
  const jwt = signRs256Jwt(sa.private_key, {}, { iss: sa.client_email, scope, aud: GOOGLE_TOKEN_URL, iat: now, exp: now + 3300 });
  const r = await ctx.http.request<{ access_token?: string }>({
    method: "POST", url: GOOGLE_TOKEN_URL, serviceName: "Google OAuth", idempotent: true,
    form: { grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt },
  });
  if (!r.data.access_token) throw new ConnectorError("upstream_error", "Google did not return an access token");
  return r.data.access_token;
}
