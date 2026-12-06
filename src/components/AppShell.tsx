"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import {
  ClipboardList,
  ArrowLeftRight,
  Phone,
  Clock,
  ShieldCheck,
  Store,
  Briefcase,
  Loader2,
} from "lucide-react";
import type { BranchPicInfo } from "@/lib/pic-contact";
import type { TempadSession } from "@/types/database";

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
      router.push("/?ganti=1");
      router.refresh();
    }
  }

  const picDisplayName =
    branchInfo?.pic_contact?.nama_panggilan ||
    branchInfo?.pic_contact?.nama ||
    branchInfo?.pic_name ||
    null;

  const isToko = session.role === "TOKO";
  const containerWidth = isToko ? "max-w-3xl" : "max-w-[1440px]";

  return (
    <div className="flex min-h-screen flex-col bg-[#FFFDF5]">
      <header className="border-b-2 border-zinc-900 bg-[#00529B] text-white">
        <div
          className={`mx-auto flex w-full ${containerWidth} flex-col gap-3 px-3.5 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-5`}
        >
          <div className="flex items-start justify-between gap-2.5">
            <div className="flex items-start gap-2.5 sm:gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border-2 border-zinc-900 bg-[#FFD100] text-zinc-900 sm:h-11 sm:w-11">
                <ClipboardList className="h-5 w-5 sm:h-6 sm:w-6" />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                  <span className="text-base font-extrabold tracking-tight sm:text-lg">
                    TemPad-SAPA
                  </span>
                  {session.role === "TOKO" ? (
                    <span className="inline-flex items-center gap-1 rounded-md border-2 border-zinc-900 bg-white px-2 py-0.5 text-xs font-extrabold text-[#00529B]">
                      <Store className="h-3.5 w-3.5" />
                      {session.kode_toko}
                      {session.tipe_toko ? ` • ${session.tipe_toko}` : ""}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-md border-2 border-zinc-900 bg-[#FFD100] px-2 py-0.5 text-xs font-extrabold text-zinc-900">
                      <Briefcase className="h-3.5 w-3.5" />
                      {session.role}
                    </span>
                  )}
                </div>

                {session.role === "TOKO" ? (
                  <p className="mt-0.5 truncate text-sm font-bold text-white sm:text-base">
                    {session.nama_toko}{" "}
                    <span className="text-xs font-normal text-blue-100 sm:text-sm">
                      ({session.cabang})
                    </span>
                  </p>
                ) : (
                  <p className="mt-0.5 text-sm font-bold text-white sm:text-base">
                    {session.supervisor_name}{" "}
                    <span className="text-xs font-normal text-blue-100 sm:text-sm">
                      (Cabang {session.cabang})
                    </span>
                  </p>
                )}
              </div>
            </div>

            {/* Tombol Ganti ringkas di HP */}
            <button
              type="button"
              onClick={handleSwitchRole}
              disabled={switching}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border-2 border-zinc-900 bg-[#FFD100] px-3 py-2 text-xs font-extrabold text-zinc-900 sm:hidden"
            >
              {switching ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ArrowLeftRight className="h-3.5 w-3.5" />
              )}
              <span>Ganti</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {picDisplayName && (
              <div className="w-full rounded-xl border-2 border-zinc-900 bg-white px-3 py-1.5 text-xs text-zinc-900 sm:w-auto sm:px-3.5 sm:py-2 nb-shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-2 sm:block">
                  <div className="flex items-center gap-1.5 font-extrabold text-[#00529B]">
                    <ShieldCheck className="h-4 w-4 shrink-0" />
                    <span>PIC HO: {picDisplayName}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-zinc-700 sm:mt-0.5">
                    {branchInfo?.pic_contact?.no_kantor && (
                      <span className="inline-flex items-center gap-1 font-semibold">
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

            <button
              type="button"
              onClick={handleSwitchRole}
              disabled={switching}
              className="hidden items-center gap-2 rounded-xl border-2 border-zinc-900 bg-[#FFD100] px-4 py-2.5 text-sm font-extrabold text-zinc-900 transition-all hover:bg-yellow-300 active:translate-x-[2px] active:translate-y-[2px] disabled:opacity-60 sm:inline-flex nb-shadow-sm"
            >
              {switching ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ArrowLeftRight className="h-4 w-4" />
              )}
              <span>Ganti Toko / Peran</span>
            </button>
          </div>
        </div>
      </header>

      <main
        className={`mx-auto w-full ${containerWidth} flex-1 px-3.5 py-4 sm:px-5 sm:py-6`}
      >
        {children}
      </main>
    </div>
  );
}
