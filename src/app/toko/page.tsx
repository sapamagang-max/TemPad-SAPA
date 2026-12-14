"use client";

import { useEffect, useState } from "react";
import { AppShell } from "@/components/AppShell";
import { TokoEntryPortal } from "@/components/TokoEntryPortal";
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
  const [showStorePicker, setShowStorePicker] = useState(false);
  const [supBanner, setSupBanner] = useState<{
    role: string;
    name: string;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const sp =
      typeof window !== "undefined"
        ? new URLSearchParams(window.location.search)
        : new URLSearchParams();
    const viaLink = sp.get("via") === "link";
    const isGanti = sp.get("ganti") === "1";

    void Promise.resolve().then(() => {
      if (cancelled) return;
      if (isGanti) {
        clearDeviceCacheByPrefix("tempad:me");
        setPayload(null);
        setShowStorePicker(true);
        if (typeof window !== "undefined") {
          window.history.replaceState({}, "", "/toko/");
        }
        return;
      }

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
            if (!cancelled) {
              setPayload(null);
              setShowStorePicker(true);
            }
            return null;
          }
          return res.json();
        })
        .then((data) => {
          if (cancelled || !data) return;
          if (!data.ok || !data.session) {
            clearDeviceCacheByPrefix("tempad:me");
            setPayload(null);
            setShowStorePicker(true);
            return;
          }
          if (data.session.role !== "TOKO") {
            setPayload(null);
            setSupBanner({
              role: data.session.role,
              name: data.session.supervisor_name || "",
            });
            setShowStorePicker(true);
            return;
          }
          const tokoSession = data.session as TokoSession;
          const nextPayload: CachedTokoMe = {
            session: tokoSession,
            branchInfo: (data.branchInfo ?? null) as BranchPicInfo | null,
            todayWib: data.todayWib || getWibTodayDate(),
          };
          setPayload(nextPayload);
          setShowStorePicker(false);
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
          if (!cancelled) {
            setShowStorePicker((cur) => cur);
          }
        });
    });

    return () => {
      cancelled = true;
    };
  }, []);

  if (showStorePicker && !payload) {
    return (
      <TokoEntryPortal
        existingSupBanner={supBanner}
        onEntered={(tokoSession, branchInfo, todayWib) => {
          const nextPayload: CachedTokoMe = {
            session: tokoSession,
            branchInfo,
            todayWib: todayWib || getWibTodayDate(),
          };
          writeDeviceCache<CachedTokoMe>(ME_CACHE_KEY, nextPayload);
          setPayload(nextPayload);
          setShowStorePicker(false);
          setSupBanner(null);
        }}
      />
    );
  }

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
