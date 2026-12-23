"use client";

import { useEffect, useRef } from "react";
import type { SupervisorSession } from "@/types/database";

interface AcAmPresenceTrackerProps {
  session: SupervisorSession;
  tanggal: string;
}

function detectDeviceType(): string {
  if (typeof navigator === "undefined") return "web";
  const ua = navigator.userAgent;
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return "mobile";
  return "desktop";
}

function getOrCreateSessionToken(
  role: string,
  name: string,
  tanggal: string
): string {
  const storageKey = `tempad:presence_tok:${role}:${name}:${tanggal}`;
  try {
    const existing = window.sessionStorage.getItem(storageKey);
    if (existing && existing.length >= 12) return existing;
    const generated =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `ses_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
    window.sessionStorage.setItem(storageKey, generated);
    return generated;
  } catch {
    return `ses_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
  }
}

/**
 * Pelacak kehadiran & durasi aktif AC/AM di TemPad-SAPA (non-blocking, hemat bandwidth).
 * - Hanya menghitung detik ketika tab benar-benar aktif (`document.visibilityState === "visible"`).
 * - Mengirim heartbeat ringan setiap 60 detik dan flush via `sendBeacon` saat tab ditutup/disembunyikan.
 */
export function AcAmPresenceTracker({
  session,
  tanggal,
}: AcAmPresenceTrackerProps) {
  const visibleSinceRef = useRef<number | null>(null);
  const tokenRef = useRef<string>("");

  useEffect(() => {
    const token = getOrCreateSessionToken(
      session.role,
      session.supervisor_name,
      tanggal
    );
    tokenRef.current = token;
    const deviceType = detectDeviceType();

    const sendPing = (
      deltaSeconds: number,
      pageView: boolean,
      useBeacon: boolean
    ) => {
      const payload = JSON.stringify({
        sessionToken: token,
        deltaSeconds: Math.max(0, Math.min(180, Math.round(deltaSeconds))),
        pageView,
        deviceType,
        tanggal,
      });

      if (useBeacon && typeof navigator !== "undefined" && navigator.sendBeacon) {
        try {
          const blob = new Blob([payload], { type: "text/plain;charset=UTF-8" });
          navigator.sendBeacon("/api/tempad/presence", blob);
          return;
        } catch {
          // fallback ke fetch keepalive
        }
      }

      fetch("/api/tempad/presence", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        keepalive: useBeacon,
      }).catch(() => {});
    };

    const flushVisibleDelta = (useBeacon: boolean) => {
      if (visibleSinceRef.current === null) return;
      const elapsedSec = Math.floor((Date.now() - visibleSinceRef.current) / 1000);
      if (document.visibilityState === "visible") {
        visibleSinceRef.current = Date.now();
      } else {
        visibleSinceRef.current = null;
      }
      if (elapsedSec > 0) {
        sendPing(elapsedSec, false, useBeacon);
      }
    };

    // Catat kunjungan awal (pageView = true)
    if (document.visibilityState === "visible") {
      visibleSinceRef.current = Date.now();
    }
    sendPing(0, true, false);

    const intervalId = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        flushVisibleDelta(false);
      }
    }, 60_000);

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushVisibleDelta(true);
      } else {
        visibleSinceRef.current = Date.now();
      }
    };

    const onPageHide = () => {
      flushVisibleDelta(true);
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      flushVisibleDelta(true);
    };
  }, [session.role, session.supervisor_name, tanggal]);

  return null;
}
