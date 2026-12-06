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
      <span className="inline-flex items-center gap-1 rounded-md border-2 border-zinc-900 bg-[#FFD100] px-2.5 py-0.5 text-xs font-extrabold text-zinc-900">
        <Clock className="h-3.5 w-3.5" />
        Belum Diisi
      </span>
    );
  }

  if (cleanBy.startsWith("TOKO:")) {
    return (
      <span
        title={cleanBy}
        className="inline-flex items-center gap-1 rounded-md border-2 border-zinc-900 bg-[#10B981] px-2.5 py-0.5 text-xs font-extrabold text-white"
      >
        <Store className="h-3.5 w-3.5" />
        Sudah Diisi Toko
      </span>
    );
  }

  if (cleanBy.startsWith("AC:") || cleanBy.startsWith("AM:")) {
    return (
      <span
        title={cleanBy}
        className="inline-flex items-center gap-1 rounded-md border-2 border-zinc-900 bg-indigo-600 px-2.5 py-0.5 text-xs font-extrabold text-white"
      >
        <Briefcase className="h-3.5 w-3.5" />
        Follow Up AC/AM
      </span>
    );
  }

  return (
    <span
      title={cleanBy || status}
      className="inline-flex items-center gap-1 rounded-md border-2 border-zinc-900 bg-[#00529B] px-2.5 py-0.5 text-xs font-extrabold text-white"
    >
      <ShieldCheck className="h-3.5 w-3.5" />
      Diproses HO
    </span>
  );
}
