import type { Metadata } from "next";

import "@/app/globals.css";
import { AppProviders } from "@/app/providers";
import { accentBootScript } from "@host/providers/accent-boot-script";

export const metadata: Metadata = {
  title: "Camera Path",
  description: "AI-assisted 3D camera trajectory editor",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html className="dark" lang="en" suppressHydrationWarning>
      <head>
        {/* Run in the parser, not after Next's client bootstrap or hydration. */}
        <script dangerouslySetInnerHTML={{ __html: accentBootScript }} />
      </head>
      <body>
        <AppProviders>{children}</AppProviders>
      </body>
    </html>
  );
}
