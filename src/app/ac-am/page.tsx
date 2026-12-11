"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { AcAmWorkspace } from "@/components/AcAmWorkspace";
import { AppShell } from "@/components/AppShell";
import { getWibTodayDate } from "@/lib/date";
import {
  clearDeviceCacheByPrefix,
  readDeviceCache,
  writeDeviceCache,
} from "@/lib/device-cache";
import type { BranchPicInfo, SupervisorSession } from "@/types/database";

interface CachedSupervisorMe {
  session: SupervisorSession;
  branchInfo: BranchPicInfo | null;
  todayWib: string;
}

const ME_CACHE_KEY = "tempad:me:acam";
const ME_CACHE_TTL_MS = 10 * 60 * 1000;

export default function AcAmPage() {
  const router = useRouter();
  const [payload, setPayload] = useState<CachedSupervisorMe | null>(null);

  useEffect(() => {
    let cancelled = false;

    void Promise.resolve().then(() => {
      if (cancelled) return;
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

      fetch("/api/auth/me", { cache: "no-store" })
        .then(async (res) => {
          if (res.status === 401) {
            clearDeviceCacheByPrefix("tempad:me");
            router.replace("/");
            return null;
          }
          return res.json();
        })
        .then((data) => {
          if (cancelled || !data) return;
          if (!data.ok || !data.session) {
            clearDeviceCacheByPrefix("tempad:me");
            router.replace("/");
            return;
          }
          if (data.session.role === "TOKO") {
            router.replace("/toko");
            return;
          }
          const nextPayload: CachedSupervisorMe = {
            session: data.session as SupervisorSession,
            branchInfo: (data.branchInfo ?? null) as BranchPicInfo | null,
            todayWib: data.todayWib || getWibTodayDate(),
          };
          setPayload(nextPayload);
          writeDeviceCache<CachedSupervisorMe>(ME_CACHE_KEY, nextPayload);
        })
        .catch(() => {
          // Gunakan cache jika sedang offline sebentar
        });
    });

    return () => {
      cancelled = true;
    };
  }, [router]);

  if (!payload) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#F3F4F6] p-6">
        <div className="rounded-2xl border border-slate-200 bg-white px-6 py-4 text-sm font-bold text-slate-700 shadow-xs">
          Memuat data supervisi AC/AM...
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
