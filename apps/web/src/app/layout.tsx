import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "SharedCraft",
  description: "Shared Minecraft Java world coordinator and dashboard",
  icons: {
    icon: "/icon.jpg",
  },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, fontFamily: "system-ui, sans-serif", background: "#0b1116", color: "#e6edf3" }}>
        {children}
      </body>
    </html>
  );
}
