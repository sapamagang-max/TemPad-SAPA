"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  CheckCircle2,
  MessageCircle,
  RefreshCw,
  X,
} from "lucide-react";

const HO_WHATSAPP_DISPLAY = "+62 821-3021-9577";
const HO_WHATSAPP_WA_ME =
  "https://wa.me/6282130219577?text=Halo%20Tim%20HO%20SAPA%2C%20saya%20ingin%20memberikan%20saran%20perbaikan%20website%20TemPad-SAPA%3A%20";

function extractUrlString(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function isSameOriginApiRequest(urlText: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    const parsed = new URL(urlText, window.location.origin);
    return (
      parsed.origin === window.location.origin &&
      parsed.pathname.startsWith("/api/") &&
      parsed.pathname !== "/api/health"
    );
  } catch {
    return urlText.startsWith("/api/") && !urlText.startsWith("/api/health");
  }
}

export function DeployMaintenanceGuard() {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const rawFetchRef = useRef<typeof window.fetch | null>(null);
  const probingRef = useRef(false);
  const dismissedUntilRef = useRef(0);
  const wasUpdatingRef = useRef(false);

  const [isUpdating, setIsUpdating] = useState(false);
  const [recoveredBanner, setRecoveredBanner] = useState(false);
  const [checkingManual, setCheckingManual] = useState(false);

  const probeHealthOnce = useCallback(async (forceManual = false) => {
    const fetcher = rawFetchRef.current ?? window.fetch.bind(window);
    if (probingRef.current && !forceManual) return;
    if (forceManual) setCheckingManual(true);
    probingRef.current = true;

    try {
      const res = await fetcher(`/api/health?_t=${Date.now()}`, {
        cache: "no-store",
      });
      if (res.ok) {
        if (wasUpdatingRef.current) {
          wasUpdatingRef.current = false;
          setRecoveredBanner(true);
          window.setTimeout(() => setRecoveredBanner(false), 4500);
        }
        setIsUpdating(false);
        window.dispatchEvent(new CustomEvent("sapa:server-recovered"));
        return true;
      }
    } catch {
      // Server belum merespons
    } finally {
      probingRef.current = false;
      if (forceManual) setCheckingManual(false);
    }

    if (Date.now() >= dismissedUntilRef.current || forceManual) {
      wasUpdatingRef.current = true;
      setIsUpdating(true);
    }
    return false;
  }, []);

  // Daftarkan Service Worker ringan khusus fallback halaman saat server sedang pembaruan
  useEffect(() => {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker
      .register("/sw-maintenance.js", { scope: "/" })
      .catch(() => {
        // Abaikan jika browser memblokir Service Worker
      });
  }, []);

  // Pantau kegagalan /api/* (502/503/504 atau koneksi gagal)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const originalFetch = window.fetch.bind(window);
    rawFetchRef.current = originalFetch;

    const triggerCheck = () => {
      if (document.visibilityState === "hidden") return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      window.setTimeout(() => {
        void probeHealthOnce(false);
      }, 250);
    };

    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlText = extractUrlString(input);
      const trackable = isSameOriginApiRequest(urlText);
      try {
        const res = await originalFetch(input, init);
        if (trackable && (res.status === 502 || res.status === 503 || res.status === 504)) {
          triggerCheck();
        }
        return res;
      } catch (err) {
        const isAbort =
          err instanceof DOMException
            ? err.name === "AbortError"
            : typeof err === "object" &&
                err !== null &&
                "name" in err &&
                (err as { name?: string }).name === "AbortError";
        if (trackable && !isAbort) {
          triggerCheck();
        }
        throw err;
      }
    };

    return () => {
      window.fetch = originalFetch;
    };
  }, [probeHealthOnce]);

  // Polling otomatis saat overlay Pembaruan Sistem sedang aktif
  useEffect(() => {
    if (!isUpdating) return;

    const pollTimer = window.setInterval(() => {
      void probeHealthOnce(false);
    }, 3500);

    return () => {
      window.clearInterval(pollTimer);
    };
  }, [isUpdating, probeHealthOnce]);

  // Sinkronkan native <dialog> top layer via showModal() / close() (Modern Web Guidance)
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (isUpdating) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [isUpdating]);

  function handleDismissTemporarily() {
    dismissedUntilRef.current = Date.now() + 30_000;
    wasUpdatingRef.current = false;
    setIsUpdating(false);
  }

  return (
    <>
      {recoveredBanner && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-4 left-4 z-50 inline-flex items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-700 px-4 py-2.5 text-xs font-bold text-white shadow-lg"
        >
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Pembaruan selesai, koneksi sistem aktif kembali.</span>
        </div>
      )}

      <dialog
        ref={dialogRef}
        aria-labelledby={titleId}
        onCancel={(e) => {
          e.preventDefault();
          handleDismissTemporarily();
        }}
        className="maint-dialog"
      >
        <div className="relative overflow-hidden rounded-3xl border border-slate-200 bg-white/95 shadow-2xl">
          <div
            className="h-1 w-full"
            style={{
              background:
                "linear-gradient(90deg, #107C41 0%, #00529B 55%, #FFD100 100%)",
            }}
          />

          <button
            type="button"
            onClick={handleDismissTemporarily}
            aria-label="Tutup sementara notifikasi pembaruan"
            className="absolute right-4 top-4 inline-flex h-8 w-8 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 cursor-pointer"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>

          <div className="px-6 pb-6 pt-8 text-center">
            <div className="relative mx-auto mb-5 grid h-[84px] w-[84px] place-items-center">
              <div
                className="maint-orb-aura absolute inset-1 rounded-full"
                style={{
                  background:
                    "radial-gradient(circle, rgba(16,124,65,0.18) 0%, rgba(16,124,65,0) 70%)",
                }}
              />
              <progress
                aria-label="Menghubungkan pembaruan sistem"
                className="maint-progress-ring"
              />
              <div
                aria-hidden="true"
                className="relative z-10 grid h-14 w-14 place-items-center rounded-full border border-slate-200 bg-white shadow-sm"
              >
                <RefreshCw className="maint-float h-6 w-6 text-[#107C41]" />
              </div>
            </div>

            <span className="inline-flex items-center gap-2 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-[11px] font-bold tracking-wide text-[#0B5A30]">
              <span className="h-2 w-2 rounded-full bg-[#107C41] animate-pulse" />
              <span>Pembaruan Sistem Berjalan</span>
            </span>

            <h1
              id={titleId}
              className="mt-3.5 text-xl font-extrabold tracking-tight text-slate-900"
            >
              Website Sedang Dalam Pembaruan
            </h1>

            <p className="mx-auto mt-2 max-w-[34ch] text-sm leading-relaxed text-slate-600">
              Mohon tunggu sebentar, kami sedang menyiapkan pembaruan sistem untuk kenyamanan Anda. Halaman ini akan terhubung kembali secara otomatis.
            </p>

            <div className="mt-5">
              <div
                aria-hidden="true"
                className="relative h-1 w-full overflow-hidden rounded-full bg-slate-100"
              >
                <div
                  className="maint-sweep h-full w-2/5 rounded-full"
                  style={{
                    background:
                      "linear-gradient(90deg, #107C41, #34D399, #107C41)",
                  }}
                />
              </div>
              <p className="mt-2.5 text-xs font-semibold text-slate-500">
                {checkingManual
                  ? "Memeriksa koneksi ke server..."
                  : "Menghubungkan kembali secara otomatis..."}
              </p>
            </div>

            <div className="mt-5 rounded-2xl border border-slate-200 bg-slate-50 px-4 py-3 text-xs leading-relaxed text-slate-600">
              Ada saran untuk perbaikan website atau kendala? Hubungi tim HO melalui WhatsApp{" "}
              <span className="font-mono font-bold text-slate-900">
                {HO_WHATSAPP_DISPLAY}
              </span>
            </div>

            <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <button
                type="button"
                disabled={checkingManual}
                onClick={() => void probeHealthOnce(true)}
                className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl bg-[#00529B] px-4 text-xs font-bold text-white transition hover:bg-[#003F7A] disabled:opacity-60 cursor-pointer"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${checkingManual ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
                <span>
                  {checkingManual ? "Memeriksa..." : "Cek & Muat Ulang"}
                </span>
              </button>

              <a
                href={HO_WHATSAPP_WA_ME}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-11 items-center justify-center gap-1.5 rounded-xl bg-[#128C7E] px-4 text-xs font-bold text-white transition hover:bg-[#0D7064]"
              >
                <MessageCircle className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Chat HO ({HO_WHATSAPP_DISPLAY})</span>
              </a>
            </div>
          </div>
        </div>
      </dialog>

      <footer className="mt-auto border-t border-slate-200 bg-white/90 px-4 py-2 text-center text-[11px] font-medium text-slate-600">
        <span>TemPad-SAPA • Ada saran perbaikan website? </span>
        <a
          href={HO_WHATSAPP_WA_ME}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 font-bold text-[#00529B] underline decoration-slate-300 underline-offset-2 hover:text-[#128C7E]"
        >
          <MessageCircle className="h-3 w-3" aria-hidden="true" />
          <span>Chat HO ({HO_WHATSAPP_DISPLAY})</span>
        </a>
      </footer>
    </>
  );
}
