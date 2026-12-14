import type { Metadata, Viewport } from "next";
import { DeployMaintenanceGuard } from "@/components/DeployMaintenanceGuard";
import "./globals.css";

export const metadata: Metadata = {
  title: "TemPad-SAPA | Portal Laporan Toko & AC/AM",
  description:
    "Portal laporan pendingan SAPA yang simpel, nyaman di HP untuk Anak Toko, dan bergaya spreadsheet untuk AC/AM. Terhubung langsung ke SistemSAPA HO.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="id" className="h-full antialiased">
      <body className="min-h-full flex flex-col bg-[#F8FAFC] text-slate-900">
        {children}
        <DeployMaintenanceGuard />
      </body>
    </html>
  );
}
