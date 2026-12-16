"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  Clock,
  FileSpreadsheet,
  Loader2,
  Search,
  ShieldAlert,
  Sparkles,
  Store,
  X,
} from "lucide-react";
import { clearDeviceCacheByPrefix } from "@/lib/device-cache";
import {
  readRecentSelections,
  saveRecentSelection,
  type RecentSelection,
} from "@/lib/direct-link";
import type { BranchPicInfo, TokoSession } from "@/types/database";

interface StoreSuggestion {
  kode_toko: string;
  nama_toko: string;
  cabang: string | null;
  tipe_toko: "DS" | "REG" | null;
  nama_ac: string | null;
  nama_am: string | null;
}

interface TokoEntryPortalProps {
  existingSupBanner?: { role: string; name: string } | null;
  onEntered: (
    session: TokoSession,
    branchInfo: BranchPicInfo | null,
    todayWib: string
  ) => void;
}

function filterStoresLocally(
  pool: StoreSuggestion[],
  query: string
): StoreSuggestion[] {
  const clean = query.trim();
  if (!clean) return [];
  const lower = clean.toLowerCase();
  const upper = clean.toUpperCase();
  const codeOnly = clean.length === 1;
  const out: Array<[number, StoreSuggestion]> = [];

  for (const s of pool) {
    const codeU = s.kode_toko.toUpperCase();
    if (codeU === upper) {
      out.push([0, s]);
    } else if (codeU.startsWith(upper)) {
      out.push([1, s]);
    } else if (
      !codeOnly &&
      (codeU.includes(upper) || s.nama_toko.toLowerCase().includes(lower))
    ) {
      out.push([2, s]);
    }
  }
  out.sort(
    (a, b) => a[0] - b[0] || a[1].kode_toko.localeCompare(b[1].kode_toko)
  );
  return out.slice(0, 15).map((x) => x[1]);
}

