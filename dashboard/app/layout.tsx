import type { Metadata, Viewport } from "next";
import { Barlow, Barlow_Condensed, Fira_Code, Oswald } from "next/font/google";

import "./globals.css";

// NERV-UI's fonts, self-hosted by next/font (no request to Google from the browser).
const oswald = Oswald({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-oswald" });
const barlowCondensed = Barlow_Condensed({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-barlow-condensed" });
const barlow = Barlow({ subsets: ["latin"], weight: ["400", "500"], variable: "--font-barlow" });
const firaCode = Fira_Code({ subsets: ["latin"], weight: ["400"], variable: "--font-fira-code" });

export const metadata: Metadata = {
  title: { default: "bot", template: "%s · bot" },
  description: "The group chat bot's dashboard.",
  robots: { index: false, follow: false },
};

export const viewport: Viewport = { themeColor: "#000000", colorScheme: "dark" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${oswald.variable} ${barlowCondensed.variable} ${barlow.variable} ${firaCode.variable}`}>
      <body>{children}</body>
    </html>
  );
}
