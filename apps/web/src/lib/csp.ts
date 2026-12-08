/**
 * Content-Security-Policy, built per request (src/middleware.ts) so DEVICE_PUBLIC_URL and CSP_CONNECT_EXTRA are read when the server runs,
 * not baked in at build time: the same build works for any API host and changing the variable needs a restart, never a rebuild.
 */
export function deviceOrigins(raw: string | undefined): string[] {
  const out: string[] = [];
  for (const part of (raw ?? "").split(/[\s,]+/).filter(Boolean)) {
    try {
      const u = new URL(part);
      if (u.protocol !== "https:" && u.protocol !== "http:") continue;
      out.push(u.origin, `${u.protocol === "https:" ? "wss" : "ws"}://${u.host}`);
    } catch { /* ignore a malformed entry rather than break every page */ }
  }
  return [...new Set(out)];
}

export function buildCsp(env: Record<string, string | undefined>, isDev: boolean): string {
  // The Tier 0 pairing page (a browser tab acting as a device) connects straight to the API host: wss for the command channel and https for uploads.
  const extra = deviceOrigins([env.DEVICE_PUBLIC_URL, env.CSP_CONNECT_EXTRA].filter(Boolean).join(" "));
  return [
    "default-src 'self'",
    // Next.js App Router injects small inline bootstrap scripts, so 'unsafe-inline' is needed for script-src; 'unsafe-eval' only in dev (HMR).
    `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://cdn.simpleicons.org",
    "font-src 'self' data:",
    // The service worker for web push alerts is same-origin (/sw.js).
    "worker-src 'self'",
    `connect-src 'self'${extra.length ? ` ${extra.join(" ")}` : ""}${isDev ? " ws: wss:" : ""}`,
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join("; ");
}
