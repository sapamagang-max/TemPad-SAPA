import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "TemPad-SAPA | Portal Pelaporan Pendingan Toko & AC/AM",
  description:
    "Portal laporan pendingan SAPA yang mudah, cepat, dan terhubung langsung ke SistemSAPA HO.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="id" className="h-full antialiased">
      <body className="min-h-full flex flex-col bg-[#FFFDF5] text-zinc-900">
        {children}
      </body>
    </html>
  );
}
