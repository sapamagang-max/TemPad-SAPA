"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  Building2,
  Calendar,
  CheckCircle2,
  ChevronRight,
  Clock,
  Eye,
  EyeOff,
  Loader2,
  RefreshCw,
  Search,
  Store,
} from "lucide-react";
import { CorpDomainGate, CorpTopHeader } from "@/components/CorpDomainGate";

export type HierarchyLevel = "nasional" | "region" | "cabang" | "ac";

interface HierarchySummary {
  total: number;
  pending: number;
  done: number;
  completionPct: number;
  dsTotal: number;
  dsPending: number;
  regTotal: number;
  regPending: number;
  daySlaPending: number;
  over12hPending: number;
  activeAcCount: number;
  neverOpenedAcCount: number;
}

interface HierarchyPayload {
  ok: boolean;
  level: HierarchyLevel;
  tanggal: string;
  isFallbackDate: boolean;
  scope: {
    region?: string | null;
    cabang?: string | null;
    ac?: string | null;
    tipe: string;
  };
  summary: HierarchySummary;
  items: Array<Record<string, unknown>>;
}

interface CorpHierarchyWorkspaceProps {
  level: HierarchyLevel;
  region?: string | null;
  cabang?: string | null;
  ac?: string | null;
}

export function CorpHierarchyWorkspace({
  level,
  region,
  cabang,
  ac,
}: CorpHierarchyWorkspaceProps) {
  const router = useRouter();
  const [tanggal, setTanggal] = useState("");
  const [tipe, setTipe] = useState<"ALL" | "DS" | "REG">("ALL");
  const [search, setSearch] = useState("");
  const [data, setData] = useState<HierarchyPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const effectiveLevel: HierarchyLevel =
    level === "cabang" && ac ? "ac" : level;

  const fetchHierarchy = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const params = new URLSearchParams();
      params.set("level", effectiveLevel);
      if (tanggal) params.set("tanggal", tanggal);
      if (region) params.set("region", region);
      if (cabang) params.set("cabang", cabang);
      if (ac) params.set("ac", ac);
      if (tipe !== "ALL") params.set("tipe", tipe);
      if (search.trim()) params.set("q", search.trim());

      const res = await fetch(`/api/corp/hierarchy?${params.toString()}`, {
        cache: "no-store",
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        throw new Error(json.error || "Gagal memuat data hierarki wilayah.");
      }
      setData(json as HierarchyPayload);
      if (!tanggal && json.tanggal) {
        setTanggal(json.tanggal);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Gagal memuat data.");
    } finally {
      setLoading(false);
    }
  }, [effectiveLevel, tanggal, region, cabang, ac, tipe, search]);

  useEffect(() => {
    void fetchHierarchy();
  }, [fetchHierarchy]);

  const resolvedRegion = region || data?.scope?.region || null;
  const titleMap: Record<HierarchyLevel, string> = {
    nasional: "TemPad-SAPA • Pantauan Nasional",
    region: `TemPad-SAPA • ${resolvedRegion || "Region"}`,
    cabang: `TemPad-SAPA • ${cabang || "Cabang"}`,
    ac: `TemPad-SAPA • Detail AC ${ac || ""}`,
  };
  const subtitleMap: Record<HierarchyLevel, string> = {
    nasional: "Klik salah satu Region untuk drill-down ke daftar Cabang",
    region: "Klik salah satu Cabang untuk melihat daftar AC & aktivitas TemPad",
    cabang: "Klik salah satu AC untuk melihat rincian Toko & Pesanan (Read-Only)",
    ac: "Daftar rincian pesanan & status respon di bawah supervisi AC terkait",
  };

  return (
    <CorpDomainGate>
      {({ user, onLogout }) => (
        <div className="flex min-h-dvh flex-col bg-slate-50 text-slate-900">
          <CorpTopHeader
            user={user}
            onLogout={onLogout}
            title={titleMap[effectiveLevel]}
            subtitle={subtitleMap[effectiveLevel]}
          />

          <main className="mx-auto w-full max-w-7xl flex-1 space-y-4 px-4 py-5 sm:px-6 lg:px-8">
            {/* Breadcrumb Navigasi */}
            <nav
              aria-label="Breadcrumb"
              className="flex flex-wrap items-center gap-1.5 text-xs font-bold text-slate-600"
            >
              <Link
                href="/nasional/"
                className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 ${
                  effectiveLevel === "nasional"
                    ? "bg-[#00529B] text-white"
                    : "bg-white text-[#00529B] ring-1 ring-slate-200 hover:bg-blue-50"
                }`}
              >
                <Building2 className="h-3.5 w-3.5" />
                Nasional
              </Link>

              {resolvedRegion && (
                <>
                  <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                  <Link
                    href={`/region/?r=${encodeURIComponent(resolvedRegion)}`}
                    className={`rounded-lg px-2 py-1 ${
                      effectiveLevel === "region"
                        ? "bg-[#00529B] text-white"
                        : "bg-white text-[#00529B] ring-1 ring-slate-200 hover:bg-blue-50"
                    }`}
                  >
                    {resolvedRegion}
                  </Link>
                </>
              )}

              {cabang && (
                <>
                  <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                  <Link
                    href={`/cabang/?c=${encodeURIComponent(cabang)}${
                      resolvedRegion ? `&r=${encodeURIComponent(resolvedRegion)}` : ""
                    }`}
                    className={`rounded-lg px-2 py-1 ${
                      effectiveLevel === "cabang"
                        ? "bg-[#00529B] text-white"
                        : "bg-white text-[#00529B] ring-1 ring-slate-200 hover:bg-blue-50"
                    }`}
                  >
                    {cabang}
                  </Link>
                </>
              )}

              {ac && (
                <>
                  <ChevronRight className="h-3.5 w-3.5 text-slate-400" />
                  <span className="rounded-lg bg-[#00529B] px-2 py-1 text-white">
                    AC {ac}
                  </span>
                </>
              )}
            </nav>

            {/* Filter Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-slate-200 bg-white p-3 shadow-xs">
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-1.5 rounded-xl border border-slate-300 bg-slate-50 px-2.5 py-1.5">
                  <Calendar className="h-3.5 w-3.5 text-[#00529B]" />
                  <input
                    type="date"
                    value={tanggal}
                    onChange={(e) => setTanggal(e.target.value)}
                    className="bg-transparent text-xs font-bold text-slate-900 focus:outline-none"
                  />
                </div>

                <div className="inline-flex rounded-xl border border-slate-300 bg-slate-100 p-0.5 text-xs font-extrabold">
                  {(["ALL", "DS", "REG"] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setTipe(t)}
                      className={`cursor-pointer rounded-lg px-2.5 py-1 transition ${
                        tipe === t
                          ? "bg-[#00529B] text-white"
                          : "text-slate-600 hover:bg-white"
                      }`}
                    >
                      {t === "ALL" ? "DS + REG" : t}
                    </button>
                  ))}
                </div>

                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Cari wilayah / cabang / AC / toko..."
                    className="h-9 w-56 rounded-xl border border-slate-300 bg-white pl-8 pr-3 text-xs font-semibold focus:border-[#00529B] focus:outline-none"
                  />
                </div>
              </div>

              <button
                type="button"
                disabled={loading}
                onClick={() => void fetchHierarchy()}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
                Segarkan
              </button>
            </div>

            {data?.isFallbackDate && (
              <div className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2 text-xs font-bold text-amber-900">
                Data hari ini masih kosong — menampilkan otomatis tanggal data terakhir:{" "}
                <span className="font-black">{data.tanggal}</span>
              </div>
            )}

            {errorMsg && (
              <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-bold text-rose-800">
                {errorMsg}
              </div>
            )}

            {/* KPI Cards */}
            {data && (
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
                <div className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-xs">
                  <p className="text-[11px] font-bold uppercase text-slate-500">
                    Pending Aktif
                  </p>
                  <p className="mt-1 text-2xl font-black text-rose-600">
                    {data.summary.pending.toLocaleString("id-ID")}
                  </p>
                  <p className="text-[11px] font-semibold text-slate-500">
                    dari {data.summary.total.toLocaleString("id-ID")} ({data.summary.completionPct}% selesai)
                  </p>
                </div>

                <div className="rounded-2xl border border-slate-200 bg-white p-3.5 shadow-xs">
                  <p className="text-[11px] font-bold uppercase text-slate-500">
                    DS vs Reguler
                  </p>
                  <p className="mt-1 text-xl font-black">
                    <span className="text-[#00529B]">{data.summary.dsPending}</span>
                    <span className="mx-1.5 text-xs text-slate-300">/</span>
                    <span className="text-emerald-700">{data.summary.regPending}</span>
                  </p>
                  <p className="text-[11px] font-semibold text-slate-500">
                    Total {data.summary.dsTotal} DS • {data.summary.regTotal} REG
                  </p>
                </div>

                <div className="rounded-2xl border border-rose-200 bg-rose-50/70 p-3.5 shadow-xs">
                  <p className="text-[11px] font-bold uppercase text-rose-700">
                    ⚠️ Day SLA (≥ 1 Hari)
                  </p>
                  <p className="mt-1 text-2xl font-black text-rose-700">
                    {data.summary.daySlaPending.toLocaleString("id-ID")}
                  </p>
                  <p className="text-[11px] font-semibold text-rose-800/80">
                    &gt; 12 Jam hari ini: {data.summary.over12hPending}
                  </p>
                </div>

                <div className="rounded-2xl border border-emerald-200 bg-emerald-50/60 p-3.5 shadow-xs">
                  <p className="text-[11px] font-bold uppercase text-emerald-800">
                    AC Aktif TemPad
                  </p>
                  <p className="mt-1 text-2xl font-black text-emerald-700">
                    {data.summary.activeAcCount}
                  </p>
                  <p className="text-[11px] font-semibold text-emerald-800/80">
                    Membuka portal hari ini
                  </p>
                </div>

                <div className="rounded-2xl border border-amber-200 bg-amber-50/70 p-3.5 shadow-xs">
                  <p className="text-[11px] font-bold uppercase text-amber-900">
                    AC Belum Buka
                  </p>
                  <p className="mt-1 text-2xl font-black text-amber-800">
                    {data.summary.neverOpenedAcCount}
                  </p>
                  <p className="text-[11px] font-semibold text-amber-900/80">
                    Ada pending tapi 0 sesi
                  </p>
                </div>
              </div>
            )}

            {/* Tabel Drill-Down */}
            <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-xs">
              {loading && !data ? (
                <div className="flex items-center justify-center gap-2 p-10 text-xs font-bold text-slate-500">
                  <Loader2 className="h-4 w-4 animate-spin text-[#00529B]" />
                  Memuat data {effectiveLevel}...
                </div>
              ) : effectiveLevel === "ac" ? (
                /* LEVEL 4: Read-only daftar pesanan milik AC */
                <div className="overflow-x-auto">
                  <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                    <thead className="bg-slate-900 font-black uppercase text-white">
                      <tr>
                        <th className="px-3.5 py-3">Toko &amp; Shipment</th>
                        <th className="px-3 py-3">Tipe &amp; SLA</th>
                        <th className="px-3 py-3">Status &amp; Grouping</th>
                        <th className="px-3 py-3">Kendala / Respon</th>
                        <th className="px-3 py-3">Diperbarui Oleh</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 bg-white">
                      {(data?.items ?? []).map((item) => {
                        const daySla =
                          typeof item.daySla === "number" ? item.daySla : null;
                        const isDone = Boolean(item.isDone);
                        return (
                          <tr key={String(item.id)} className="hover:bg-slate-50">
                            <td className="px-3.5 py-2.5">
                              <div className="flex items-center gap-1.5 font-black text-slate-900">
                                <Store className="h-3.5 w-3.5 text-slate-400" />
                                <span>
                                  {String(item.kodeToko ?? "-")} —{" "}
                                  {String(item.namaToko ?? "-")}
                                </span>
                              </div>
                              <p className="mt-0.5 font-mono text-[11px] font-bold text-[#00529B]">
                                {String(item.shipment ?? "-")}
                                {item.namaKonsumen ? ` • ${String(item.namaKonsumen)}` : ""}
                              </p>
                            </td>
                            <td className="px-3 py-2.5">
                              <div className="flex flex-wrap items-center gap-1">
                                <span className="rounded bg-blue-100 px-1.5 py-0.5 text-[10px] font-black text-[#00529B]">
                                  {String(item.tipe ?? "REG")}
                                </span>
                                {daySla !== null && daySla >= 1 ? (
                                  <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10.5px] font-black text-rose-700">
                                    ⚠️ {daySla} Hari
                                  </span>
                                ) : (
                                  <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10.5px] font-bold text-slate-700">
                                    {String(item.sla ?? "-")}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-3 py-2.5">
                              <span
                                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-black ${
                                  isDone
                                    ? "bg-emerald-100 text-emerald-800"
                                    : "bg-amber-100 text-amber-900"
                                }`}
                              >
                                {isDone && <CheckCircle2 className="h-3 w-3" />}
                                {String(item.status ?? "Belum")}
                              </span>
                              {Boolean(item.grouping) && (
                                <p className="mt-0.5 text-[11px] font-bold text-slate-600">
                                  {String(item.grouping)}
                                </p>
                              )}
                            </td>
                            <td className="max-w-xs px-3 py-2.5 text-[11.5px] font-medium text-slate-700">
                              {String(item.kendala || "-")}
                            </td>
                            <td className="px-3 py-2.5 text-[11px] font-bold text-slate-600">
                              {String(item.updatedBy || "Belum ada respon")}
                            </td>
                          </tr>
                        );
                      })}
                      {(data?.items ?? []).length === 0 && (
                        <tr>
                          <td colSpan={5} className="px-4 py-8 text-center font-bold text-slate-500">
                            Tidak ada pesanan ditemukan untuk AC ini.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              ) : (
                /* LEVEL 1–3: Nasional (Regions) -> Region (Branches) -> Cabang (ACs) */
                <div className="overflow-x-auto">
                  <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                    <thead className="bg-slate-900 font-black uppercase text-white">
                      <tr>
                        <th className="px-4 py-3">
                          {effectiveLevel === "nasional"
                            ? "Region"
                            : effectiveLevel === "region"
                              ? "Cabang & PIC HO"
                              : "Nama AC & AM"}
                        </th>
                        <th className="px-3 py-3 text-right">Pending</th>
                        <th className="px-3 py-3 text-right">DS / REG</th>
                        <th className="px-3 py-3 text-right">⚠️ Day SLA</th>
                        <th className="px-3 py-3 text-right">Selesai (%)</th>
                        <th className="px-3 py-3 text-right">
                          {effectiveLevel === "cabang"
                            ? "Aktivitas TemPad"
                            : "AC Aktif TemPad"}
                        </th>
                        <th className="px-3 py-3 text-right">Drill-Down</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-200 bg-white">
                      {(data?.items ?? []).map((row) => {
                        const key = String(row.key ?? "");
                        const label = String(row.label ?? key);
                        const pending = Number(row.pending ?? 0);
                        const total = Number(row.total ?? 0);
                        const pct = Number(row.completionPct ?? 0);
                        const dsPending = Number(row.dsPending ?? 0);
                        const regPending = Number(row.regPending ?? 0);
                        const daySlaPending = Number(row.daySlaPending ?? 0);

                        const handleDrill = () => {
                          if (effectiveLevel === "nasional") {
                            router.push(`/region/?r=${encodeURIComponent(key)}`);
                          } else if (effectiveLevel === "region") {
                            const regParam = String(row.region ?? resolvedRegion ?? "");
                            router.push(
                              `/cabang/?c=${encodeURIComponent(key)}${
                                regParam ? `&r=${encodeURIComponent(regParam)}` : ""
                              }`
                            );
                          } else if (effectiveLevel === "cabang") {
                            const cabParam = String(row.cabang ?? cabang ?? "");
                            const regParam = String(row.region ?? resolvedRegion ?? "");
                            router.push(
                              `/cabang/?c=${encodeURIComponent(cabParam)}&ac=${encodeURIComponent(key)}${
                                regParam ? `&r=${encodeURIComponent(regParam)}` : ""
                              }`
                            );
                          }
                        };

                        return (
                          <tr
                            key={key}
                            onClick={handleDrill}
                            className="cursor-pointer transition hover:bg-blue-50/70"
                          >
                            <td className="px-4 py-3">
                              <p className="text-sm font-black text-[#00529B]">{label}</p>
                              {effectiveLevel === "nasional" && (
                                <p className="text-[11px] font-semibold text-slate-500">
                                  {Number(row.branchCount ?? 0)} Cabang • {Number(row.acCount ?? 0)} AC
                                </p>
                              )}
                              {effectiveLevel === "region" && (
                                <p className="text-[11px] font-semibold text-slate-500">
                                  PIC: {String(row.pic ?? "-")} • {Number(row.storeCount ?? 0)} Toko • {Number(row.acCount ?? 0)} AC
                                </p>
                              )}
                              {effectiveLevel === "cabang" && (
                                <p className="text-[11px] font-semibold text-slate-500">
                                  AM: {String(row.namaAm ?? "-")} • {Number(row.storeCount ?? 0)} Toko
                                </p>
                              )}
                            </td>

                            <td className="px-3 py-3 text-right">
                              <span className="text-sm font-black text-rose-600">
                                {pending.toLocaleString("id-ID")}
                              </span>
                              <span className="block text-[10.5px] font-semibold text-slate-400">
                                / {total.toLocaleString("id-ID")}
                              </span>
                            </td>

                            <td className="px-3 py-3 text-right font-bold">
                              <span className="text-[#00529B]">{dsPending}</span>
                              <span className="mx-1 text-slate-300">/</span>
                              <span className="text-emerald-700">{regPending}</span>
                            </td>

                            <td className="px-3 py-3 text-right">
                              {daySlaPending > 0 ? (
                                <span className="inline-flex items-center gap-1 rounded-lg bg-rose-100 px-2 py-0.5 font-black text-rose-700">
                                  <AlertTriangle className="h-3 w-3" />
                                  {daySlaPending}
                                </span>
                              ) : (
                                <span className="font-semibold text-slate-400">0</span>
                              )}
                            </td>

                            <td className="px-3 py-3 text-right font-black text-emerald-700">
                              {pct}%
                            </td>

                            <td className="px-3 py-3 text-right">
                              {effectiveLevel === "cabang" ? (
                                row.tempadOpenedToday ? (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-extrabold text-emerald-800">
                                    <Clock className="h-3 w-3" />
                                    {String(row.tempadDurationLabel ?? "Aktif")}
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 rounded-full bg-rose-100 px-2.5 py-0.5 text-[11px] font-extrabold text-rose-700">
                                    <EyeOff className="h-3 w-3" />
                                    Belum Buka
                                  </span>
                                )
                              ) : (
                                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 font-extrabold text-emerald-800">
                                  <Eye className="h-3 w-3" />
                                  {Number(row.activeAcCount ?? 0)}/{Number(row.acCount ?? 0)}
                                </span>
                              )}
                            </td>

                            <td className="px-3 py-3 text-right">
                              <span className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2.5 py-1 text-[11px] font-black text-slate-800">
                                Lihat Detail
                                <ChevronRight className="h-3.5 w-3.5" />
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                      {(data?.items ?? []).length === 0 && (
                        <tr>
                          <td colSpan={7} className="px-4 py-8 text-center font-bold text-slate-500">
                            Tidak ada data untuk cakupan filter ini.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </main>
        </div>
      )}
    </CorpDomainGate>
  );
}
