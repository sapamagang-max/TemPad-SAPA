"use client";

import { useEffect, useState } from "react";
import { AppShell } from "@/components/AppShell";
import { TokoWorkspace } from "@/components/TokoWorkspace";
import { getWibTodayDate } from "@/lib/date";
import {
  clearDeviceCacheByPrefix,
  readDeviceCache,
  writeDeviceCache,
} from "@/lib/device-cache";
import { saveRecentSelection } from "@/lib/direct-link";
import type { BranchPicInfo, TokoSession } from "@/types/database";

interface CachedTokoMe {
  session: TokoSession;
  branchInfo: BranchPicInfo | null;
  todayWib: string;
}

const ME_CACHE_KEY = "tempad:me:toko";
const ME_CACHE_TTL_MS = 10 * 60 * 1000;

export default function TokoPage() {
  const [payload, setPayload] = useState<CachedTokoMe | null>(null);

  useEffect(() => {
    let cancelled = false;
    const viaLink =
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("via") === "link";

    void Promise.resolve().then(() => {
      if (cancelled) return;
      if (!viaLink) {
        const cached = readDeviceCache<CachedTokoMe>(
          ME_CACHE_KEY,
          ME_CACHE_TTL_MS
        );
        if (cached?.session?.role === "TOKO") {
          setPayload({
            ...cached,
            todayWib: getWibTodayDate(),
          });
        }
      } else {
        clearDeviceCacheByPrefix("tempad:me");
      }

      fetch("/api/auth/me", { cache: "no-store" })
        .then(async (res) => {
          if (res.status === 401) {
            clearDeviceCacheByPrefix("tempad:me");
            window.location.replace("/");
            return null;
          }
          return res.json();
        })
        .then((data) => {
          if (cancelled || !data) return;
          if (!data.ok || !data.session) {
            clearDeviceCacheByPrefix("tempad:me");
            window.location.replace("/");
            return;
          }
          if (data.session.role !== "TOKO") {
            window.location.replace("/ac-am/");
            return;
          }
          const tokoSession = data.session as TokoSession;
          const nextPayload: CachedTokoMe = {
            session: tokoSession,
            branchInfo: (data.branchInfo ?? null) as BranchPicInfo | null,
            todayWib: data.todayWib || getWibTodayDate(),
          };
          setPayload(nextPayload);
          writeDeviceCache<CachedTokoMe>(ME_CACHE_KEY, nextPayload);

          // Catat otomatis ke Riwayat Terakhir Dibuka (termasuk saat masuk lewat link WA)
          saveRecentSelection({
            type: "TOKO",
            label: `[${tokoSession.kode_toko}] ${tokoSession.nama_toko}`,
            sublabel: `Cabang ${tokoSession.cabang}`,
            kode_toko: tokoSession.kode_toko,
          });

          if (viaLink && typeof window !== "undefined") {
            window.history.replaceState({}, "", "/toko/");
          }
        })
        .catch(() => {
          // Gunakan cache jika sedang offline sebentar
        });
    });

    return () => {
      cancelled = true;
    };
  }, []);

  if (!payload) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-[#F4F6F9] p-6">
        <div className="rounded-2xl border border-slate-200 bg-white px-6 py-4 text-sm font-bold text-slate-700 shadow-xs">
          Memuat ruang kerja toko...
        </div>
      </div>
    );
  }

  return (
    <AppShell session={payload.session} branchInfo={payload.branchInfo}>
      <TokoWorkspace
        session={payload.session}
        initialDate={payload.todayWib}
      />
    </AppShell>
  );
}
