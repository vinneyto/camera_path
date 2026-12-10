import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: process.env.CAMERA_PATH_STANDALONE === "1" ? "standalone" : undefined,
  devIndicators: false,
  // Preserve Next 16.4's HTML-limited crawlers and also send Telegram metadata in the head.
  htmlLimitedBots:
    /[\w-]+-Google|Google-[\w-]+|Chrome-Lighthouse|Slurp|DuckDuckBot|baiduspider|yandex|sogou|bitlybot|tumblr|vkShare|quora link preview|redditbot|ia_archiver|Bingbot|BingPreview|applebot|facebookexternalhit|facebookcatalog|Twitterbot|LinkedInBot|Slackbot|Discordbot|WhatsApp|SkypeUriPreview|Yeti|googleweblight|TelegramBot/i,
  reactCompiler: true,
  reactStrictMode: true,
};

export default nextConfig;
