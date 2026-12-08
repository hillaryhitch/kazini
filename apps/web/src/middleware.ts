import { NextResponse, type NextRequest } from "next/server";
import { buildCsp } from "./lib/csp";

// Runs on every page request at runtime, so the CSP follows the server's environment (DEVICE_PUBLIC_URL) without a rebuild.
export function middleware(_req: NextRequest) {
  const res = NextResponse.next();
  res.headers.set("Content-Security-Policy", buildCsp(process.env, process.env.NODE_ENV !== "production"));
  return res;
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
