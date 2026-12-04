import type { ReactNode } from "react";
import { Providers } from "../components/Providers";
import "./globals.css";

export const metadata = { title: "Guildhall", description: "Rooms where certified experts steer an audit agent (Sepolia testnet)" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
