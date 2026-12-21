import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "SharedCraft — Shared Minecraft World Coordinator",
  description: "Real-time host lock, Google Drive world sync, live whitelist, and version rollback dashboard for SharedCraft.",
  icons: {
    icon: "/icon.jpg",
  },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
