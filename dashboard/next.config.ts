import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    // This app lives in dashboard/ inside the bot repo, which has its own lockfile.
    root: import.meta.dirname,
    // Tailwind 4 (app/globals.css) through Turbopack, no PostCSS config needed.
    rules: {
      "*.css": { loaders: ["@tailwindcss/turbopack"] },
    },
  },
};

export default nextConfig;
