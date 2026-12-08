import { ConnectorError } from "./errors.js";
import type { Credential } from "./types.js";

export interface AuthPlacement {
  in: "header" | "query";
  name: string;
  prefix?: string;
}

function pick(data: Record<string, string>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = data[k];
    if (typeof v === "string" && v !== "") return v;
  }
  return undefined;
}

/**
 * Apply a credential to an outgoing request.
 * Field conventions: bearer -> token, oauth2 -> accessToken, api_key -> apiKey, basic -> username/password,
 * custom -> headerName/headerValue (or apiKey with placement).
 */
export function applyCredential(
  cred: Credential | undefined,
  placement: AuthPlacement | undefined,
  headers: Record<string, string>,
  query: Record<string, string>,
): void {
  if (!cred || cred.type === "none") return;
  const d = cred.data;
  const put = (value: string, defaultPlacement: AuthPlacement) => {
    const p = placement ?? defaultPlacement;
    const v = `${p.prefix ?? ""}${value}`;
    if (p.in === "query") query[p.name] = v;
    else headers[p.name.toLowerCase()] = v;
  };
  switch (cred.type) {
    case "basic": {
      const u = pick(d, "username", "user", "email");
      const pw = pick(d, "password", "apiToken", "token") ?? "";
      if (!u) throw new ConnectorError("credential_missing", 'Credential field "username" is required');
      headers.authorization = `Basic ${Buffer.from(`${u}:${pw}`).toString("base64")}`;
      return;
    }
    case "bearer":
    case "oauth2": {
      const t = pick(d, "accessToken", "token");
      if (!t) throw new ConnectorError("credential_missing", 'Credential field "token" is required');
      put(t, { in: "header", name: "Authorization", prefix: "Bearer " });
      return;
    }
    case "api_key": {
      const k = pick(d, "apiKey", "key", "token");
      if (!k) throw new ConnectorError("credential_missing", 'Credential field "apiKey" is required');
      put(k, { in: "header", name: "X-API-Key", prefix: "" });
      return;
    }
    case "custom": {
      const name = pick(d, "headerName");
      const value = pick(d, "headerValue");
      if (name && value) {
        headers[name.toLowerCase()] = value;
        return;
      }
      const k = pick(d, "apiKey", "token");
      if (k && placement) {
        put(k, placement);
        return;
      }
      throw new ConnectorError("credential_missing", 'Custom credential needs "headerName" and "headerValue"');
    }
  }
}
