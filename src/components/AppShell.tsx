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

  return (
    <div className="flex min-h-screen flex-col bg-[#FFFDF5]">
      <header className="border-b-2 border-zinc-900 bg-[#00529B] text-white">
        <div className="mx-auto flex w-full max-w-7xl flex-col gap-4 px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border-2 border-zinc-900 bg-[#FFD100] text-zinc-900">
              <ClipboardList className="h-6 w-6" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-lg font-extrabold tracking-tight">
                  TemPad-SAPA
                </span>
                {session.role === "TOKO" ? (
                  <span className="inline-flex items-center gap-1 rounded-md border-2 border-zinc-900 bg-white px-2.5 py-0.5 text-xs font-extrabold text-[#00529B]">
                    <Store className="h-3.5 w-3.5" />
                    {session.kode_toko}
                    {session.tipe_toko ? ` • ${session.tipe_toko}` : ""}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-md border-2 border-zinc-900 bg-[#FFD100] px-2.5 py-0.5 text-xs font-extrabold text-zinc-900">
                    <Briefcase className="h-3.5 w-3.5" />
                    {session.role}
                  </span>
                )}
              </div>

              {session.role === "TOKO" ? (
                <p className="mt-0.5 text-base font-bold text-white">
                  {session.nama_toko}{" "}
                  <span className="text-sm font-normal text-blue-100">
                    ({session.cabang})
                  </span>
                </p>
              ) : (
                <p className="mt-0.5 text-base font-bold text-white">
                  {session.supervisor_name}{" "}
                  <span className="text-sm font-normal text-blue-100">
                    (Cabang {session.cabang})
                  </span>
                </p>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {picDisplayName && (
              <div className="rounded-xl border-2 border-zinc-900 bg-white px-3.5 py-2 text-xs text-zinc-900 nb-shadow-sm">
                <div className="flex items-center gap-1.5 font-extrabold text-[#00529B]">
                  <ShieldCheck className="h-4 w-4 shrink-0" />
                  <span>PIC HO: {picDisplayName}</span>
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-3 text-zinc-700">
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
            )}

            <button
              type="button"
              onClick={handleSwitchRole}
              disabled={switching}
              className="inline-flex items-center gap-2 rounded-xl border-2 border-zinc-900 bg-[#FFD100] px-4 py-2.5 text-sm font-extrabold text-zinc-900 transition-all hover:bg-yellow-300 active:translate-x-[2px] active:translate-y-[2px] disabled:opacity-60 nb-shadow-sm"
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

      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6">
        {children}
      </main>
    </div>
  );
}
