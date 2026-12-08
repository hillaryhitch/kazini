import type { NextConfig } from "next";

const API_URL = (process.env.API_URL ?? "http://localhost:4000").replace(/\/$/, "");

// The Content-Security-Policy is set per request in src/middleware.ts (from DEVICE_PUBLIC_URL at runtime), not here.

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  devIndicators: false,
  transpilePackages: ["@kazini/shared"],
  async rewrites() {
    // /gateway/* is the IDE gateway (Anthropic/OpenAI compatible, authenticated by a per-hire key, not by cookies).
    return [
      { source: "/api/:path*", destination: `${API_URL}/:path*` },
      { source: "/gateway/:path*", destination: `${API_URL}/gateway/:path*` },
    ];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()" },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
        ],
      },
    ];
  },
};

export default config;
