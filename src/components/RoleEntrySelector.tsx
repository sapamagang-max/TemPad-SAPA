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
  CheckCircle2,
  Building2,
  X,
} from "lucide-react";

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

  // Ambil daftar cabang sekali saat masuk mode AC/AM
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

  // Autocomplete Toko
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

  // Autocomplete AC / AM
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
        setErrorMsg(data.error || "Gagal membuka halaman toko.");
        setSubmittingKey(null);
        return;
      }

      saveRecentSelection({
        type: "TOKO",
        label: `[${data.session.kode_toko}] ${data.session.nama_toko}`,
        sublabel: `Cabang ${data.session.cabang}`,
        kode_toko: data.session.kode_toko,
      });

      router.push(data.redirectTo || "/toko");
      router.refresh();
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
        setErrorMsg(data.error || "Gagal membuka halaman AC/AM.");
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

      router.push(data.redirectTo || "/ac-am");
      router.refresh();
    } catch {
      setErrorMsg("Tidak dapat terhubung ke server. Coba lagi.");
      setSubmittingKey(null);
    }
  }

  return (
    <div className="space-y-6">
      {/* Langkah 1: Pilih Peran */}
      <section className="rounded-xl border-2 border-zinc-900 bg-white p-5 nb-shadow">
        <p className="text-sm font-bold uppercase tracking-wide text-zinc-500">
          Langkah 1 dari 2
        </p>
        <h2 className="mt-1 text-xl font-extrabold text-zinc-900">
          Pilih Anda Masuk Sebagai Siapa:
        </h2>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => {
              setMode("TOKO");
              setErrorMsg(null);
            }}
            className={`flex items-start gap-4 rounded-xl border-2 border-zinc-900 p-5 text-left transition-all active:translate-x-[2px] active:translate-y-[2px] active:shadow-none ${
              mode === "TOKO"
                ? "bg-[#00529B] text-white nb-shadow"
                : "bg-[#FFFDF5] text-zinc-900 hover:bg-blue-50 nb-shadow-sm"
            }`}
          >
            <div
              className={`flex h-14 w-14 shrink-0 items-center justify-center rounded-xl border-2 border-zinc-900 ${
                mode === "TOKO"
                  ? "bg-[#FFD100] text-zinc-900"
                  : "bg-[#00529B] text-white"
              }`}
            >
              <Store className="h-7 w-7" />
            </div>
            <div className="flex-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-lg font-extrabold">Saya Anak Toko</span>
                {mode === "TOKO" && <CheckCircle2 className="h-5 w-5 shrink-0" />}
              </div>
              <p
                className={`mt-1 text-sm ${
                  mode === "TOKO" ? "text-blue-100" : "text-zinc-600"
                }`}
              >
                Tampilan HP praktis untuk cek order toko &amp; isi alasan
                keterlambatan dengan 1 klik.
              </p>
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              setMode("AC_AM");
              setErrorMsg(null);
            }}
            className={`flex items-start gap-4 rounded-xl border-2 border-zinc-900 p-5 text-left transition-all active:translate-x-[2px] active:translate-y-[2px] active:shadow-none ${
              mode === "AC_AM"
                ? "bg-[#FFD100] text-zinc-900 nb-shadow"
                : "bg-[#FFFDF5] text-zinc-900 hover:bg-amber-50 nb-shadow-sm"
            }`}
          >
            <div
              className={`flex h-14 w-14 shrink-0 items-center justify-center rounded-xl border-2 border-zinc-900 ${
                mode === "AC_AM"
                  ? "bg-zinc-900 text-[#FFD100]"
                  : "bg-[#FFD100] text-zinc-900"
              }`}
            >
              <Briefcase className="h-7 w-7" />
            </div>
            <div className="flex-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-lg font-extrabold">Saya AC / AM</span>
                {mode === "AC_AM" && (
                  <CheckCircle2 className="h-5 w-5 shrink-0" />
                )}
              </div>
              <p className="mt-1 text-sm text-zinc-700">
                Tampilan Laptop ala Excel untuk pantau semua toko binaan &amp;
                isi laporan pendingan secara cepat.
              </p>
            </div>
          </button>
        </div>
      </section>

      {/* Pesan Error Ramah */}
      {errorMsg && (
        <div className="rounded-xl border-2 border-zinc-900 bg-red-50 p-4 text-base font-bold text-[#E31E24] nb-shadow-sm">
          {errorMsg}
        </div>
      )}

      {/* Langkah 2A: Menu Anak Toko */}
      {mode === "TOKO" && (
        <section className="rounded-xl border-2 border-zinc-900 bg-white p-5 nb-shadow">
          <p className="text-sm font-bold uppercase tracking-wide text-[#00529B]">
            Langkah 2 dari 2 • Khusus Anak Toko
          </p>
          <h3 className="mt-1 text-xl font-extrabold text-zinc-900">
            Ketik Kode Toko atau Nama Toko Anda
          </h3>
          <p className="mt-1 text-sm text-zinc-600">
            Ketik minimal 2 huruf/angka, lalu klik langsung nama toko yang muncul di
            bawah.
          </p>

          <div className="relative mt-4">
            <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-zinc-500" />
            <input
              type="text"
              value={storeQuery}
              onChange={(e) => handleStoreQueryChange(e.target.value)}
              placeholder="Contoh: 1AJX atau Sudirman..."
              autoFocus
              className="w-full rounded-xl border-2 border-zinc-900 bg-[#FFFDF5] py-3.5 pl-12 pr-12 text-lg font-bold text-zinc-900 placeholder:font-normal placeholder:text-zinc-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#00529B]"
            />
            {storeQuery && (
              <button
                type="button"
                onClick={() => handleStoreQueryChange("")}
                aria-label="Hapus pencarian toko"
                className="absolute right-3 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-200"
              >
                <X className="h-5 w-5" />
              </button>
            )}
          </div>

          {/* Hasil Rekomendasi Toko */}
          <div className="mt-4">
            {loadingStores && (
              <div className="flex items-center gap-2 py-4 text-base font-semibold text-zinc-600">
                <Loader2 className="h-5 w-5 animate-spin text-[#00529B]" />
                <span>Mencari toko yang mirip...</span>
              </div>
            )}

            {!loadingStores && storeQuery.trim().length >= 2 && storeResults.length === 0 && (
              <div className="rounded-xl border-2 border-dashed border-zinc-400 bg-zinc-50 p-4 text-base text-zinc-700">
                Tidak ada toko yang cocok dengan{" "}
                <strong>&ldquo;{storeQuery.trim()}&rdquo;</strong>. Coba ketik kode
                toko 4 karakter atau kata kunci nama jalan/toko.
              </div>
            )}

            {!loadingStores && storeResults.length > 0 && (
              <div className="space-y-2.5">
                <p className="text-sm font-bold text-zinc-600">
                  Pilih salah satu toko di bawah ini ({storeResults.length} ditemukan):
                </p>
                {storeResults.map((store) => {
                  const isBusy = submittingKey === `TOKO:${store.kode_toko}`;
                  return (
                    <button
                      key={store.kode_toko}
                      type="button"
                      disabled={Boolean(submittingKey)}
                      onClick={() => enterAsToko(store)}
                      className="flex w-full items-center justify-between gap-3 rounded-xl border-2 border-zinc-900 bg-[#FFFDF5] p-4 text-left transition-all hover:bg-blue-50 active:translate-x-[2px] active:translate-y-[2px] disabled:opacity-60 nb-shadow-sm"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="rounded-md border-2 border-zinc-900 bg-[#00529B] px-2.5 py-0.5 text-sm font-extrabold text-white">
                            {store.kode_toko}
                          </span>
                          {store.tipe_toko && (
                            <span className="rounded-md border border-zinc-900 bg-[#FFD100] px-2 py-0.5 text-xs font-extrabold text-zinc-900">
                              {store.tipe_toko}
                            </span>
                          )}
                          <span className="truncate text-base font-extrabold text-zinc-900">
                            {store.nama_toko}
                          </span>
                        </div>
                        <p className="mt-1 text-sm text-zinc-600">
                          Cabang: <strong>{store.cabang || "-"}</strong>
                          {store.nama_ac ? ` • AC: ${store.nama_ac}` : ""}
                        </p>
                      </div>
                      <span className="flex shrink-0 items-center gap-1.5 rounded-lg border-2 border-zinc-900 bg-[#10B981] px-3.5 py-2 text-sm font-extrabold text-white">
                        {isBusy ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <>
                            Buka <ArrowRight className="h-4 w-4" />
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

      {/* Langkah 2B: Menu AC / AM */}
      {mode === "AC_AM" && (
        <section className="rounded-xl border-2 border-zinc-900 bg-white p-5 nb-shadow">
          <p className="text-sm font-bold uppercase tracking-wide text-zinc-700">
            Langkah 2 dari 2 • Khusus AC / AM
          </p>
          <h3 className="mt-1 text-xl font-extrabold text-zinc-900">
            Ketik Nama Anda (AC atau AM)
          </h3>
          <p className="mt-1 text-sm text-zinc-600">
            Ketik minimal 2 huruf nama Anda, atau pilih Cabang untuk langsung melihat
            daftar nama.
          </p>

          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="relative sm:col-span-2">
              <Search className="pointer-events-none absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-zinc-500" />
              <input
                type="text"
                value={supervisorQuery}
                onChange={(e) => handleSupervisorQueryChange(e.target.value)}
                placeholder="Ketik nama AC / AM Anda..."
                autoFocus
                className="w-full rounded-xl border-2 border-zinc-900 bg-[#FFFDF5] py-3.5 pl-12 pr-12 text-lg font-bold text-zinc-900 placeholder:font-normal placeholder:text-zinc-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#00529B]"
              />
              {supervisorQuery && (
                <button
                  type="button"
                  onClick={() => handleSupervisorQueryChange("")}
                  aria-label="Hapus pencarian nama"
                  className="absolute right-3 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-200"
                >
                  <X className="h-5 w-5" />
                </button>
              )}
            </div>

            <div>
              <label className="sr-only" htmlFor="cabang-filter">
                Filter Cabang
              </label>
              <div className="relative">
                <Building2 className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
                <select
                  id="cabang-filter"
                  value={selectedCabang}
                  onChange={(e) => handleCabangChange(e.target.value)}
                  className="w-full rounded-xl border-2 border-zinc-900 bg-[#FFFDF5] py-3.5 pl-9 pr-3 text-base font-bold text-zinc-900 focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#00529B]"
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
          </div>

          {/* Filter Cepat Jabatan AC / AM */}
          <div className="mt-3 flex flex-wrap gap-2">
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
                className={`rounded-lg border-2 border-zinc-900 px-3.5 py-1.5 text-sm font-bold transition-all ${
                  supervisorRoleFilter === opt.value
                    ? "bg-zinc-900 text-white"
                    : "bg-[#FFFDF5] text-zinc-800 hover:bg-zinc-100"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {/* Hasil Rekomendasi AC / AM */}
          <div className="mt-4">
            {loadingSupervisors && (
              <div className="flex items-center gap-2 py-4 text-base font-semibold text-zinc-600">
                <Loader2 className="h-5 w-5 animate-spin text-[#00529B]" />
                <span>Mencari nama AC / AM yang cocok...</span>
              </div>
            )}

            {!loadingSupervisors &&
              (selectedCabang || supervisorQuery.trim().length >= 2) &&
              supervisorResults.length === 0 && (
                <div className="rounded-xl border-2 border-dashed border-zinc-400 bg-zinc-50 p-4 text-base text-zinc-700">
                  Belum ditemukan nama AC/AM yang cocok. Coba ketik sebagian nama
                  saja atau pilih Cabang lain.
                </div>
              )}

            {!loadingSupervisors && supervisorResults.length > 0 && (
              <div className="space-y-2.5">
                <p className="text-sm font-bold text-zinc-600">
                  Klik nama Anda untuk membuka daftar toko binaan ({supervisorResults.length} ditemukan):
                </p>
                {supervisorResults.map((sup) => {
                  const key = `${sup.role}:${sup.cabang}:${sup.nama}`;
                  const isBusy = submittingKey === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      disabled={Boolean(submittingKey)}
                      onClick={() => enterAsSupervisor(sup)}
                      className="flex w-full items-center justify-between gap-3 rounded-xl border-2 border-zinc-900 bg-[#FFFDF5] p-4 text-left transition-all hover:bg-amber-50 active:translate-x-[2px] active:translate-y-[2px] disabled:opacity-60 nb-shadow-sm"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={`rounded-md border-2 border-zinc-900 px-2.5 py-0.5 text-sm font-extrabold ${
                              sup.role === "AC"
                                ? "bg-[#00529B] text-white"
                                : "bg-[#FFD100] text-zinc-900"
                            }`}
                          >
                            {sup.role}
                          </span>
                          <span className="truncate text-base font-extrabold text-zinc-900">
                            {sup.nama}
                          </span>
                        </div>
                        <p className="mt-1 text-sm text-zinc-600">
                          Cabang: <strong>{sup.cabang}</strong> • Memegang{" "}
                          <strong>{sup.store_count} toko</strong>
                        </p>
                      </div>
                      <span className="flex shrink-0 items-center gap-1.5 rounded-lg border-2 border-zinc-900 bg-[#10B981] px-3.5 py-2 text-sm font-extrabold text-white">
                        {isBusy ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <>
                            Buka <ArrowRight className="h-4 w-4" />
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

      {/* Akses Cepat Terakhir Dibuka */}
      {recentList.length > 0 && (
        <section className="rounded-xl border-2 border-zinc-900 bg-white p-5 nb-shadow-sm">
          <div className="flex items-center gap-2 text-sm font-extrabold uppercase tracking-wide text-zinc-600">
            <Clock className="h-4 w-4" />
            <span>Terakhir Dibuka di Perangkat Ini (Klik Langsung)</span>
          </div>
          <div className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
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
                className="flex items-center justify-between gap-2 rounded-xl border-2 border-zinc-900 bg-[#FFFDF5] px-4 py-3 text-left hover:bg-zinc-100 disabled:opacity-60"
              >
                <div className="min-w-0">
                  <p className="truncate text-base font-extrabold text-zinc-900">
                    {item.label}
                  </p>
                  <p className="truncate text-xs font-medium text-zinc-600">
                    {item.sublabel}
                  </p>
                </div>
                <ArrowRight className="h-5 w-5 shrink-0 text-[#00529B]" />
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
