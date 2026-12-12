import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  outputFileTracingIncludes: {
    "/api/identify": ["./skills/**/SKILL.md"],
    "/api/chat": ["./skills/**/SKILL.md"],
  },
};

export default nextConfig;
