import type { NextConfig } from "next";

const required = [
  "DATABASE_URL", "BETTER_AUTH_SECRET", "BETTER_AUTH_URL", "NEXT_PUBLIC_APP_URL",
  "GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET",
  "GITHUB_APP_PRIVATE_KEY_PATH", "GITHUB_WEBHOOK_SECRET", "PINECONE_API_KEY",
  "PINECONE_INDEX", "OPENAI_API_KEY", "OPENAI_EMBEDDING_MODEL",
];
if (process.env.NODE_ENV === "production" && process.env.INNGEST_DEV !== "1") {
  required.push("INNGEST_SIGNING_KEY", "INNGEST_EVENT_KEY");
}
const missing = required.filter(key => !process.env[key]?.trim());
if (missing.length) throw new Error("Missing environment variables: " + missing.join(", "));

const nextConfig: NextConfig = {
  /* config options here */
  experimental: {
    agentFeedback: true,
  },
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  allowedDevOrigins: [new URL(process.env.NEXT_PUBLIC_APP_URL!).hostname]
};

export default nextConfig;
