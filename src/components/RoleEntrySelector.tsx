"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  ArrowRight,
  Building2,
  Check,
  ChevronRight,
  Clock,
  FileSpreadsheet,
  Link2,
  Loader2,
  Search,
  Smartphone,
  Store,
  Trash2,
  X,
} from "lucide-react";
import { clearDeviceCacheByPrefix } from "@/lib/device-cache";
import {
  buildFullDirectUrl,
  buildSupervisorDirectPath,
  buildTokoDirectPath,
  clearRecentSelections,
  readRecentSelections,
  removeRecentSelection,
  saveRecentSelection,
  type RecentSelection,
} from "@/lib/direct-link";

type SelectedRoleMode = "TOKO" | "AC_AM" | null;

interface StoreSuggestion {
  kode_toko: string;
  nama_toko: string;
  cabang: string | null;
  tipe_toko: "DS" | "REG" | null;
  nama_ac: string | null;
  nama_am: string | null;
}

interface SupervisorSuggestion {
  role: "AC" | "AM";
  nama: string;
  cabang: string;
  store_count: number;
}

interface BranchOption {
  cabang: string;
  region: string | null;
}

function getWibGreeting(): string {
  try {
    const h = Number(
      new Intl.DateTimeFormat("en-GB", {
        timeZone: "Asia/Jakarta",
        hour: "2-digit",
        hour12: false,
      }).format(new Date())
    );
    if (h >= 4 && h < 11) return "Selamat Pagi";
    if (h >= 11 && h < 15) return "Selamat Siang";
    if (h >= 15 && h < 18) return "Selamat Sore";
    return "Selamat Malam";
  } catch {
    return "Selamat Datang";
  }
}

function ensureTrailingSlash(path: string): string {
  if (!path.startsWith("/")) return "/toko/";
  if (path === "/" || path.endsWith("/")) return path;
  return `${path}/`;
}

