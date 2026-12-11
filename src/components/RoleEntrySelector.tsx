"use client";

import { useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Store,
  Briefcase,
  Search,
  ArrowRight,
  Clock,
  Loader2,
  Building2,
  X,
  ChevronRight,
} from "lucide-react";
import { clearDeviceCacheByPrefix } from "@/lib/device-cache";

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

interface RecentSelection {
  type: "TOKO" | "AC" | "AM";
  label: string;
  sublabel: string;
  kode_toko?: string;
  cabang?: string;
  supervisor_name?: string;
}

const RECENT_STORAGE_KEY = "tempad_sapa_recent_entries";

function readRecentSelections(): RecentSelection[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, 4) : [];
  } catch {
    return [];
  }
}

function saveRecentSelection(item: RecentSelection) {
  if (typeof window === "undefined") return;
  try {
    const existing = readRecentSelections().filter(
      (x) =>
        !(
          x.type === item.type &&
          x.kode_toko === item.kode_toko &&
          x.supervisor_name === item.supervisor_name &&
          x.cabang === item.cabang
        )
    );
    window.localStorage.setItem(
      RECENT_STORAGE_KEY,
      JSON.stringify([item, ...existing].slice(0, 4))
    );
  } catch {
    // Abaikan jika storage diblokir browser
  }
}

