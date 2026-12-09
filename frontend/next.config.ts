import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: process.env.CAMERA_PATH_STANDALONE === "1" ? "standalone" : undefined,
  devIndicators: false,
  reactCompiler: true,
  reactStrictMode: true,
};

export default nextConfig;