export function RoleEntrySelector() {
  const searchParams = useSearchParams();
  const prefillToko = searchParams.get("toko")?.trim().toUpperCase() || "";
  const prefillMode = searchParams.get("mode")?.trim().toLowerCase() || "";
  const prefillQuery = searchParams.get("q")?.trim() || "";
  const isGantiMode = searchParams.get("ganti") === "1";

  const [mode, setMode] = useState<SelectedRoleMode>(
    prefillToko
      ? "TOKO"
      : prefillMode === "ac-am" || prefillQuery
        ? "AC_AM"
        : null
  );
  const [recentList, setRecentList] = useState<RecentSelection[]>([]);
  const [greeting, setGreeting] = useState("Selamat Datang");

  // State pencarian Anak Toko
  const [storeQuery, setStoreQuery] = useState(prefillToko);
  const [storeResults, setStoreResults] = useState<StoreSuggestion[]>([]);
  const [loadingStores, setLoadingStores] = useState(false);

  // State pencarian AC / AM
  const [branches, setBranches] = useState<BranchOption[]>([]);
  const [selectedCabang, setSelectedCabang] = useState("");
  const [supervisorRoleFilter, setSupervisorRoleFilter] = useState<
    "ALL" | "AC" | "AM"
  >("ALL");
  const [supervisorQuery, setSupervisorQuery] = useState(prefillQuery);
  const [supervisorResults, setSupervisorResults] = useState<
    SupervisorSuggestion[]
  >([]);
  const [loadingSupervisors, setLoadingSupervisors] = useState(false);

  const [submittingKey, setSubmittingKey] = useState<string | null>(null);
  const [copiedLinkKey, setCopiedLinkKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const errorBoxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const id = setTimeout(() => {
      setRecentList(readRecentSelections());
      setGreeting(getWibGreeting());
    }, 0);
    return () => clearTimeout(id);
  }, []);

  // Auto-redirect jika sesi masih aktif (kecuali sedang ganti akun atau dari fallback pencarian)
  useEffect(() => {
    if (isGantiMode || prefillToko || prefillQuery || prefillMode) return;
    let cancelled = false;
    fetch("/api/auth/me", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data?.ok || !data.session) return;
        const target = data.session.role === "TOKO" ? "/toko/" : "/ac-am/";
        window.location.replace(target);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isGantiMode, prefillToko, prefillQuery, prefillMode]);

  useEffect(() => {
    if (mode !== "AC_AM" || branches.length > 0) return;
    let active = true;
    fetch("/api/lookup/branches")
      .then((res) => res.json())
      .then((data) => {
        if (active && data.ok && Array.isArray(data.branches)) {
          setBranches(data.branches);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [mode, branches.length]);

  useEffect(() => {
    if (mode !== "TOKO") return;
    const trimmed = storeQuery.trim();
    if (trimmed.length < 2) return;

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setLoadingStores(true);
      setErrorMsg(null);
      try {
        const res = await fetch(
          `/api/lookup/stores?q=${encodeURIComponent(trimmed)}`,
          { signal: controller.signal }
        );
        const data = await res.json();
        if (data.ok) {
          setStoreResults(data.stores ?? []);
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
    }, 180);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [mode, storeQuery]);

  useEffect(() => {
    if (mode !== "AC_AM") return;
    const trimmed = supervisorQuery.trim();
    if (!selectedCabang && trimmed.length < 2) return;

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setLoadingSupervisors(true);
      setErrorMsg(null);
      try {
        const params = new URLSearchParams();
        if (trimmed) params.set("q", trimmed);
        if (selectedCabang) params.set("cabang", selectedCabang);
        if (supervisorRoleFilter !== "ALL") {
          params.set("role", supervisorRoleFilter);
        }

        const res = await fetch(`/api/lookup/supervisors?${params.toString()}`, {
          signal: controller.signal,
        });
        const data = await res.json();
        if (data.ok) {
          setSupervisorResults(data.supervisors ?? []);
        } else {
          setErrorMsg(data.error || "Gagal mencari nama AC/AM.");
        }
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          setErrorMsg("Koneksi terganggu saat mencari AC/AM.");
        }
      } finally {
        setLoadingSupervisors(false);
      }
    }, 180);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [mode, supervisorQuery, selectedCabang, supervisorRoleFilter]);

  function showError(msg: string) {
    setErrorMsg(msg);
    setTimeout(() => {
      errorBoxRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }, 50);
  }

  function handleStoreQueryChange(value: string) {
    setStoreQuery(value);
    if (value.trim().length < 2) {
      setStoreResults([]);
      setLoadingStores(false);
    }
  }

  function handleSupervisorQueryChange(value: string) {
    setSupervisorQuery(value);
    if (!selectedCabang && value.trim().length < 2) {
      setSupervisorResults([]);
      setLoadingSupervisors(false);
    }
  }

  function handleCabangChange(value: string) {
    setSelectedCabang(value);
    if (!value && supervisorQuery.trim().length < 2) {
      setSupervisorResults([]);
      setLoadingSupervisors(false);
    }
  }

  function copyDirectLink(key: string, path: string) {
    const full = buildFullDirectUrl(path);
    navigator.clipboard?.writeText(full).catch(() => {});
    setCopiedLinkKey(key);
    setTimeout(() => {
      setCopiedLinkKey((cur) => (cur === key ? null : cur));
    }, 1500);
  }

  async function enterAsToko(
    store: {
      kode_toko: string;
      nama_toko?: string;
      cabang?: string | null;
    },
    busyKey?: string
  ) {
    const key = busyKey || `TOKO:${store.kode_toko}`;
    setSubmittingKey(key);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/auth/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role: "TOKO",
          kode_toko: store.kode_toko,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        showError(data.error || "Gagal membuka halaman toko.");
        setSubmittingKey(null);
        return;
      }

      const updated = saveRecentSelection({
        type: "TOKO",
        label: `[${data.session.kode_toko}] ${data.session.nama_toko}`,
        sublabel: `Cabang ${data.session.cabang}`,
        kode_toko: data.session.kode_toko,
      });
      setRecentList(updated);

      clearDeviceCacheByPrefix("tempad:me");
      window.location.assign(ensureTrailingSlash(data.redirectTo || "/toko/"));
    } catch {
      showError("Tidak dapat terhubung ke server. Periksa koneksi lalu coba lagi.");
      setSubmittingKey(null);
    }
  }

  async function enterAsSupervisor(
    item: {
      role: "AC" | "AM";
      cabang?: string;
      nama: string;
      store_count?: number;
    },
    busyKey?: string
  ) {
    const cab = (item.cabang || "-").trim() || "-";
    const key = busyKey || `${item.role}:${cab}:${item.nama}`;
    setSubmittingKey(key);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/auth/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role: item.role,
          cabang: cab,
          supervisor_name: item.nama,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        showError(data.error || "Gagal membuka spreadsheet AC/AM.");
        setSubmittingKey(null);
        return;
      }

      const updated = saveRecentSelection({
        type: item.role,
        label: `${item.role} • ${data.session.supervisor_name}`,
        sublabel: `Cabang ${data.session.cabang}${item.store_count ? ` (${item.store_count} toko)` : ""}`,
        cabang: data.session.cabang,
        supervisor_name: data.session.supervisor_name,
      });
      setRecentList(updated);

      clearDeviceCacheByPrefix("tempad:me");
      window.location.assign(ensureTrailingSlash(data.redirectTo || "/ac-am/"));
    } catch {
      showError("Tidak dapat terhubung ke server. Periksa koneksi lalu coba lagi.");
      setSubmittingKey(null);
    }
  }

  function handleOpenRecent(item: RecentSelection, idx: number) {
    const busyKey = `RECENT:${idx}`;
    if (item.type === "TOKO" && item.kode_toko) {
      void enterAsToko({ kode_toko: item.kode_toko }, busyKey);
      return;
    }
    if (
      (item.type === "AC" || item.type === "AM") &&
      item.supervisor_name
    ) {
      void enterAsSupervisor(
        {
          role: item.type,
          cabang: item.cabang || "-",
          nama: item.supervisor_name,
        },
        busyKey
      );
      return;
    }
    // Fallback terakhir: buka direct path jika ada
    if (item.directPath) {
      setSubmittingKey(busyKey);
      window.location.assign(item.directPath);
    }
  }

  return (
    <div className="space-y-4">
      {/* Hero Ringkas Modern */}
      <div className="px-0.5">
        <p className="text-xs font-bold uppercase tracking-wider text-[#00529B]">
          {greeting}
        </p>
        <h2 className="mt-0.5 text-xl font-extrabold tracking-tight text-slate-900 sm:text-2xl">
          Masuk ke Portal Laporan
        </h2>
        <p className="mt-1 text-xs text-slate-500 sm:text-sm">
          Pilih peran Anda atau langsung tekan riwayat terakhir dibuka.
        </p>
      </div>

      {/* Error Banner (auto-scroll ke layar bila gagal) */}
      {errorMsg && (
        <div
          ref={errorBoxRef}
          role="alert"
          className="flex items-start justify-between gap-2 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-xs font-semibold text-red-700 shadow-2xs"
        >
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg(null)}
            aria-label="Tutup pesan error"
            className="shrink-0 rounded-lg p-0.5 text-red-500 hover:bg-red-100"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* 2 Kartu Mode Utama Modern */}
      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <button
          type="button"
          onClick={() => {
            setMode("TOKO");
            setErrorMsg(null);
          }}
          className={`group relative flex min-h-[104px] flex-col justify-between overflow-hidden rounded-2xl border p-4 text-left transition-all active:scale-[0.99] ${
            mode === "TOKO"
              ? "border-[#00529B] bg-gradient-to-br from-[#00529B] to-[#0B63B8] text-white shadow-md shadow-blue-900/20"
              : "border-slate-200/90 bg-white text-slate-900 shadow-xs hover:border-[#00529B]/50 hover:shadow-sm"
          }`}
        >
          <div className="flex items-start justify-between gap-2">
            <div
              className={`flex h-11 w-11 items-center justify-center rounded-xl transition-colors ${
                mode === "TOKO"
                  ? "bg-white/15 text-white ring-1 ring-white/25"
                  : "bg-blue-50 text-[#00529B]"
              }`}
            >
              <Store className="h-5 w-5" aria-hidden="true" />
            </div>

            <span
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                mode === "TOKO"
                  ? "bg-white/20 text-white"
                  : "bg-blue-50 text-[#00529B]"
              }`}
            >
              <Smartphone className="h-3 w-3" aria-hidden="true" />
              Layar HP
            </span>
          </div>

          <div className="mt-3 flex items-end justify-between gap-2">
            <div>
              <p className="text-base font-extrabold leading-tight">
                Saya Anak Toko
              </p>
              <p
                className={`mt-0.5 text-xs ${
                  mode === "TOKO" ? "text-blue-100" : "text-slate-500"
                }`}
              >
                Lapor pendingan cepat lewat HP
              </p>
            </div>
            <ChevronRight
              className={`h-5 w-5 shrink-0 transition-transform group-hover:translate-x-0.5 ${
                mode === "TOKO" ? "text-white" : "text-slate-400"
              }`}
              aria-hidden="true"
            />
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setMode("AC_AM");
            setErrorMsg(null);
          }}
          className={`group relative flex min-h-[104px] flex-col justify-between overflow-hidden rounded-2xl border p-4 text-left transition-all active:scale-[0.99] ${
            mode === "AC_AM"
              ? "border-[#107C41] bg-gradient-to-br from-[#107C41] to-[#15803D] text-white shadow-md shadow-emerald-900/20"
              : "border-slate-200/90 bg-white text-slate-900 shadow-xs hover:border-[#107C41]/50 hover:shadow-sm"
          }`}
        >
          <div className="flex items-start justify-between gap-2">
            <div
              className={`flex h-11 w-11 items-center justify-center rounded-xl transition-colors ${
                mode === "AC_AM"
                  ? "bg-white/15 text-white ring-1 ring-white/25"
                  : "bg-emerald-50 text-[#107C41]"
              }`}
            >
              <FileSpreadsheet className="h-5 w-5" aria-hidden="true" />
            </div>

            <span
              className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                mode === "AC_AM"
                  ? "bg-white/20 text-white"
                  : "bg-emerald-50 text-[#107C41]"
              }`}
            >
              Spreadsheet
            </span>
          </div>

          <div className="mt-3 flex items-end justify-between gap-2">
            <div>
              <p className="text-base font-extrabold leading-tight">
                Saya AC / AM
              </p>
              <p
                className={`mt-0.5 text-xs ${
                  mode === "AC_AM" ? "text-emerald-100" : "text-slate-500"
                }`}
              >
                Pantau semua toko &amp; atur sel
              </p>
            </div>
            <ChevronRight
              className={`h-5 w-5 shrink-0 transition-transform group-hover:translate-x-0.5 ${
                mode === "AC_AM" ? "text-white" : "text-slate-400"
              }`}
              aria-hidden="true"
            />
          </div>
        </button>
      </section>

      {/* Panel Pencarian Toko */}
      {mode === "TOKO" && (
        <section className="rounded-2xl border border-slate-200/90 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="entry-store-search"
              className="text-xs font-extrabold uppercase tracking-wide text-[#00529B]"
            >
              Cari Kode / Nama Toko
            </label>
            <span className="font-mono text-[11px] text-slate-400">
              /toko/KODE
            </span>
          </div>

          <div className="relative mt-2">
            <Search
              className="pointer-events-none absolute left-3.5 top-1/2 h-4.5 w-4.5 -translate-y-1/2 text-slate-400"
              aria-hidden="true"
            />
            <input
              id="entry-store-search"
              type="text"
              value={storeQuery}
              onChange={(e) => handleStoreQueryChange(e.target.value)}
              placeholder="Ketik kode (misal: 2S77) atau nama toko..."
              autoFocus
              className="min-h-[48px] w-full rounded-xl border border-slate-300 bg-slate-50/50 py-2.5 pl-10 pr-10 text-base font-semibold text-slate-900 placeholder:text-sm placeholder:font-normal placeholder:text-slate-400 focus:border-[#00529B] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#00529B]/20"
            />
            {storeQuery && (
              <button
                type="button"
                onClick={() => handleStoreQueryChange("")}
                aria-label="Hapus pencarian toko"
                className="absolute right-2 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </div>

          {loadingStores && (
            <div className="mt-3 flex items-center gap-2 text-xs font-semibold text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin text-[#00529B]" aria-hidden="true" />
              <span>Mencari toko...</span>
            </div>
          )}

          {!loadingStores &&
            storeQuery.trim().length >= 2 &&
            storeResults.length === 0 && (
              <p className="mt-3 rounded-xl border border-dashed border-slate-200 bg-slate-50 px-3.5 py-3 text-xs text-slate-600">
                Toko <strong>&ldquo;{storeQuery.trim()}&rdquo;</strong> tidak
                ditemukan. Periksa kembali kode toko Anda.
              </p>
            )}

          {!loadingStores && storeResults.length > 0 && (
            <div className="mt-3 space-y-2">
              {storeResults.map((store) => {
                const key = `TOKO:${store.kode_toko}`;
                const isBusy = submittingKey === key;
                const directPath = buildTokoDirectPath(store.kode_toko);
                return (
                  <div
                    key={store.kode_toko}
                    className="flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50/60 p-1.5 transition hover:border-[#00529B]/60 hover:bg-blue-50/35"
                  >
                    <button
                      type="button"
                      disabled={Boolean(submittingKey)}
                      onClick={() => void enterAsToko(store, key)}
                      className="flex min-h-[52px] min-w-0 flex-1 items-center justify-between gap-2.5 rounded-lg px-2.5 py-1.5 text-left active:scale-[0.99] disabled:opacity-60"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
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
                            Masuk
                            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </>
                        )}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => copyDirectLink(key, directPath)}
                      title={`Salin link khusus ${directPath}`}
                      aria-label={`Salin link khusus toko ${store.kode_toko}`}
                      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-500 hover:border-[#00529B] hover:text-[#00529B]"
                    >
                      {copiedLinkKey === key ? (
                        <Check className="h-4 w-4 text-emerald-600" aria-hidden="true" />
                      ) : (
                        <Link2 className="h-4 w-4" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Panel Pencarian AC / AM */}
      {mode === "AC_AM" && (
        <section className="rounded-2xl border border-slate-200/90 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="entry-sup-search"
              className="text-xs font-extrabold uppercase tracking-wide text-[#107C41]"
            >
              Cari Nama AC / AM
            </label>
            <span className="font-mono text-[11px] text-slate-400">
              /ac-am/acNAMA
            </span>
          </div>

          <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-5">
            <div className="relative sm:col-span-3">
              <Search
                className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
                aria-hidden="true"
              />
              <input
                id="entry-sup-search"
                type="text"
                value={supervisorQuery}
                onChange={(e) => handleSupervisorQueryChange(e.target.value)}
                placeholder="Ketik nama AC atau AM..."
                autoFocus
                className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-slate-50/50 py-2 pl-10 pr-9 text-sm font-semibold text-slate-900 placeholder:font-normal placeholder:text-slate-400 focus:border-[#107C41] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#107C41]/20"
              />
              {supervisorQuery && (
                <button
                  type="button"
                  onClick={() => handleSupervisorQueryChange("")}
                  aria-label="Hapus pencarian nama"
                  className="absolute right-2 top-1/2 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
            </div>

            <div className="relative sm:col-span-2">
              <Building2
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
                aria-hidden="true"
              />
              <select
                value={selectedCabang}
                onChange={(e) => handleCabangChange(e.target.value)}
                aria-label="Filter Cabang"
                className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-slate-50/50 py-2 pl-9 pr-3 text-sm font-semibold text-slate-900 focus:border-[#107C41] focus:bg-white focus:outline-none"
              >
                <option value="">Semua Cabang</option>
                {branches.map((b) => (
                  <option key={b.cabang} value={b.cabang}>
                    {b.cabang}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {(
              [
                { value: "ALL", label: "Semua" },
                { value: "AC", label: "AC" },
                { value: "AM", label: "AM" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => setSupervisorRoleFilter(opt.value)}
                className={`rounded-lg border px-3 py-1 text-xs font-bold transition-colors ${
                  supervisorRoleFilter === opt.value
                    ? "border-[#107C41] bg-[#107C41] text-white"
                    : "border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {loadingSupervisors && (
            <div className="mt-3 flex items-center gap-2 text-xs font-semibold text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin text-[#107C41]" aria-hidden="true" />
              <span>Mencari nama AC / AM...</span>
            </div>
          )}

          {!loadingSupervisors &&
            (selectedCabang || supervisorQuery.trim().length >= 2) &&
            supervisorResults.length === 0 && (
              <p className="mt-3 rounded-xl border border-dashed border-slate-200 bg-slate-50 px-3.5 py-3 text-xs text-slate-600">
                Nama AC/AM tidak ditemukan. Coba kata kunci atau cabang lain.
              </p>
            )}

          {!loadingSupervisors && supervisorResults.length > 0 && (
            <div className="mt-3 space-y-2">
              {supervisorResults.map((sup) => {
                const key = `${sup.role}:${sup.cabang}:${sup.nama}`;
                const isBusy = submittingKey === key;
                const directPath = buildSupervisorDirectPath(sup.role, sup.nama);
                return (
                  <div
                    key={key}
                    className="flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50/60 p-1.5 transition hover:border-[#107C41]/60 hover:bg-emerald-50/35"
                  >
                    <button
                      type="button"
                      disabled={Boolean(submittingKey)}
                      onClick={() => void enterAsSupervisor(sup, key)}
                      className="flex min-h-[52px] min-w-0 flex-1 items-center justify-between gap-2.5 rounded-lg px-2.5 py-1.5 text-left active:scale-[0.99] disabled:opacity-60"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span
                            className={`shrink-0 rounded-md px-2 py-0.5 text-[11px] font-extrabold ${
                              sup.role === "AC"
                                ? "bg-blue-100 text-blue-800"
                                : "bg-amber-100 text-amber-800"
                            }`}
                          >
                            {sup.role}
                          </span>
                          <p className="truncate text-sm font-bold text-slate-900">
                            {sup.nama}
                          </p>
                        </div>
                        <p className="mt-0.5 truncate text-xs text-slate-500">
                          {sup.cabang} • {sup.store_count} toko
                        </p>
                      </div>

                      <span className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-[#107C41] px-3 text-xs font-bold text-white">
                        {isBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <>
                            Buka
                            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </>
                        )}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => copyDirectLink(key, directPath)}
                      title={`Salin link khusus ${directPath}`}
                      aria-label={`Salin link khusus ${sup.role} ${sup.nama}`}
                      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-500 hover:border-[#107C41] hover:text-[#107C41]"
                    >
                      {copiedLinkKey === key ? (
                        <Check className="h-4 w-4 text-emerald-600" aria-hidden="true" />
                      ) : (
                        <Link2 className="h-4 w-4" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Riwayat Terakhir Dibuka — Diperbaiki & Selalu Responsif Ditekan */}
      {recentList.length > 0 && (
        <section className="overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-xs">
          <div className="flex items-center justify-between gap-2 border-b border-slate-100 bg-slate-50/80 px-4 py-2.5">
            <div className="flex items-center gap-1.5 text-[11px] font-extrabold uppercase tracking-wider text-slate-500">
              <Clock className="h-3.5 w-3.5 text-[#00529B]" aria-hidden="true" />
              <span>Terakhir Dibuka</span>
            </div>
            <button
              type="button"
              onClick={() => {
                clearRecentSelections();
                setRecentList([]);
              }}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-bold text-slate-400 hover:bg-slate-200/60 hover:text-red-600"
            >
              <Trash2 className="h-3 w-3" aria-hidden="true" />
              <span>Bersihkan</span>
            </button>
          </div>

          <div className="divide-y divide-slate-100">
            {recentList.map((item, idx) => {
              const busyKey = `RECENT:${idx}`;
              const isBusy = submittingKey === busyKey;
              const linkKey = `RECENT_LINK:${idx}`;

              return (
                <div
                  key={`${item.type}-${item.kode_toko || item.supervisor_name}-${idx}`}
                  className="flex items-center gap-1.5 px-2.5 py-1.5 transition-colors hover:bg-slate-50"
                >
                  <button
                    type="button"
                    disabled={Boolean(submittingKey)}
                    onClick={() => handleOpenRecent(item, idx)}
                    className="flex min-h-[50px] min-w-0 flex-1 items-center justify-between gap-2.5 rounded-xl px-2 py-1.5 text-left active:bg-slate-100 disabled:opacity-60"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <div
                        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                          item.type === "TOKO"
                            ? "bg-blue-50 text-[#00529B]"
                            : "bg-emerald-50 text-[#107C41]"
                        }`}
                      >
                        {isBusy ? (
                          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                        ) : item.type === "TOKO" ? (
                          <Store className="h-4.5 w-4.5" aria-hidden="true" />
                        ) : (
                          <FileSpreadsheet className="h-4.5 w-4.5" aria-hidden="true" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <p className="truncate text-sm font-bold text-slate-900">
                          {item.label}
                        </p>
                        <p className="truncate text-xs text-slate-500">
                          {item.sublabel}
                        </p>
                      </div>
                    </div>

                    <span
                      className={`inline-flex shrink-0 items-center gap-0.5 text-xs font-bold ${
                        item.type === "TOKO" ? "text-[#00529B]" : "text-[#107C41]"
                      }`}
                    >
                      {isBusy ? "Membuka..." : "Buka"}
                      {!isBusy && <ChevronRight className="h-4 w-4" aria-hidden="true" />}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => copyDirectLink(linkKey, item.directPath)}
                    title={`Salin link khusus ${item.directPath}`}
                    aria-label={`Salin link ${item.label}`}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-[#00529B]"
                  >
                    {copiedLinkKey === linkKey ? (
                      <Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                    ) : (
                      <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={() => setRecentList(removeRecentSelection(item))}
                    title="Hapus dari riwayat"
                    aria-label={`Hapus ${item.label} dari riwayat`}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-red-50 hover:text-red-600"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
