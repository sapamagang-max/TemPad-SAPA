import type { NextConfig } from "next";

const isProdExport =
  process.env.NODE_ENV === "production" &&
  process.env.NEXT_STATIC_EXPORT !== "0";

const rustTempadBackendUrl = (
  process.env.RUST_TEMPAD_URL || "http://127.0.0.1:8081"
).replace(/\/+$/, "");

const nextConfig: NextConfig = {
  ...(isProdExport
    ? {
        output: "export",
        trailingSlash: true,
        images: {
          unoptimized: true,
        },
      }
    : {
        async rewrites() {
          return [
            {
              source: "/api/:path*",
              destination: `${rustTempadBackendUrl}/api/:path*`,
            },
          ];
        },
      }),
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
