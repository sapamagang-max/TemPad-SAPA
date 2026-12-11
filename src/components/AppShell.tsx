"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import {
  FileSpreadsheet,
  ArrowLeftRight,
  Phone,
  Clock,
  ShieldCheck,
  Loader2,
  Store,
} from "lucide-react";
import { clearDeviceCacheByPrefix } from "@/lib/device-cache";
import type { BranchPicInfo, TempadSession } from "@/types/database";

interface AppShellProps {
  session: TempadSession;
  branchInfo: BranchPicInfo | null;
  children: ReactNode;
}

export function AppShell({ session, branchInfo, children }: AppShellProps) {
  const router = useRouter();
  const [switching, setSwitching] = useState(false);

  async function handleSwitchRole() {
    setSwitching(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } finally {
      clearDeviceCacheByPrefix("");
      router.replace("/?ganti=1");
    }
  }

  const picDisplayName =
    branchInfo?.pic_contact?.nama_panggilan ||
    branchInfo?.pic_contact?.nama ||
    branchInfo?.pic_name ||
    null;

  const isToko = session.role === "TOKO";

  if (isToko) {
    return (
      <div className="flex min-h-screen flex-col bg-[#F1F5F9] text-slate-900">
        {/* Compact Sticky Mobile App Bar Khusus Anak Toko */}
        <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur-sm">
          <div className="mx-auto flex w-full max-w-lg items-center justify-between gap-2.5 px-3.5 py-2.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#00529B] text-white">
                <Store className="h-4.5 w-4.5" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="rounded-md bg-[#00529B]/10 px-1.5 py-0.5 font-mono text-xs font-extrabold text-[#00529B]">
                    {session.kode_toko}
                  </span>
                  <span className="truncate text-xs font-medium text-slate-400">
                    {session.cabang}
                  </span>
                </div>
                <p className="truncate text-sm font-bold text-slate-900">
                  {session.nama_toko}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={handleSwitchRole}
              disabled={switching}
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-3 text-xs font-bold text-slate-700 transition hover:bg-slate-100 active:scale-95 disabled:opacity-60"
            >
              {switching ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ArrowLeftRight className="h-3.5 w-3.5" />
              )}
              <span>Ganti</span>
            </button>
          </div>

          {picDisplayName && (
            <div className="border-t border-slate-100 bg-slate-50/90 px-3.5 py-1.5">
              <div className="mx-auto flex w-full max-w-lg flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-[11px] text-slate-600">
                <span className="inline-flex items-center gap-1 font-semibold text-slate-700">
                  <ShieldCheck className="h-3.5 w-3.5 text-[#107C41]" />
                  PIC HO: {picDisplayName}
                </span>
                <div className="flex items-center gap-2.5 text-slate-500">
                  {branchInfo?.pic_contact?.no_kantor && (
                    <span className="inline-flex items-center gap-1 font-mono">
                      <Phone className="h-3 w-3" />
                      {branchInfo.pic_contact.no_kantor}
                    </span>
                  )}
                  {branchInfo?.pic_contact?.jam_shift && (
                    <span className="inline-flex items-center gap-1">
                      <Clock className="h-3 w-3" />
                      {branchInfo.pic_contact.jam_shift}
                    </span>
                  )}
                </div>
              </div>
            </div>
          )}
        </header>

        <main className="mx-auto w-full max-w-lg flex-1 px-3.5 pt-3 pb-24">
          {children}
        </main>
      </div>
    );
  }

  const containerWidth = "max-w-[1480px]";
  const workbookTitle = `${session.role}_${session.supervisor_name.replace(/\s+/g, "_")}.xlsx`;

  return (
    <div className="flex min-h-screen flex-col bg-[#F3F4F6] text-slate-900">
      {/* Top Application Bar (AC/AM Spreadsheet) */}
      <header className="border-b border-[#0B5A30] bg-[#107C41] text-white">
        <div
          className={`mx-auto flex w-full ${containerWidth} items-center justify-between gap-3 px-4 py-2.5 sm:px-5`}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/15 ring-1 ring-white/25 sm:h-9 sm:w-9">
              <FileSpreadsheet className="h-4 w-4 text-white sm:h-5 sm:w-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-sm font-bold tracking-tight sm:text-base">
                  TemPad-SAPA
                </span>
                <span className="hidden rounded bg-white/20 px-2 py-0.5 font-mono text-xs font-medium text-emerald-50 sm:inline-block">
                  {workbookTitle}
                </span>
              </div>
              <p className="truncate text-xs text-emerald-100">
                {`${session.role}: ${session.supervisor_name} • Cabang ${session.cabang}`}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {picDisplayName && (
              <div className="hidden items-center gap-2 rounded-lg bg-white/15 px-3 py-1.5 text-xs text-white ring-1 ring-white/20 md:flex">
                <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-200" />
                <span className="font-semibold">PIC HO: {picDisplayName}</span>
                {branchInfo?.pic_contact?.no_kantor && (
                  <span className="inline-flex items-center gap-1 text-emerald-100">
                    <Phone className="h-3 w-3" />
                    {branchInfo.pic_contact.no_kantor}
                  </span>
                )}
                {branchInfo?.pic_contact?.jam_shift && (
                  <span className="inline-flex items-center gap-1 text-emerald-100">
                    <Clock className="h-3 w-3" />
                    {branchInfo.pic_contact.jam_shift}
                  </span>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={handleSwitchRole}
              disabled={switching}
              className="inline-flex items-center gap-1.5 rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-[#107C41] shadow-sm transition hover:bg-emerald-50 disabled:opacity-60 sm:text-sm"
            >
              {switching ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ArrowLeftRight className="h-4 w-4" />
              )}
              <span className="sm:hidden">Ganti</span>
              <span className="hidden sm:inline">Ganti Toko / Akun</span>
            </button>
          </div>
        </div>
      </header>

      {/* Formula Bar (fx) Info Strip — Khusus Spreadsheet AC/AM */}
      <div className="border-b border-slate-300 bg-white">
        <div
          className={`mx-auto flex w-full ${containerWidth} items-center gap-2.5 px-3 py-1.5 text-xs text-slate-600 sm:px-5`}
        >
          <span className="rounded border border-slate-300 bg-slate-100 px-2 py-0.5 font-mono font-bold italic text-slate-700">
            fx
          </span>
          <span className="truncate">
            Sheet Supervisi {session.role} • Klik kolom Status Pesanan &amp; Kategori seperti di Excel / Google Sheets
          </span>
          {picDisplayName && (
            <span className="ml-auto shrink-0 font-medium text-[#107C41] md:hidden">
              PIC HO: {picDisplayName}
            </span>
          )}
        </div>
      </div>

      {/* Main Content Area */}
      <main
        className={`mx-auto w-full ${containerWidth} flex-1 px-2.5 py-3 sm:px-5 sm:py-4`}
      >
        {children}
      </main>

      {/* Bottom Status Bar */}
      <footer className="border-t border-slate-300 bg-[#E2E8F0] px-4 py-1.5 text-[11px] font-medium text-slate-600">
        <div
          className={`mx-auto flex w-full ${containerWidth} items-center justify-between`}
        >
          <span>Siap • Terhubung ke Database SistemSAPA</span>
          <span className="hidden sm:inline">
            Mode: Spreadsheet Laptop AC/AM
          </span>
        </div>
      </footer>
    </div>
  );
}
