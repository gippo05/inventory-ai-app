import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Products | Commerce Operations",
  description: "Products and bundles catalog workspace",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