export function TokoEntryPortal({
  existingSupBanner = null,
  onEntered,
}: TokoEntryPortalProps) {
  const [storeQuery, setStoreQuery] = useState("");
  const [storeResults, setStoreResults] = useState<StoreSuggestion[]>([]);
  const [loadingStores, setLoadingStores] = useState(false);
  const [submittingCode, setSubmittingCode] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [recentStores, setRecentStores] = useState<RecentSelection[]>([]);

  const storeSearchCacheRef = useRef<Map<string, StoreSuggestion[]>>(new Map());
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const id = window.setTimeout(() => {
      setRecentStores(
        readRecentSelections().filter((r) => r.type === "TOKO" && r.kode_toko)
      );
      inputRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(id);
  }, []);

  useEffect(() => {
    const trimmed = storeQuery.trim();
    if (!trimmed) {
      return;
    }

    const normKey = trimmed.toUpperCase();
    const exactCached = storeSearchCacheRef.current.get(normKey);
    if (exactCached) {
      const id = window.setTimeout(() => {
        setStoreResults(exactCached);
        setLoadingStores(false);
      }, 0);
      return () => window.clearTimeout(id);
    }

    for (let len = normKey.length - 1; len >= 1; len--) {
      const prefixCached = storeSearchCacheRef.current.get(
        normKey.slice(0, len)
      );
      if (prefixCached && prefixCached.length < 15) {
        const refined = filterStoresLocally(prefixCached, trimmed);
        window.setTimeout(() => setStoreResults(refined), 0);
        break;
      }
    }

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setLoadingStores(true);
      setErrorMsg(null);
      try {
        const res = await fetch(
          `/api/lookup/stores?q=${encodeURIComponent(trimmed)}`,
          { signal: controller.signal }
        );
        const data = await res.json();
        if (data.ok) {
          const list = (data.stores ?? []) as StoreSuggestion[];
          if (list.length > 0) {
            storeSearchCacheRef.current.set(normKey, list);
          }
          setStoreResults(list);
        } else {
          setErrorMsg(data.error || "Gagal mencari toko.");
        }
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          setErrorMsg("Koneksi terganggu saat mencari toko.");
        }
      } finally {
        setLoadingStores(false);
      }
    }, 45);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [storeQuery]);

  async function selectStore(kodeToko: string) {
    const clean = kodeToko.trim().toUpperCase();
    if (clean.length < 2) return;
    setSubmittingCode(clean);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/auth/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role: "TOKO",
          kode_toko: clean,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setErrorMsg(data.error || "Gagal membuka halaman toko.");
        setSubmittingCode(null);
        return;
      }

      const tokoSession = data.session as TokoSession;
      saveRecentSelection({
        type: "TOKO",
        label: `[${tokoSession.kode_toko}] ${tokoSession.nama_toko}`,
        sublabel: `Cabang ${tokoSession.cabang}`,
        kode_toko: tokoSession.kode_toko,
      });

      clearDeviceCacheByPrefix("tempad:me");

      const meRes = await fetch("/api/auth/me", { cache: "no-store" });
      const meData = await meRes.json().catch(() => null);
      if (meData?.ok && meData?.session?.role === "TOKO") {
        onEntered(
          meData.session as TokoSession,
          (meData.branchInfo ?? null) as BranchPicInfo | null,
          meData.todayWib || ""
        );
        return;
      }

      onEntered(tokoSession, null, "");
    } catch {
      setErrorMsg("Tidak dapat terhubung ke server. Periksa koneksi lalu coba lagi.");
      setSubmittingCode(null);
    }
  }

  return (
    <div className="flex min-h-dvh flex-col bg-gradient-to-b from-slate-50 via-[#F8FAFC] to-blue-50/50 text-slate-900">
      <div className="h-1 w-full bg-gradient-to-r from-[#00529B] via-[#107C41] to-[#FFD100]" />

      <header className="sticky top-0 z-20 border-b border-slate-200/80 bg-white/90 backdrop-blur-md">
        <div className="mx-auto flex w-full max-w-2xl items-center justify-between gap-3 px-4 py-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#00529B] text-white shadow-2xs">
              <Store className="h-4.5 w-4.5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h1 className="text-sm font-extrabold tracking-tight text-slate-900 sm:text-base">
                TemPad-SAPA • Anak Toko
              </h1>
              <p className="text-[11px] font-medium text-slate-500">
                Masukkan Kode / Nama Toko untuk Cek Pesanan Bermasalah
              </p>
            </div>
          </div>

          <Link
            href="/?ganti=1"
            className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-100"
          >
            <FileSpreadsheet className="h-3.5 w-3.5 text-[#107C41]" aria-hidden="true" />
            <span>Menu AC/AM</span>
          </Link>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-3.5 px-4 pt-4 pb-14">
        {/* Peringatan ringkas batas kewenangan pengajuan pembatalan/POD */}
        <div className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50/95 px-3 py-2 text-[11.5px] font-semibold text-amber-950 shadow-2xs">
          <ShieldAlert
            className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-700"
            aria-hidden="true"
          />
          <p className="leading-snug">
            <span className="font-extrabold text-amber-900">Perhatian:</span>{" "}
            Pengajuan kendala <strong>pembatalan</strong> atau{" "}
            <strong>POD</strong> hanya dapat dilakukan oleh{" "}
            <strong>AC/AM</strong> dengan melampirkan bukti pendukung.
          </p>
        </div>

        {existingSupBanner && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs">
            <span className="font-semibold text-emerald-900">
              Sedang masuk sebagai{" "}
              <strong>
                {existingSupBanner.role} {existingSupBanner.name}
              </strong>
            </span>
            <Link
              href="/ac-am/"
              className="inline-flex items-center gap-1 rounded-lg bg-[#107C41] px-2.5 py-1 font-bold text-white"
            >
              <span>Kembali ke Spreadsheet</span>
              <ArrowRight className="h-3 w-3" aria-hidden="true" />
            </Link>
          </div>
        )}

        <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs sm:p-5">
          <div className="mb-3">
            <h2 className="text-lg font-extrabold text-slate-900 sm:text-xl">
              Masuk ke Daftar Pesanan Toko
            </h2>
            <p className="mt-0.5 text-xs text-slate-500 sm:text-sm">
              Ketik <strong>Kode Toko</strong> (contoh: <code>2S77</code>) atau{" "}
              <strong>Nama Toko</strong> Anda, lalu ketuk toko di bawah untuk langsung melihat daftar pesanan pending.
            </p>
          </div>

          {errorMsg && (
            <div
              role="alert"
              className="mb-3 flex items-center justify-between gap-2 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs font-semibold text-red-700"
            >
              <span>{errorMsg}</span>
              <button
                type="button"
                onClick={() => setErrorMsg(null)}
                aria-label="Tutup pesan error"
                className="rounded p-0.5 text-red-500 hover:bg-red-100"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          <div className="relative">
            <Search
              className="pointer-events-none absolute left-3.5 top-1/2 h-4.5 w-4.5 -translate-y-1/2 text-slate-400"
              aria-hidden="true"
            />
            <input
              ref={inputRef}
              type="text"
              value={storeQuery}
              onChange={(e) => {
                const v = e.target.value;
                setStoreQuery(v);
                if (!v.trim()) {
                  setStoreResults([]);
                  setLoadingStores(false);
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && storeResults.length === 1) {
                  e.preventDefault();
                  void selectStore(storeResults[0].kode_toko);
                }
              }}
              placeholder="Ketik kode atau nama toko (misal: 1AJX / Cilandak)..."
              autoFocus
              className="min-h-[50px] w-full rounded-xl border-2 border-[#00529B]/40 bg-slate-50/40 py-2.5 pl-10 pr-10 text-base font-bold text-slate-900 placeholder:text-sm placeholder:font-normal placeholder:text-slate-400 focus:border-[#00529B] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#00529B]/20"
            />
            {storeQuery && (
              <button
                type="button"
                onClick={() => {
                  setStoreQuery("");
                  setStoreResults([]);
                  setLoadingStores(false);
                }}
                aria-label="Hapus pencarian"
                className="absolute right-2.5 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </div>

          {loadingStores && storeResults.length === 0 && (
            <div className="mt-3 flex items-center gap-2 text-xs font-semibold text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin text-[#00529B]" aria-hidden="true" />
              <span>Mencari toko...</span>
            </div>
          )}

          {!loadingStores &&
            storeQuery.trim().length >= 1 &&
            storeResults.length === 0 && (
              <p className="mt-3 rounded-xl border border-dashed border-slate-200 bg-slate-50 px-3.5 py-3 text-xs text-slate-600">
                Toko <strong>&ldquo;{storeQuery.trim()}&rdquo;</strong> tidak ditemukan. Coba ketik kode toko 4 karakter atau sebagian nama toko.
              </p>
            )}

          {storeResults.length > 0 && (
            <div className="mt-3.5 space-y-2">
              <p className="inline-flex items-center gap-1 px-1 text-[11px] font-bold text-slate-400">
                <Sparkles className="h-3 w-3 text-[#00529B]" aria-hidden="true" />
                <span>Pilih Toko ({storeResults.length})</span>
              </p>

              <div className="grid max-h-[420px] grid-cols-1 gap-2 overflow-y-auto pr-0.5 sm:grid-cols-2">
                {storeResults.map((store) => {
                  const isBusy = submittingCode === store.kode_toko;
                  return (
                    <button
                      key={store.kode_toko}
                      type="button"
                      disabled={Boolean(submittingCode)}
                      onClick={() => void selectStore(store.kode_toko)}
                      className="flex min-h-[56px] items-center justify-between gap-2.5 rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-left transition hover:border-[#00529B] hover:bg-blue-50/40 active:scale-[0.99] disabled:opacity-60"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="shrink-0 rounded-md bg-[#00529B] px-2 py-0.5 font-mono text-xs font-extrabold text-white">
                            {store.kode_toko}
                          </span>
                          <p className="truncate text-sm font-bold text-slate-900">
                            {store.nama_toko}
                          </p>
                        </div>
                        <p className="mt-0.5 truncate text-xs text-slate-500">
                          {store.cabang || "-"}
                          {store.nama_ac ? ` • AC: ${store.nama_ac}` : ""}
                        </p>
                      </div>

                      <span className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-[#00529B] px-3 text-xs font-bold text-white">
                        {isBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <>
                            <span>Masuk</span>
                            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </section>

        {recentStores.length > 0 && (
          <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
            <p className="mb-2.5 flex items-center gap-1.5 text-xs font-extrabold uppercase tracking-wide text-slate-500">
              <Clock className="h-3.5 w-3.5 text-[#00529B]" aria-hidden="true" />
              <span>Toko Terakhir Dibuka</span>
            </p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {recentStores.map((item) => {
                const code = item.kode_toko || "";
                const isBusy = submittingCode === code;
                return (
                  <button
                    key={code}
                    type="button"
                    disabled={Boolean(submittingCode)}
                    onClick={() => void selectStore(code)}
                    className="flex min-h-[48px] items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50/70 px-3 py-2 text-left transition hover:border-[#00529B] hover:bg-blue-50/40 active:scale-[0.99] disabled:opacity-60"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm font-bold text-slate-900">
                        {item.label}
                      </p>
                      <p className="truncate text-xs text-slate-500">
                        {item.sublabel}
                      </p>
                    </div>
                    {isBusy ? (
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[#00529B]" aria-hidden="true" />
                    ) : (
                      <ArrowRight className="h-4 w-4 shrink-0 text-[#00529B]" aria-hidden="true" />
                    )}
                  </button>
                );
              })}
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