export function RoleEntrySelector() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const prefillToko = searchParams.get("toko")?.trim().toUpperCase() || "";
  const isGantiMode = searchParams.get("ganti") === "1";

  const [mode, setMode] = useState<SelectedRoleMode>(
    prefillToko ? "TOKO" : null
  );
  const [recentList, setRecentList] = useState<RecentSelection[]>([]);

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
  const [supervisorQuery, setSupervisorQuery] = useState("");
  const [supervisorResults, setSupervisorResults] = useState<
    SupervisorSuggestion[]
  >([]);
  const [loadingSupervisors, setLoadingSupervisors] = useState(false);

  const [submittingKey, setSubmittingKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    const id = setTimeout(() => {
      setRecentList(readRecentSelections());
    }, 0);
    return () => clearTimeout(id);
  }, []);

  // Auto-redirect jika sesi masih aktif (pengganti proxy.ts di mode static export)
  useEffect(() => {
    if (isGantiMode || prefillToko) return;
    let cancelled = false;
    fetch("/api/auth/me", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data?.ok || !data.session) return;
        router.replace(data.session.role === "TOKO" ? "/toko" : "/ac-am");
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isGantiMode, prefillToko, router]);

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
    }, 220);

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
    }, 220);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [mode, supervisorQuery, selectedCabang, supervisorRoleFilter]);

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

  async function enterAsToko(store: {
    kode_toko: string;
    nama_toko?: string;
    cabang?: string | null;
  }) {
    setSubmittingKey(`TOKO:${store.kode_toko}`);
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
        setErrorMsg(data.error || "Gagal membuka sheet toko.");
        setSubmittingKey(null);
        return;
      }

      saveRecentSelection({
        type: "TOKO",
        label: `[${data.session.kode_toko}] ${data.session.nama_toko}`,
        sublabel: `Cabang ${data.session.cabang}`,
        kode_toko: data.session.kode_toko,
      });

      clearDeviceCacheByPrefix("tempad:me");
      router.push(data.redirectTo || "/toko");
    } catch {
      setErrorMsg("Tidak dapat terhubung ke server. Coba lagi.");
      setSubmittingKey(null);
    }
  }

  async function enterAsSupervisor(item: {
    role: "AC" | "AM";
    cabang: string;
    nama: string;
    store_count?: number;
  }) {
    setSubmittingKey(`${item.role}:${item.cabang}:${item.nama}`);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/auth/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          role: item.role,
          cabang: item.cabang,
          supervisor_name: item.nama,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setErrorMsg(data.error || "Gagal membuka sheet AC/AM.");
        setSubmittingKey(null);
        return;
      }

      saveRecentSelection({
        type: item.role,
        label: `${item.role} • ${data.session.supervisor_name}`,
        sublabel: `Cabang ${data.session.cabang}${item.store_count ? ` (${item.store_count} toko)` : ""}`,
        cabang: data.session.cabang,
        supervisor_name: data.session.supervisor_name,
      });

      clearDeviceCacheByPrefix("tempad:me");
      router.push(data.redirectTo || "/ac-am");
      router.refresh();
    } catch {
      setErrorMsg("Tidak dapat terhubung ke server. Coba lagi.");
      setSubmittingKey(null);
    }
  }

  return (
    <div className="space-y-4">
      {/* Langkah 1: Pilih Peran */}
      <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
        <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
          Langkah 1 dari 2
        </p>
        <h2 className="mt-0.5 text-base font-extrabold text-slate-900 sm:text-lg">
          Anda Masuk Sebagai Siapa?
        </h2>

        <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => {
              setMode("TOKO");
              setErrorMsg(null);
            }}
            className={`flex min-h-[68px] items-center gap-3 rounded-xl border p-3.5 text-left transition-all active:scale-[0.99] ${
              mode === "TOKO"
                ? "border-[#00529B] bg-blue-50/70 ring-2 ring-[#00529B]"
                : "border-slate-200 bg-slate-50/60 hover:border-slate-300 hover:bg-slate-50"
            }`}
          >
            <div
              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl ${
                mode === "TOKO"
                  ? "bg-[#00529B] text-white"
                  : "bg-blue-100 text-[#00529B]"
              }`}
            >
              <Store className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-extrabold text-slate-900 sm:text-base">
                Saya Anak Toko
              </p>
              <p className="mt-0.5 text-xs text-slate-500">
                Lapor pendingan toko cepat lewat HP.
              </p>
            </div>
            <ChevronRight
              className={`h-5 w-5 shrink-0 ${
                mode === "TOKO" ? "text-[#00529B]" : "text-slate-400"
              }`}
            />
          </button>

          <button
            type="button"
            onClick={() => {
              setMode("AC_AM");
              setErrorMsg(null);
            }}
            className={`flex min-h-[68px] items-center gap-3 rounded-xl border p-3.5 text-left transition-all active:scale-[0.99] ${
              mode === "AC_AM"
                ? "border-[#107C41] bg-emerald-50/70 ring-2 ring-[#107C41]"
                : "border-slate-200 bg-slate-50/60 hover:border-slate-300 hover:bg-slate-50"
            }`}
          >
            <div
              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl ${
                mode === "AC_AM"
                  ? "bg-[#107C41] text-white"
                  : "bg-emerald-100 text-[#107C41]"
              }`}
            >
              <Briefcase className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-extrabold text-slate-900 sm:text-base">
                Saya AC / AM
              </p>
              <p className="mt-0.5 text-xs text-slate-500">
                Pantau &amp; isi seluruh toko binaan.
              </p>
            </div>
            <ChevronRight
              className={`h-5 w-5 shrink-0 ${
                mode === "AC_AM" ? "text-[#107C41]" : "text-slate-400"
              }`}
            />
          </button>
        </div>
      </section>

      {errorMsg && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs font-semibold text-red-700 sm:text-sm">
          {errorMsg}
        </div>
      )}

      {/* Langkah 2A: Pencarian Toko Touch-Friendly (Khusus HP Anak Toko) */}
      {mode === "TOKO" && (
        <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
          <p className="text-[11px] font-bold uppercase tracking-wider text-[#00529B]">
            Langkah 2 dari 2
          </p>
          <h3 className="mt-0.5 text-base font-extrabold text-slate-900">
            Cari Kode atau Nama Toko Anda
          </h3>

          <div className="mt-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4.5 w-4.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={storeQuery}
                onChange={(e) => handleStoreQueryChange(e.target.value)}
                placeholder="Ketik kode (misal: 1AJX) atau nama toko..."
                autoFocus
                className="min-h-[48px] w-full rounded-xl border border-slate-300 bg-white py-2.5 pl-10 pr-10 text-base font-semibold text-slate-900 placeholder:text-sm placeholder:font-normal placeholder:text-slate-400 focus:border-[#00529B] focus:outline-none focus:ring-2 focus:ring-[#00529B]/20"
              />
              {storeQuery && (
                <button
                  type="button"
                  onClick={() => handleStoreQueryChange("")}
                  aria-label="Hapus pencarian toko"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>

            {loadingStores && (
              <div className="mt-3 flex items-center gap-2 text-xs font-semibold text-slate-500">
                <Loader2 className="h-4 w-4 animate-spin text-[#00529B]" />
                <span>Mencari toko...</span>
              </div>
            )}

            {!loadingStores &&
              storeQuery.trim().length >= 2 &&
              storeResults.length === 0 && (
                <p className="mt-3 rounded-xl border border-dashed border-slate-200 bg-slate-50 px-3.5 py-3 text-xs text-slate-600">
                  Toko dengan kata kunci{" "}
                  <strong>&ldquo;{storeQuery.trim()}&rdquo;</strong> tidak
                  ditemukan. Cek kembali kode 4 karakter toko Anda.
                </p>
              )}

            {!loadingStores && storeResults.length > 0 && (
              <div className="mt-3 space-y-2">
                {storeResults.map((store) => {
                  const isBusy = submittingKey === `TOKO:${store.kode_toko}`;
                  return (
                    <button
                      key={store.kode_toko}
                      type="button"
                      disabled={Boolean(submittingKey)}
                      onClick={() => enterAsToko(store)}
                      className="flex min-h-[60px] w-full items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-3 text-left transition hover:border-[#00529B] hover:bg-blue-50/50 active:scale-[0.99] disabled:opacity-60"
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
                        <p className="mt-1 truncate text-xs text-slate-500">
                          {store.cabang || "-"}
                          {store.nama_ac ? ` • AC: ${store.nama_ac}` : ""}
                        </p>
                      </div>

                      <span className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[#00529B] px-3 py-1.5 text-xs font-bold text-white">
                        {isBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <>
                            Buka
                            <ArrowRight className="h-3.5 w-3.5" />
                          </>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Langkah 2B: Pencarian AC / AM (Responsif HP & Desktop) */}
      {mode === "AC_AM" && (
        <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
          <p className="text-[11px] font-bold uppercase tracking-wider text-[#107C41]">
            Langkah 2 dari 2
          </p>
          <h3 className="mt-0.5 text-base font-extrabold text-slate-900">
            Cari Nama AC / AM Anda
          </h3>

          <div className="mt-3">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <div className="relative sm:col-span-2">
                <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={supervisorQuery}
                  onChange={(e) => handleSupervisorQueryChange(e.target.value)}
                  placeholder="Ketik nama AC / AM Anda..."
                  autoFocus
                  className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white py-2 pl-10 pr-9 text-sm font-semibold text-slate-900 placeholder:font-normal placeholder:text-slate-400 focus:border-[#107C41] focus:outline-none focus:ring-2 focus:ring-[#107C41]/20"
                />
                {supervisorQuery && (
                  <button
                    type="button"
                    onClick={() => handleSupervisorQueryChange("")}
                    aria-label="Hapus pencarian nama"
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-slate-400 hover:bg-slate-100"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>

              <div className="relative">
                <Building2 className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <select
                  value={selectedCabang}
                  onChange={(e) => handleCabangChange(e.target.value)}
                  aria-label="Filter Cabang"
                  className="min-h-[44px] w-full rounded-xl border border-slate-300 bg-white py-2 pl-9 pr-3 text-sm font-semibold text-slate-900 focus:border-[#107C41] focus:outline-none"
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
                  { value: "ALL", label: "Semua (AC & AM)" },
                  { value: "AC", label: "Hanya AC" },
                  { value: "AM", label: "Hanya AM" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setSupervisorRoleFilter(opt.value)}
                  className={`rounded-lg border px-3 py-1.5 text-xs font-bold transition-colors ${
                    supervisorRoleFilter === opt.value
                      ? "border-[#107C41] bg-[#107C41] text-white"
                      : "border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {loadingSupervisors && (
              <div className="mt-3 flex items-center gap-2 text-xs font-semibold text-slate-500">
                <Loader2 className="h-4 w-4 animate-spin text-[#107C41]" />
                <span>Mencari nama AC / AM...</span>
              </div>
            )}

            {!loadingSupervisors &&
              (selectedCabang || supervisorQuery.trim().length >= 2) &&
              supervisorResults.length === 0 && (
                <p className="mt-3 rounded-xl border border-dashed border-slate-200 bg-slate-50 px-3.5 py-3 text-xs text-slate-600">
                  Belum ditemukan nama AC/AM yang cocok. Coba ketik sebagian
                  nama atau pilih Cabang lain.
                </p>
              )}

            {!loadingSupervisors && supervisorResults.length > 0 && (
              <div className="mt-3 space-y-2">
                {supervisorResults.map((sup) => {
                  const key = `${sup.role}:${sup.cabang}:${sup.nama}`;
                  const isBusy = submittingKey === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      disabled={Boolean(submittingKey)}
                      onClick={() => enterAsSupervisor(sup)}
                      className="flex min-h-[60px] w-full items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-3 text-left transition hover:border-[#107C41] hover:bg-emerald-50/50 active:scale-[0.99] disabled:opacity-60"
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
                        <p className="mt-1 truncate text-xs text-slate-500">
                          {sup.cabang} • {sup.store_count} toko binaan
                        </p>
                      </div>

                      <span className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[#107C41] px-3 py-1.5 text-xs font-bold text-white">
                        {isBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <>
                            Buka
                            <ArrowRight className="h-3.5 w-3.5" />
                          </>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Terakhir Dibuka */}
      {recentList.length > 0 && (
        <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
          <div className="flex items-center gap-2 border-b border-slate-100 bg-slate-50 px-4 py-2.5 text-[11px] font-extrabold uppercase tracking-wider text-slate-500">
            <Clock className="h-3.5 w-3.5 text-[#00529B]" />
            <span>Akses Cepat (Terakhir Dibuka)</span>
          </div>
          <div className="divide-y divide-slate-100">
            {recentList.map((item, idx) => (
              <button
                key={`${item.type}-${item.kode_toko || item.supervisor_name}-${idx}`}
                type="button"
                disabled={Boolean(submittingKey)}
                onClick={() => {
                  if (item.type === "TOKO" && item.kode_toko) {
                    enterAsToko({ kode_toko: item.kode_toko });
                  } else if (
                    (item.type === "AC" || item.type === "AM") &&
                    item.cabang &&
                    item.supervisor_name
                  ) {
                    enterAsSupervisor({
                      role: item.type,
                      cabang: item.cabang,
                      nama: item.supervisor_name,
                    });
                  }
                }}
                className="flex min-h-[54px] w-full items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-blue-50/50 active:bg-blue-50 disabled:opacity-60"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div
                    className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
                      item.type === "TOKO"
                        ? "bg-blue-50 text-[#00529B]"
                        : "bg-emerald-50 text-[#107C41]"
                    }`}
                  >
                    {item.type === "TOKO" ? (
                      <Store className="h-4.5 w-4.5" />
                    ) : (
                      <Briefcase className="h-4.5 w-4.5" />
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
                <span className="inline-flex shrink-0 items-center gap-0.5 text-xs font-bold text-[#00529B]">
                  Buka
                  <ChevronRight className="h-4 w-4" />
                </span>
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
