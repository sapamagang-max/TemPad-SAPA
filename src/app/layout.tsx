import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "TemPad-SAPA | Portal Laporan Toko & AC/AM",
  description:
    "Portal laporan pendingan SAPA yang simpel, cepat di HP, dan terhubung langsung ke SistemSAPA HO.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="id" className="h-full antialiased">
      <body className="min-h-full flex flex-col bg-[#F1F5F9] text-slate-900">
        {children}
      </body>
    </html>
  );
}
