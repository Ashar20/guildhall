import type { Metadata } from "next";
import type { ReactNode } from "react";
import { headers } from "next/headers";
import { Hanken_Grotesk, IM_Fell_English, JetBrains_Mono } from "next/font/google";
import { Providers } from "../components/Providers";
import { SiteHeader } from "../components/site/SiteHeader";
import { SiteFooter } from "../components/site/SiteFooter";
import "./globals.css";

const display = IM_Fell_English({ weight: "400", style: ["normal", "italic"], subsets: ["latin"], display: "swap", variable: "--font-display-face" });
const body = Hanken_Grotesk({ subsets: ["latin"], display: "swap", variable: "--font-body-face" });
const mono = JetBrains_Mono({ subsets: ["latin"], display: "swap", variable: "--font-mono-face" });

const title = "Guildhall: experts steer an AI auditor";
const description =
  "Certified security experts steer an AI audit agent. A steer counts only when the agent's exploit test passes; credit and pay are settled on chain. Testnet only.";

export const metadata: Metadata = {
  title: { default: title, template: "%s | Guildhall" },
  description,
  openGraph: { title, description, type: "website", siteName: "Guildhall" },
  twitter: { card: "summary", title, description },
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Reading the request's headers makes every page render per request, which is what lets Next stamp the CSP nonce (middleware.ts) on its scripts.
  await headers();
  return (
    <html lang="en" className={`${display.variable} ${body.variable} ${mono.variable}`}>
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
