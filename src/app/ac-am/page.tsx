"use client";

import { useEffect, useState } from "react";
import { AcAmWorkspace } from "@/components/AcAmWorkspace";
import { AppShell } from "@/components/AppShell";
import { getWibTodayDate } from "@/lib/date";
import {
  clearDeviceCacheByPrefix,
  readDeviceCache,
  writeDeviceCache,
} from "@/lib/device-cache";
import { saveRecentSelection } from "@/lib/direct-link";
import type { BranchPicInfo, SupervisorSession } from "@/types/database";

interface CachedSupervisorMe {
  session: SupervisorSession;
  branchInfo: BranchPicInfo | null;
  todayWib: string;
}

const ME_CACHE_KEY = "tempad:me:acam";
const ME_CACHE_TTL_MS = 10 * 60 * 1000;

export default function AcAmPage() {
  const [payload, setPayload] = useState<CachedSupervisorMe | null>(null);

  useEffect(() => {
    let cancelled = false;
    const viaLink =
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("via") === "link";

    void Promise.resolve().then(() => {
      if (cancelled) return;
      if (!viaLink) {
        const cached = readDeviceCache<CachedSupervisorMe>(
          ME_CACHE_KEY,
          ME_CACHE_TTL_MS
        );
        if (
          cached?.session &&
          (cached.session.role === "AC" || cached.session.role === "AM")
        ) {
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
          if (data.session.role === "TOKO") {
            window.location.replace("/toko/");
            return;
          }
          const supSession = data.session as SupervisorSession;
          const nextPayload: CachedSupervisorMe = {
            session: supSession,
            branchInfo: (data.branchInfo ?? null) as BranchPicInfo | null,
            todayWib: data.todayWib || getWibTodayDate(),
          };
          setPayload((prev) => {
            if (
              prev &&
              prev.todayWib === nextPayload.todayWib &&
              prev.session.role === nextPayload.session.role &&
              prev.session.cabang === nextPayload.session.cabang &&
              prev.session.supervisor_name === nextPayload.session.supervisor_name &&
              prev.branchInfo?.pic_name === nextPayload.branchInfo?.pic_name
            ) {
              return prev;
            }
            return nextPayload;
          });
          writeDeviceCache<CachedSupervisorMe>(ME_CACHE_KEY, nextPayload);

          // Catat otomatis ke Riwayat Terakhir Dibuka (termasuk saat masuk lewat link WA)
          saveRecentSelection({
            type: supSession.role,
            label: `${supSession.role} • ${supSession.supervisor_name}`,
            sublabel: `Cabang ${supSession.cabang}`,
            cabang: supSession.cabang,
            supervisor_name: supSession.supervisor_name,
          });

          if (viaLink && typeof window !== "undefined") {
            window.history.replaceState({}, "", "/ac-am/");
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
      <div className="flex min-h-dvh items-center justify-center bg-[#F1F5F9] p-6">
        <div className="rounded-2xl border border-slate-200 bg-white px-6 py-4 text-sm font-bold text-slate-700 shadow-xs">
          Memuat spreadsheet supervisi AC/AM...
        </div>
      </div>
    );
  }

  return (
    <AppShell session={payload.session} branchInfo={payload.branchInfo}>
      <AcAmWorkspace
        session={payload.session}
        initialDate={payload.todayWib}
      />
    </AppShell>
  );
}
