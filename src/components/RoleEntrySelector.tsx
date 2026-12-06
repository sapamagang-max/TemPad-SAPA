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
  FileSpreadsheet,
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

      router.push(data.redirectTo || "/ac-am");
      router.refresh();
    } catch {
      setErrorMsg("Tidak dapat terhubung ke server. Coba lagi.");
      setSubmittingKey(null);
    }
  }

  return (
    <div className="space-y-4">
      {/* Langkah 1: Pilih Sheet Peran (Mirip Tab Workbook Excel) */}
      <section className="overflow-hidden rounded-lg border border-slate-300 bg-white shadow-sm">
        <div className="border-b border-slate-200 bg-slate-50 px-4 py-3">
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
            <FileSpreadsheet className="h-4 w-4 text-[#107C41]" />
            <span>Langkah 1 — Pilih Sheet Kerja Anda</span>
          </div>
          <h2 className="mt-0.5 text-lg font-bold text-slate-900">
            Anda Masuk Sebagai Siapa?
          </h2>
        </div>

        <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => {
              setMode("TOKO");
              setErrorMsg(null);
            }}
            className={`flex items-center gap-3.5 rounded-lg border p-4 text-left transition-all ${
              mode === "TOKO"
                ? "border-[#107C41] bg-emerald-50 ring-2 ring-[#107C41]"
                : "border-slate-300 bg-white hover:border-slate-400 hover:bg-slate-50"
            }`}
          >
            <div
              className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-lg ${
                mode === "TOKO"
                  ? "bg-[#107C41] text-white"
                  : "bg-emerald-100 text-[#107C41]"
              }`}
            >
              <Store className="h-6 w-6" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-base font-bold text-slate-900">
                Saya Anak Toko
              </p>
              <p className="mt-0.5 text-xs text-slate-600">
                Buka daftar order toko di HP &amp; pilih alasan keterlambatan.
              </p>
            </div>
            <ArrowRight
              className={`h-5 w-5 shrink-0 ${
                mode === "TOKO" ? "text-[#107C41]" : "text-slate-400"
              }`}
            />
          </button>

          <button
            type="button"
            onClick={() => {
              setMode("AC_AM");
              setErrorMsg(null);
            }}
            className={`flex items-center gap-3.5 rounded-lg border p-4 text-left transition-all ${
              mode === "AC_AM"
                ? "border-[#1A73E8] bg-blue-50 ring-2 ring-[#1A73E8]"
                : "border-slate-300 bg-white hover:border-slate-400 hover:bg-slate-50"
            }`}
          >
            <div
              className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-lg ${
                mode === "AC_AM"
                  ? "bg-[#1A73E8] text-white"
                  : "bg-blue-100 text-[#1A73E8]"
              }`}
            >
              <Briefcase className="h-6 w-6" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-base font-bold text-slate-900">Saya AC / AM</p>
              <p className="mt-0.5 text-xs text-slate-600">
                Buka Spreadsheet laptop untuk seluruh toko yang Anda pegang.
              </p>
            </div>
            <ArrowRight
              className={`h-5 w-5 shrink-0 ${
                mode === "AC_AM" ? "text-[#1A73E8]" : "text-slate-400"
              }`}
            />
          </button>
        </div>
      </section>

      {errorMsg && (
        <div className="rounded-lg border border-red-300 bg-red-50 px-4 py-3 text-sm font-semibold text-red-700">
          {errorMsg}
        </div>
      )}

      {/* Langkah 2A: Pencarian Toko ala Tabel Spreadsheet */}
      {mode === "TOKO" && (
        <section className="overflow-hidden rounded-lg border border-slate-300 bg-white shadow-sm">
          <div className="border-b border-slate-200 bg-slate-50 px-4 py-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-[#107C41]">
              Langkah 2 — Cari Sheet Toko Anda
            </p>
            <h3 className="mt-0.5 text-base font-bold text-slate-900">
              Ketik Kode Toko atau Nama Toko
            </h3>
          </div>

          <div className="p-4">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3.5 top-1/2 h-5 w-5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={storeQuery}
                onChange={(e) => handleStoreQueryChange(e.target.value)}
                placeholder="Contoh: 1AJX atau Sudirman..."
                autoFocus
                className="w-full rounded-lg border border-slate-300 bg-white py-3 pl-11 pr-10 text-base font-semibold text-slate-900 placeholder:font-normal placeholder:text-slate-400 focus:border-[#107C41] focus:outline-none focus:ring-2 focus:ring-[#107C41]/20"
              />
              {storeQuery && (
                <button
                  type="button"
                  onClick={() => handleStoreQueryChange("")}
                  aria-label="Hapus pencarian toko"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>

            {loadingStores && (
              <div className="mt-3 flex items-center gap-2 text-sm font-medium text-slate-600">
                <Loader2 className="h-4 w-4 animate-spin text-[#107C41]" />
                <span>Mencari toko yang cocok...</span>
              </div>
            )}

            {!loadingStores &&
              storeQuery.trim().length >= 2 &&
              storeResults.length === 0 && (
                <p className="mt-3 rounded-lg border border-dashed border-slate-300 bg-slate-50 px-4 py-3 text-sm text-slate-600">
                  Tidak ada toko yang cocok dengan{" "}
                  <strong>&ldquo;{storeQuery.trim()}&rdquo;</strong>. Coba
                  ketik kode toko 4 karakter atau sebagian nama toko.
                </p>
              )}

            {!loadingStores && storeResults.length > 0 && (
              <div className="mt-4 overflow-x-auto rounded-lg border border-slate-300">
                <table className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-slate-300 bg-slate-100 text-xs font-bold uppercase text-slate-600">
                      <th className="w-10 border-r border-slate-300 px-2.5 py-2 text-center">
                        #
                      </th>
                      <th className="border-r border-slate-300 px-3 py-2">
                        Kode Toko
                      </th>
                      <th className="border-r border-slate-300 px-3 py-2">
                        Nama Toko
                      </th>
                      <th className="hidden border-r border-slate-300 px-3 py-2 sm:table-cell">
                        Cabang / AC
                      </th>
                      <th className="w-24 px-3 py-2 text-center">Aksi</th>
                    </tr>
                  </thead>
                  <tbody>
                    {storeResults.map((store, idx) => {
                      const isBusy =
                        submittingKey === `TOKO:${store.kode_toko}`;
                      return (
                        <tr
                          key={store.kode_toko}
                          onClick={() => enterAsToko(store)}
                          className="cursor-pointer border-b border-slate-200 last:border-b-0 hover:bg-emerald-50/70"
                        >
                          <td className="border-r border-slate-200 bg-slate-50 px-2.5 py-2.5 text-center text-xs font-semibold text-slate-500">
                            {idx + 1}
                          </td>
                          <td className="border-r border-slate-200 px-3 py-2.5 font-mono font-bold text-[#107C41]">
                            {store.kode_toko}
                          </td>
                          <td className="border-r border-slate-200 px-3 py-2.5 font-semibold text-slate-900">
                            {store.nama_toko}
                            <p className="mt-0.5 text-xs font-normal text-slate-500 sm:hidden">
                              {store.cabang || "-"}
                              {store.nama_ac ? ` • AC: ${store.nama_ac}` : ""}
                            </p>
                          </td>
                          <td className="hidden border-r border-slate-200 px-3 py-2.5 text-xs text-slate-600 sm:table-cell">
                            {store.cabang || "-"}
                            {store.nama_ac ? ` • AC: ${store.nama_ac}` : ""}
                          </td>
                          <td className="px-2.5 py-2 text-center">
                            <span className="inline-flex items-center gap-1 rounded bg-[#107C41] px-2.5 py-1 text-xs font-semibold text-white">
                              {isBusy ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <>
                                  Buka <ArrowRight className="h-3.5 w-3.5" />
                                </>
                              )}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Langkah 2B: Pencarian AC / AM ala Tabel Spreadsheet */}
      {mode === "AC_AM" && (
        <section className="overflow-hidden rounded-lg border border-slate-300 bg-white shadow-sm">
          <div className="border-b border-slate-200 bg-slate-50 px-4 py-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-[#1A73E8]">
              Langkah 2 — Cari Nama AC / AM Anda
            </p>
            <h3 className="mt-0.5 text-base font-bold text-slate-900">
              Ketik Nama Anda atau Filter Cabang
            </h3>
          </div>

          <div className="p-4">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <div className="relative sm:col-span-2">
                <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={supervisorQuery}
                  onChange={(e) => handleSupervisorQueryChange(e.target.value)}
                  placeholder="Ketik nama AC / AM Anda..."
                  autoFocus
                  className="w-full rounded-lg border border-slate-300 bg-white py-2.5 pl-10 pr-9 text-sm font-semibold text-slate-900 placeholder:font-normal placeholder:text-slate-400 focus:border-[#1A73E8] focus:outline-none focus:ring-2 focus:ring-[#1A73E8]/20"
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
                  className="w-full rounded-lg border border-slate-300 bg-white py-2.5 pl-9 pr-3 text-sm font-semibold text-slate-900 focus:border-[#1A73E8] focus:outline-none"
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
                  className={`rounded-md border px-3 py-1 text-xs font-semibold transition-colors ${
                    supervisorRoleFilter === opt.value
                      ? "border-[#1A73E8] bg-[#1A73E8] text-white"
                      : "border-slate-300 bg-slate-50 text-slate-700 hover:bg-slate-100"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {loadingSupervisors && (
              <div className="mt-3 flex items-center gap-2 text-sm font-medium text-slate-600">
                <Loader2 className="h-4 w-4 animate-spin text-[#1A73E8]" />
                <span>Mencari nama AC / AM...</span>
              </div>
            )}

            {!loadingSupervisors &&
              (selectedCabang || supervisorQuery.trim().length >= 2) &&
              supervisorResults.length === 0 && (
                <p className="mt-3 rounded-lg border border-dashed border-slate-300 bg-slate-50 px-4 py-3 text-sm text-slate-600">
                  Belum ditemukan nama AC/AM yang cocok. Coba ketik sebagian
                  nama atau pilih Cabang lain.
                </p>
              )}

            {!loadingSupervisors && supervisorResults.length > 0 && (
              <div className="mt-4 overflow-x-auto rounded-lg border border-slate-300">
                <table className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-slate-300 bg-slate-100 text-xs font-bold uppercase text-slate-600">
                      <th className="w-10 border-r border-slate-300 px-2.5 py-2 text-center">
                        #
                      </th>
                      <th className="w-20 border-r border-slate-300 px-3 py-2 text-center">
                        Jabatan
                      </th>
                      <th className="border-r border-slate-300 px-3 py-2">
                        Nama AC / AM
                      </th>
                      <th className="border-r border-slate-300 px-3 py-2">
                        Cabang
                      </th>
                      <th className="w-24 border-r border-slate-300 px-3 py-2 text-center">
                        Toko
                      </th>
                      <th className="w-24 px-3 py-2 text-center">Aksi</th>
                    </tr>
                  </thead>
                  <tbody>
                    {supervisorResults.map((sup, idx) => {
                      const key = `${sup.role}:${sup.cabang}:${sup.nama}`;
                      const isBusy = submittingKey === key;
                      return (
                        <tr
                          key={key}
                          onClick={() => enterAsSupervisor(sup)}
                          className="cursor-pointer border-b border-slate-200 last:border-b-0 hover:bg-blue-50/70"
                        >
                          <td className="border-r border-slate-200 bg-slate-50 px-2.5 py-2.5 text-center text-xs font-semibold text-slate-500">
                            {idx + 1}
                          </td>
                          <td className="border-r border-slate-200 px-3 py-2.5 text-center">
                            <span
                              className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-bold ${
                                sup.role === "AC"
                                  ? "bg-blue-100 text-blue-800"
                                  : "bg-amber-100 text-amber-800"
                              }`}
                            >
                              {sup.role}
                            </span>
                          </td>
                          <td className="border-r border-slate-200 px-3 py-2.5 font-semibold text-slate-900">
                            {sup.nama}
                          </td>
                          <td className="border-r border-slate-200 px-3 py-2.5 text-xs text-slate-600">
                            {sup.cabang}
                          </td>
                          <td className="border-r border-slate-200 px-3 py-2.5 text-center font-semibold text-slate-700">
                            {sup.store_count}
                          </td>
                          <td className="px-2.5 py-2 text-center">
                            <span className="inline-flex items-center gap-1 rounded bg-[#107C41] px-2.5 py-1 text-xs font-semibold text-white">
                              {isBusy ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <>
                                  Buka <ArrowRight className="h-3.5 w-3.5" />
                                </>
                              )}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Terakhir Dibuka (Recent Workbooks) */}
      {recentList.length > 0 && (
        <section className="overflow-hidden rounded-lg border border-slate-300 bg-white shadow-sm">
          <div className="flex items-center gap-2 border-b border-slate-200 bg-slate-50 px-4 py-2.5 text-xs font-bold uppercase tracking-wide text-slate-600">
            <Clock className="h-4 w-4 text-[#107C41]" />
            <span>File Terakhir Dibuka (Klik Langsung)</span>
          </div>
          <div className="divide-y divide-slate-200">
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
                className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-emerald-50/60 disabled:opacity-60"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <FileSpreadsheet className="h-5 w-5 shrink-0 text-[#107C41]" />
                  <div className="min-w-0">
                    <p className="truncate text-sm font-bold text-slate-900">
                      {item.label}
                    </p>
                    <p className="truncate text-xs text-slate-500">
                      {item.sublabel}
                    </p>
                  </div>
                </div>
                <span className="shrink-0 text-xs font-semibold text-[#107C41]">
                  Buka →
                </span>
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
