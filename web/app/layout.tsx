import type { Metadata } from "next";
import type { ReactNode } from "react";
import { headers } from "next/headers";
import { Google_Sans_Code } from "next/font/google";
import localFont from "next/font/local";
import { Providers } from "../components/Providers";
import { SiteHeader } from "../components/site/SiteHeader";
import { SiteFooter } from "../components/site/SiteFooter";
import "./globals.css";

// Google Sans is not in next/font/google's list, so its two weights (regular and medium; nothing bolder is used) are self-hosted.
const sans = localFont({
  src: [
    { path: "./fonts/GoogleSans-400.woff2", weight: "400", style: "normal" },
    { path: "./fonts/GoogleSans-500.woff2", weight: "500", style: "normal" },
  ],
  display: "swap",
  variable: "--font-sans-face",
});
const mono = Google_Sans_Code({ weight: ["400", "500"], subsets: ["latin"], display: "swap", variable: "--font-mono-face", adjustFontFallback: false });

const title = "Guildhall: experts steer an AI auditor";
const description =
  "Certified security experts steer an AI audit agent. A steer counts only when the agent's exploit test passes; credit and pay are settled on chain. Testnet only.";

export const metadata: Metadata = {
  title: { default: title, template: "%s | Guildhall" },
  // public/favicon.png: a black G on a transparent background, used for the browser tab and the home-screen icon
  icons: { icon: [{ url: "/favicon.png", type: "image/png" }], shortcut: "/favicon.png", apple: "/favicon.png" },
  description,
  openGraph: { title, description, type: "website", siteName: "Guildhall" },
  twitter: { card: "summary", title, description },
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Reading the request's headers makes every page render per request, which is what lets Next stamp the CSP nonce (middleware.ts) on its scripts.
  await headers();
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`}>
      <body>
        <a className="skip-link" href="#content">Skip to content</a>
        <SiteHeader />
        <Providers>
          <div id="content" className="site-content">{children}</div>
        </Providers>
        <SiteFooter />
      </body>
    </html>
  );
}
