"use client";

import { Clock, Store, Briefcase, ShieldCheck } from "lucide-react";

interface SyncSourceBadgeProps {
  status: string;
  updatedBy: string | null | undefined;
}

export function SyncSourceBadge({ status, updatedBy }: SyncSourceBadgeProps) {
  const cleanBy = updatedBy?.trim() || "";
  const isBelum =
    (status.trim().toLowerCase() === "belum" || status.trim() === "") &&
    !cleanBy;

  if (isBelum) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-900">
        <Clock className="h-3 w-3" />
        Belum Diisi
      </span>
    );
  }

  if (cleanBy.startsWith("TOKO:")) {
    return (
      <span
        title={cleanBy}
        className="inline-flex items-center gap-1 rounded-full border border-emerald-700 bg-[#107C41] px-2.5 py-0.5 text-[11px] font-bold text-white"
      >
        <Store className="h-3 w-3" />
        Sudah Diisi Toko
      </span>
    );
  }

  if (cleanBy.startsWith("AC:") || cleanBy.startsWith("AM:")) {
    return (
      <span
        title={cleanBy}
        className="inline-flex items-center gap-1 rounded-full border border-blue-700 bg-[#1A73E8] px-2.5 py-0.5 text-[11px] font-bold text-white"
      >
        <Briefcase className="h-3 w-3" />
        Diisi AC/AM
      </span>
    );
  }

  return (
    <span
      title={cleanBy || status}
      className="inline-flex items-center gap-1 rounded-full border border-slate-400 bg-slate-700 px-2.5 py-0.5 text-[11px] font-bold text-white"
    >
      <ShieldCheck className="h-3 w-3" />
      Diproses HO
    </span>
  );
}
