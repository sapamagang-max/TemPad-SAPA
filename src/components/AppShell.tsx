"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import {
  ArrowLeftRight,
  Check,
  Clock,
  FileSpreadsheet,
  Link2,
  Loader2,
  Phone,
  ShieldCheck,
  Store,
  X,
} from "lucide-react";
import { clearDeviceCacheByPrefix } from "@/lib/device-cache";
import {
  buildFullDirectUrl,
  buildSupervisorDirectPath,
  buildTokoDirectPath,
} from "@/lib/direct-link";
import type { BranchPicInfo, TempadSession } from "@/types/database";

interface AppShellProps {
  session: TempadSession;
  branchInfo: BranchPicInfo | null;
  children: ReactNode;
}

export function AppShell({ session, branchInfo, children }: AppShellProps) {
  const router = useRouter();
  const [switching, setSwitching] = useState(false);
  const [showPicInfo, setShowPicInfo] = useState(false);
  const [copiedDirectLink, setCopiedDirectLink] = useState(false);

  async function handleSwitchRole() {
    setSwitching(true);
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } finally {
      clearDeviceCacheByPrefix("");
      router.replace(session.role === "TOKO" ? "/toko/?ganti=1" : "/?ganti=1");
    }
  }

  const directPath =
    session.role === "TOKO"
      ? buildTokoDirectPath(session.kode_toko)
      : buildSupervisorDirectPath(session.role, session.supervisor_name);

  function handleCopyDirectLink() {
    const fullUrl = buildFullDirectUrl(directPath);
    navigator.clipboard?.writeText(fullUrl).catch(() => {});
    setCopiedDirectLink(true);
    setTimeout(() => setCopiedDirectLink(false), 1600);
  }

  const picDisplayName =
    branchInfo?.pic_contact?.nama_panggilan ||
    branchInfo?.pic_contact?.nama ||
    branchInfo?.pic_name ||
    null;

  if (session.role === "TOKO") {
    return (
      <div className="flex min-h-dvh flex-col bg-[#F4F6F9] text-slate-900">
        {/* Compact Matte Header — Full-Width Mobile & Wide Desktop */}
        <header className="sticky top-0 z-30 border-b border-slate-200 bg-white">
          <div className="mx-auto flex w-full max-w-6xl items-center justify-between gap-2 px-3 py-2 sm:px-4">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#00529B] text-white sm:h-9 sm:w-9">
                <Store className="h-4 w-4 sm:h-4.5 sm:w-4.5" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="rounded bg-[#00529B]/10 px-1.5 py-0.5 font-mono text-[11px] font-extrabold text-[#00529B]">
                    {session.kode_toko}
                  </span>
                  <span className="truncate text-[11px] font-medium text-slate-500">
                    {session.cabang}
                  </span>
                </div>
                <p className="truncate text-xs font-bold leading-tight text-slate-900 sm:text-sm">
                  {session.nama_toko}
                </p>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={handleCopyDirectLink}
                title={`Salin link khusus toko (${directPath})`}
                aria-label="Salin link khusus toko"
                className={`inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border px-2 text-xs font-bold transition active:scale-95 sm:h-9 sm:px-2.5 ${
                  copiedDirectLink
                    ? "border-emerald-300 bg-emerald-50 text-emerald-700"
                    : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                }`}
              >
                {copiedDirectLink ? (
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span className="hidden sm:inline">
                  {copiedDirectLink ? "Tersalin" : "Salin Link"}
                </span>
              </button>

              {picDisplayName && (
                <button
                  type="button"
                  onClick={() => setShowPicInfo((v) => !v)}
                  aria-expanded={showPicInfo}
                  aria-label="Info PIC HO"
                  className={`inline-flex h-8 items-center gap-1 rounded-lg border px-2 text-xs font-bold transition active:scale-95 sm:h-9 sm:px-2.5 ${
                    showPicInfo
                      ? "border-emerald-300 bg-emerald-50 text-emerald-800"
                      : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                  }`}
                >
                  <ShieldCheck className="h-3.5 w-3.5 text-[#107C41]" aria-hidden="true" />
                  <span className="max-w-[64px] truncate sm:max-w-[120px]">{picDisplayName}</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleSwitchRole}
                disabled={switching}
                aria-label="Ganti Toko atau Akun"
                className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-bold text-slate-700 transition hover:bg-slate-50 active:scale-95 disabled:opacity-60 sm:h-9"
              >
                {switching ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>Ganti</span>
              </button>
            </div>
          </div>

          {showPicInfo && picDisplayName && (
            <div className="border-t border-slate-200 bg-emerald-50 px-3 py-2 sm:px-4">
              <div className="mx-auto flex w-full max-w-6xl items-center justify-between gap-2 text-xs text-slate-700">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="font-bold text-emerald-900">
                    PIC HO: {picDisplayName}
                  </span>
                  {branchInfo?.pic_contact?.no_kantor && (
                    <a
                      href={`tel:${branchInfo.pic_contact.no_kantor}`}
                      className="inline-flex items-center gap-1 font-mono font-semibold text-[#00529B] underline-offset-2 hover:underline"
                    >
                      <Phone className="h-3 w-3" aria-hidden="true" />
                      {branchInfo.pic_contact.no_kantor}
                    </a>
                  )}
                  {branchInfo?.pic_contact?.jam_shift && (
                    <span className="inline-flex items-center gap-1 text-slate-600">
                      <Clock className="h-3 w-3" aria-hidden="true" />
                      {branchInfo.pic_contact.jam_shift}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setShowPicInfo(false)}
                  aria-label="Tutup info PIC"
                  className="rounded-lg p-1 text-slate-500 hover:bg-white hover:text-slate-800"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          )}
        </header>

        <main className="mx-auto w-full max-w-6xl flex-1 px-2.5 pt-2.5 pb-24 sm:px-4 sm:pt-3">
          {children}
        </main>
      </div>
    );
  }

  const workbookTitle = `${session.role}_${session.supervisor_name.replace(/\s+/g, "_")}.xlsx`;

  return (
    <div className="flex min-h-dvh flex-col bg-[#F1F5F9] text-slate-900">
      {/* Slim Spreadsheet Application Bar */}
      <header className="sticky top-0 z-30 border-b border-[#0B5A30] bg-[#107C41] text-white">
        <div className="flex w-full items-center justify-between gap-3 px-3 py-2 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white/15 ring-1 ring-white/25">
              <FileSpreadsheet className="h-4.5 w-4.5 text-white" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-sm font-bold tracking-tight">
                  TemPad Sheet
                </span>
                <span className="hidden rounded bg-black/15 px-2 py-0.5 font-mono text-[11px] font-medium text-emerald-50 sm:inline-block">
                  {workbookTitle}
                </span>
              </div>
              <p className="truncate text-[11px] text-emerald-100">
                {session.role} {session.supervisor_name} • Cabang {session.cabang}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {picDisplayName && (
              <div className="hidden items-center gap-2 rounded-lg bg-white/12 px-2.5 py-1 text-xs text-white ring-1 ring-white/20 md:flex">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-200" aria-hidden="true" />
                <span className="font-semibold">PIC: {picDisplayName}</span>
                {branchInfo?.pic_contact?.no_kantor && (
                  <span className="inline-flex items-center gap-1 font-mono text-[11px] text-emerald-100">
                    <Phone className="h-3 w-3" aria-hidden="true" />
                    {branchInfo.pic_contact.no_kantor}
                  </span>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={handleCopyDirectLink}
              title={`Salin link khusus (${directPath})`}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-white/15 px-2.5 text-xs font-bold text-white ring-1 ring-white/25 transition hover:bg-white/25 active:scale-95"
            >
              {copiedDirectLink ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-200" aria-hidden="true" />
                  <span>Tersalin</span>
                </>
              ) : (
                <>
                  <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span className="hidden sm:inline">Salin Link</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleSwitchRole}
              disabled={switching}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-white px-2.5 text-xs font-bold text-[#107C41] shadow-2xs transition hover:bg-emerald-50 active:scale-95 disabled:opacity-60"
            >
              {switching ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span className="sm:hidden">Ganti</span>
              <span className="hidden sm:inline">Ganti Akun</span>
            </button>
          </div>
        </div>
      </header>

      <main className="flex w-full flex-1 flex-col px-2 py-2.5 sm:px-4 sm:py-3">
        {children}
      </main>
    </div>
  );
}
