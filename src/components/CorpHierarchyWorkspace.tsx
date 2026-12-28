"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  ArrowDownUp,
  ArrowLeft,
  BarChart3,
  Building2,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  Copy,
  Eye,
  EyeOff,
  Layers,
  Loader2,
  MapPin,
  RefreshCw,
  Search,
  Store,
} from "lucide-react";
import {
  CorpDomainGate,
  CorpUserBadge,
  type CorpUser,
} from "@/components/CorpDomainGate";
import {
  CorpVisualAnalytics,
  type CorpChartRankItem,
  type CorpSummaryMetrics,
} from "@/components/CorpVisualAnalytics";

export type HierarchyLevel = "nasional" | "region" | "cabang" | "ac";
type SortField = "pending" | "daySla" | "pct" | "label";

interface HierarchyPayload {
  ok: boolean;
  level: HierarchyLevel;
  tanggal: string;
  isFallbackDate: boolean;
  availableRegions?: string[];
  scope: {
    region?: string | null;
    cabang?: string | null;
    ac?: string | null;
    tipe: string;
  };
  summary: CorpSummaryMetrics;
  items: Array<Record<string, unknown>>;
}

interface CorpHierarchyWorkspaceProps {
  level: HierarchyLevel;
  region?: string | null;
  cabang?: string | null;
  ac?: string | null;
}

/**
 * Wrapper utama: memastikan data `/api/corp/hierarchy` HANYA dipanggil
 * setelah `CorpDomainGate` menyelesaikan verifikasi sesi `@sat.co.id`.
 */
export function CorpHierarchyWorkspace(props: CorpHierarchyWorkspaceProps) {
  return (
    <CorpDomainGate>
      {({ user, onLogout }) => (
        <CorpHierarchyAuthenticatedInner
          {...props}
          user={user}
          onLogout={onLogout}
        />
      )}
    </CorpDomainGate>
  );
}

function CorpHierarchyAuthenticatedInner({
  level,
  region,
  cabang,
  ac,
  user,
  onLogout,
}: CorpHierarchyWorkspaceProps & {
  user: CorpUser;
  onLogout: () => Promise<void>;
}) {
  const router = useRouter();
  const [tanggal, setTanggal] = useState("");
  const [tipe, setTipe] = useState<"ALL" | "DS" | "REG">("ALL");
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState<SortField>("pending");
  const [sortAsc, setSortAsc] = useState(false);
  const [showMobileCharts, setShowMobileCharts] = useState(false);
  const [copiedSummary, setCopiedSummary] = useState(false);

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
  const availableRegions = data?.availableRegions ?? [];

  const sortedItems = useMemo(() => {
    const raw = [...(data?.items ?? [])];
    if (effectiveLevel === "ac") return raw;

    raw.sort((a, b) => {
      let cmp = 0;
      if (sortBy === "label") {
        cmp = String(a.label ?? "").localeCompare(String(b.label ?? ""));
      } else if (sortBy === "daySla") {
        cmp =
          Number(a.daySlaPending ?? 0) - Number(b.daySlaPending ?? 0) ||
          Number(a.pending ?? 0) - Number(b.pending ?? 0);
      } else if (sortBy === "pct") {
        cmp = Number(a.completionPct ?? 0) - Number(b.completionPct ?? 0);
      } else {
        cmp =
          Number(a.pending ?? 0) - Number(b.pending ?? 0) ||
          Number(a.daySlaPending ?? 0) - Number(b.daySlaPending ?? 0);
      }
      return sortAsc ? cmp : -cmp;
    });
    return raw;
  }, [data?.items, effectiveLevel, sortBy, sortAsc]);

  const rankItems = useMemo<CorpChartRankItem[]>(() => {
    if (effectiveLevel === "ac") return [];
    return (data?.items ?? []).map((row) => ({
      key: String(row.key ?? ""),
      label: String(row.label ?? row.key ?? ""),
      pending: Number(row.pending ?? 0),
      total: Number(row.total ?? 0),
      dsPending: Number(row.dsPending ?? 0),
      regPending: Number(row.regPending ?? 0),
      daySlaPending: Number(row.daySlaPending ?? 0),
      completionPct: Number(row.completionPct ?? 0),
    }));
  }, [data?.items, effectiveLevel]);

  const navigateToItem = useCallback(
    (row: { key: string; region?: string; cabang?: string }) => {
      if (effectiveLevel === "nasional") {
        router.push(`/region/?r=${encodeURIComponent(row.key)}`);
      } else if (effectiveLevel === "region") {
        const regParam = row.region || resolvedRegion || "";
        router.push(
          `/cabang/?c=${encodeURIComponent(row.key)}${
            regParam ? `&r=${encodeURIComponent(regParam)}` : ""
          }`
        );
      } else if (effectiveLevel === "cabang") {
        const cabParam = row.cabang || cabang || "";
        const regParam = row.region || resolvedRegion || "";
        router.push(
          `/cabang/?c=${encodeURIComponent(cabParam)}&ac=${encodeURIComponent(row.key)}${
            regParam ? `&r=${encodeURIComponent(regParam)}` : ""
          }`
        );
      }
    },
    [effectiveLevel, resolvedRegion, cabang, router]
  );

  function toggleSort(field: SortField) {
    if (sortBy === field) {
      setSortAsc((prev) => !prev);
    } else {
      setSortBy(field);
      setSortAsc(field === "label");
    }
  }

  async function handleCopySummary() {
    if (!data) return;
    const scopeName =
      effectiveLevel === "ac"
        ? `AC ${ac} (${cabang})`
        : effectiveLevel === "cabang"
          ? `${cabang} (${resolvedRegion || "-"})`
          : effectiveLevel === "region"
            ? `${resolvedRegion || "Region"}`
            : "NASIONAL";
    const lines = [
      `*📊 PANTAUAN TEMPAD-SAPA — ${scopeName}*`,
      `Tanggal: *${data.tanggal}* | Filter: *${tipe === "ALL" ? "DS + REG" : tipe}*`,
      `• Pending Aktif: *${data.summary.pending.toLocaleString("id-ID")}* dari ${data.summary.total.toLocaleString("id-ID")} (${data.summary.completionPct}% selesai)`,
      `• DS Pending: *${data.summary.dsPending}* | REG Pending: *${data.summary.regPending}*`,
      `• ⚠️ Day SLA (≥1 Hari): *${data.summary.daySlaPending}* | >12 Jam: *${data.summary.over12hPending}*`,
      `• AC Buka TemPad: *${data.summary.activeAcCount}* Aktif | *${data.summary.neverOpenedAcCount}* Belum Buka`,
    ];

    if (effectiveLevel !== "ac" && sortedItems.length > 0) {
      lines.push("", `*Rincian Teratas:*`);
      sortedItems.slice(0, 8).forEach((row, idx) => {
        lines.push(
          `${idx + 1}. *${String(row.label ?? "")}*: Pending *${Number(row.pending ?? 0)}* (DS ${Number(row.dsPending ?? 0)} / REG ${Number(row.regPending ?? 0)}) • ⚠️ Day SLA: ${Number(row.daySlaPending ?? 0)} • Selesai ${Number(row.completionPct ?? 0)}%`
        );
      });
    }

    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopiedSummary(true);
      window.setTimeout(() => setCopiedSummary(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  }

  const pageTitle =
    effectiveLevel === "nasional"
      ? "Pantauan Nasional"
      : effectiveLevel === "region"
        ? resolvedRegion || "Region"
        : effectiveLevel === "cabang"
          ? cabang || "Cabang"
          : `AC ${ac || ""}`;

  const backHref =
    effectiveLevel === "ac"
      ? `/cabang/?c=${encodeURIComponent(cabang || "")}${
          resolvedRegion ? `&r=${encodeURIComponent(resolvedRegion)}` : ""
        }`
      : effectiveLevel === "cabang"
        ? resolvedRegion
          ? `/region/?r=${encodeURIComponent(resolvedRegion)}`
          : "/nasional/"
        : effectiveLevel === "region"
          ? "/nasional/"
          : "/";

  return (
    <div className="min-h-dvh w-full bg-[#F8FAFC] text-slate-900">
      {/* =================================================================== */}
      {/* 1. DESKTOP FULL-WIDTH 2-PANE EXECUTIVE WORKSPACE (>= 1024px)        */}
      {/* =================================================================== */}
      <div className="hidden min-h-dvh w-full lg:flex">
        {/* Left Navigation Rail */}
        <aside className="sticky top-0 flex h-dvh w-64 shrink-0 flex-col justify-between border-r border-slate-200 bg-white">
          <div className="flex min-h-0 flex-1 flex-col">
            {/* Brand Header */}
            <div className="flex h-14 items-center gap-2.5 border-b border-slate-200 px-4">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#00529B] text-white">
                <Layers className="h-4 w-4" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <p className="truncate text-sm font-extrabold tracking-tight text-slate-900">
                  TemPad-SAPA
                </p>
                <p className="truncate text-[10.5px] font-bold uppercase tracking-wide text-[#107C41]">
                  Korporat @sat.co.id
                </p>
              </div>
            </div>

            {/* Scope Navigation */}
            <nav
              aria-label="Navigasi Wilayah"
              className="flex-1 space-y-1 overflow-y-auto p-3"
            >
              <p className="px-2.5 pb-1 text-[10.5px] font-bold tracking-wider uppercase text-slate-400">
                Cakupan Wilayah
              </p>

              <Link
                href="/nasional/"
                className={`flex items-center justify-between rounded-lg px-2.5 py-2 text-xs font-bold transition ${
                  effectiveLevel === "nasional"
                    ? "bg-[#00529B] text-white"
                    : "text-slate-700 hover:bg-slate-100"
                }`}
              >
                <span className="flex items-center gap-2">
                  <Building2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>Semua Region (Nasional)</span>
                </span>
              </Link>

              {availableRegions.length > 0 && (
                <div className="pt-3">
                  <p className="px-2.5 pb-1 text-[10.5px] font-bold tracking-wider uppercase text-slate-400">
                    Loncat ke Region ({availableRegions.length})
                  </p>
                  <div className="space-y-0.5">
                    {availableRegions.map((reg) => {
                      const isActive =
                        resolvedRegion?.toUpperCase() === reg.toUpperCase() &&
                        effectiveLevel !== "nasional";
                      return (
                        <Link
                          key={reg}
                          href={`/region/?r=${encodeURIComponent(reg)}`}
                          className={`flex items-center justify-between rounded-lg px-2.5 py-2 text-xs font-bold transition ${
                            isActive
                              ? "bg-blue-50 text-[#00529B] ring-1 ring-inset ring-blue-200"
                              : "text-slate-700 hover:bg-slate-100"
                          }`}
                        >
                          <span className="flex items-center gap-2 truncate">
                            <MapPin
                              className="h-3.5 w-3.5 shrink-0 opacity-70"
                              aria-hidden="true"
                            />
                            <span className="truncate">{reg}</span>
                          </span>
                          <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-50" />
                        </Link>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="border-t border-slate-100 pt-3">
                <Link
                  href="/"
                  className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                >
                  <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Portal Toko &amp; AC/AM</span>
                </Link>
              </div>
            </nav>
          </div>

          <div className="border-t border-slate-200 p-3">
            <CorpUserBadge user={user} onLogout={onLogout} />
          </div>
        </aside>

        {/* Right Full-Width Content Pane */}
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Desktop Command Top Bar */}
          <header className="sticky top-0 z-20 flex h-14 items-center justify-between gap-4 border-b border-slate-200 bg-white px-6">
            {/* Breadcrumb Trail */}
            <nav
              aria-label="Breadcrumb"
              className="flex min-w-0 items-center gap-1.5 text-xs font-bold"
            >
              <Link
                href="/nasional/"
                className={
                  effectiveLevel === "nasional"
                    ? "text-slate-900"
                    : "text-slate-500 hover:text-[#00529B]"
                }
              >
                Nasional
              </Link>
              {resolvedRegion && (
                <>
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <Link
                    href={`/region/?r=${encodeURIComponent(resolvedRegion)}`}
                    className={
                      effectiveLevel === "region"
                        ? "truncate text-slate-900"
                        : "truncate text-slate-500 hover:text-[#00529B]"
                    }
                  >
                    {resolvedRegion}
                  </Link>
                </>
              )}
              {cabang && (
                <>
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <Link
                    href={`/cabang/?c=${encodeURIComponent(cabang)}${
                      resolvedRegion
                        ? `&r=${encodeURIComponent(resolvedRegion)}`
                        : ""
                    }`}
                    className={
                      effectiveLevel === "cabang"
                        ? "truncate text-slate-900"
                        : "truncate text-slate-500 hover:text-[#00529B]"
                    }
                  >
                    {cabang}
                  </Link>
                </>
              )}
              {ac && (
                <>
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <span className="truncate text-[#00529B]">AC {ac}</span>
                </>
              )}
            </nav>

            {/* Right Controls */}
            <div className="flex shrink-0 items-center gap-2">
              <div className="flex items-center gap-1.5 rounded-lg border border-slate-300 bg-slate-50 px-2.5 py-1.5">
                <Calendar
                  className="h-3.5 w-3.5 text-[#00529B]"
                  aria-hidden="true"
                />
                <input
                  type="date"
                  aria-label="Pilih tanggal data"
                  value={tanggal}
                  onChange={(e) => setTanggal(e.target.value)}
                  className="bg-transparent font-mono text-xs font-bold text-slate-900 focus:outline-none"
                />
              </div>

              <div
                role="group"
                aria-label="Filter tipe toko"
                className="inline-flex rounded-lg border border-slate-300 bg-slate-100 p-0.5 text-xs font-bold"
              >
                {(["ALL", "DS", "REG"] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setTipe(t)}
                    className={`cursor-pointer rounded-md px-2.5 py-1 transition ${
                      tipe === t
                        ? "bg-[#00529B] text-white"
                        : "text-slate-600 hover:bg-white hover:text-slate-900"
                    }`}
                  >
                    {t === "ALL" ? "Semua" : t}
                  </button>
                ))}
              </div>

              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Cari wilayah / cabang / AC / toko..."
                  className="h-8 w-56 rounded-lg border border-slate-300 bg-white pl-8 pr-3 text-xs font-medium text-slate-900 placeholder:text-slate-400 focus-visible:outline-2 focus-visible:outline-[#00529B]"
                />
              </div>

              <button
                type="button"
                disabled={!data}
                onClick={() => void handleCopySummary()}
                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                {copiedSummary ? (
                  <Check className="h-3.5 w-3.5 text-[#107C41]" />
                ) : (
                  <Copy className="h-3.5 w-3.5 text-slate-500" />
                )}
                <span>{copiedSummary ? "Tersalin" : "Salin Teks"}</span>
              </button>

              <button
                type="button"
                disabled={loading}
                onClick={() => void fetchHierarchy()}
                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-[#00529B] px-3 text-xs font-bold text-white hover:bg-[#003F7A] disabled:opacity-60"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
                />
                <span>Segarkan</span>
              </button>
            </div>
          </header>

          {/* Desktop Main Content Area */}
          <main className="flex-1 space-y-5 p-6">
            {data?.isFallbackDate && (
              <div className="flex items-center justify-between rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs font-bold text-amber-950">
                <span>
                  Data hari ini belum masuk — menampilkan otomatis tanggal data
                  terakhir:{" "}
                  <strong className="font-mono">{data.tanggal}</strong>
                </span>
              </div>
            )}

            {errorMsg && (
              <div
                role="alert"
                className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-bold text-rose-800"
              >
                {errorMsg}
              </div>
            )}

            {/* Visual Analytics Row */}
            {data && (
              <CorpVisualAnalytics
                level={effectiveLevel}
                summary={data.summary}
                rankItems={rankItems}
                onSelectRankItem={(item) => {
                  const found = (data.items ?? []).find(
                    (r) => String(r.key ?? "") === item.key
                  );
                  navigateToItem({
                    key: item.key,
                    region: found?.region ? String(found.region) : undefined,
                    cabang: found?.cabang ? String(found.cabang) : undefined,
                  });
                }}
              />
            )}

            {/* Full-Width Analytical Table */}
            <section className="overflow-hidden rounded-xl border border-slate-200 bg-white">
              <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
                <div>
                  <h1 className="text-sm font-extrabold text-slate-900">
                    {effectiveLevel === "nasional"
                      ? `Daftar Region Nasional (${sortedItems.length})`
                      : effectiveLevel === "region"
                        ? `Daftar Cabang di ${resolvedRegion || "Region"} (${sortedItems.length})`
                        : effectiveLevel === "cabang"
                          ? `Daftar AC di ${cabang || "Cabang"} (${sortedItems.length})`
                          : `Rincian Pesanan AC ${ac || ""} (${sortedItems.length})`}
                  </h1>
                  <p className="text-xs font-medium text-slate-500">
                    {effectiveLevel === "ac"
                      ? "Tampilan baca saja (read-only) diurutkan dari order pending dan SLA terberat."
                      : "Klik baris mana pun untuk menelusuri detail level di bawahnya."}
                  </p>
                </div>
                {loading && data && (
                  <span className="inline-flex items-center gap-1.5 text-xs font-bold text-[#00529B]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Memperbarui...
                  </span>
                )}
              </div>

              {loading && !data ? (
                <div className="flex items-center justify-center gap-2 py-16 text-xs font-bold text-slate-500">
                  <Loader2 className="h-5 w-5 animate-spin text-[#00529B]" />
                  <span>Memuat data {pageTitle}...</span>
                </div>
              ) : effectiveLevel === "ac" ? (
                <div className="overflow-x-auto">
                  <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                    <thead className="bg-slate-50 text-[11px] font-extrabold tracking-wide uppercase text-slate-600">
                      <tr>
                        <th className="px-4 py-3">Toko &amp; Shipment</th>
                        <th className="px-3 py-3">Tipe &amp; SLA</th>
                        <th className="px-3 py-3">Status &amp; Grouping</th>
                        <th className="px-3 py-3">Kendala / Keterangan</th>
                        <th className="px-4 py-3">Diperbarui Oleh</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 bg-white">
                      {sortedItems.map((item) => {
                        const daySla =
                          typeof item.daySla === "number" ? item.daySla : null;
                        const isDone = Boolean(item.isDone);
                        return (
                          <tr
                            key={String(item.id)}
                            className="hover:bg-slate-50/80"
                          >
                            <td className="px-4 py-3">
                              <div className="flex items-center gap-1.5 font-bold text-slate-900">
                                <Store className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                                <span className="font-mono text-slate-600">
                                  {String(item.kodeToko ?? "-")}
                                </span>
                                <span>{String(item.namaToko ?? "-")}</span>
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px] font-bold text-[#00529B]">
                                <span>
                                  {String(item.shipment ?? "-")}
                                  {item.namaKonsumen
                                    ? ` • ${String(item.namaKonsumen)}`
                                    : ""}
                                </span>
                                {String(item.orderType ?? "")
                                  .replace(/[\s_-]+/g, "")
                                  .toUpperCase()
                                  .includes("TAGI") && (
                                  <span
                                    title="Order Type: TAG I"
                                    className="inline-flex -rotate-1 items-center rounded border border-indigo-900 bg-indigo-600 px-1.5 py-0.25 text-[9px] font-black tracking-wide text-white"
                                  >
                                    TAG I
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-3 py-3">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span
                                  className={`rounded px-1.5 py-0.5 text-[10.5px] font-extrabold ${
                                    String(item.tipe) === "DS"
                                      ? "bg-blue-50 text-[#00529B]"
                                      : "bg-emerald-50 text-[#107C41]"
                                  }`}
                                >
                                  {String(item.tipe ?? "REG")}
                                </span>
                                {daySla !== null && daySla >= 1 ? (
                                  <span className="rounded bg-rose-100 px-1.5 py-0.5 font-mono text-[11px] font-extrabold text-rose-800">
                                    ⚠️ {daySla} Hari
                                  </span>
                                ) : (
                                  <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-semibold text-slate-700">
                                    {String(item.sla ?? "-")}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-3 py-3">
                              <span
                                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-bold ${
                                  isDone
                                    ? "bg-emerald-50 text-emerald-800"
                                    : "bg-amber-50 text-amber-900"
                                }`}
                              >
                                {isDone && <CheckCircle2 className="h-3 w-3" />}
                                {String(item.status ?? "Belum")}
                              </span>
                              {Boolean(item.grouping) && (
                                <p className="mt-1 text-[11px] font-semibold text-slate-600">
                                  {String(item.grouping)}
                                </p>
                              )}
                            </td>
                            <td className="max-w-sm px-3 py-3 text-xs text-slate-700">
                              {String(item.kendala || "—")}
                            </td>
                            <td className="px-4 py-3 text-xs font-medium text-slate-600">
                              {String(item.updatedBy || "Belum ada respon")}
                            </td>
                          </tr>
                        );
                      })}
                      {sortedItems.length === 0 && (
                        <tr>
                          <td
                            colSpan={5}
                            className="px-4 py-10 text-center text-xs font-semibold text-slate-500"
                          >
                            Tidak ada pesanan ditemukan untuk AC ini.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="min-w-full divide-y divide-slate-200 text-left text-xs">
                    <thead className="bg-slate-50 text-[11px] font-extrabold tracking-wide uppercase text-slate-600">
                      <tr>
                        <th className="px-4 py-3">
                          <button
                            type="button"
                            onClick={() => toggleSort("label")}
                            className="inline-flex cursor-pointer items-center gap-1 hover:text-slate-900"
                          >
                            <span>
                              {effectiveLevel === "nasional"
                                ? "Region"
                                : effectiveLevel === "region"
                                  ? "Cabang & PIC HO"
                                  : "Nama AC & Supervisi AM"}
                            </span>
                            <ArrowDownUp className="h-3 w-3 opacity-60" />
                          </button>
                        </th>
                        <th className="px-3 py-3 text-right">
                          <button
                            type="button"
                            onClick={() => toggleSort("pending")}
                            className="inline-flex cursor-pointer items-center gap-1 hover:text-slate-900"
                          >
                            <span>Pending / Total</span>
                            <ArrowDownUp className="h-3 w-3 opacity-60" />
                          </button>
                        </th>
                        <th className="px-3 py-3 text-right">DS / REG</th>
                        <th className="px-3 py-3 text-right">
                          <button
                            type="button"
                            onClick={() => toggleSort("daySla")}
                            className="inline-flex cursor-pointer items-center gap-1 hover:text-slate-900"
                          >
                            <span>⚠️ Day SLA</span>
                            <ArrowDownUp className="h-3 w-3 opacity-60" />
                          </button>
                        </th>
                        <th className="w-44 px-3 py-3 text-right">
                          <button
                            type="button"
                            onClick={() => toggleSort("pct")}
                            className="inline-flex cursor-pointer items-center gap-1 hover:text-slate-900"
                          >
                            <span>Progres Selesai</span>
                            <ArrowDownUp className="h-3 w-3 opacity-60" />
                          </button>
                        </th>
                        <th className="px-3 py-3 text-right">
                          {effectiveLevel === "cabang"
                            ? "Durasi TemPad"
                            : "AC Buka TemPad"}
                        </th>
                        <th className="px-4 py-3 text-right">Aksi</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 bg-white">
                      {sortedItems.map((row) => {
                        const key = String(row.key ?? "");
                        const label = String(row.label ?? key);
                        const pending = Number(row.pending ?? 0);
                        const total = Number(row.total ?? 0);
                        const pct = Number(row.completionPct ?? 0);
                        const dsPending = Number(row.dsPending ?? 0);
                        const regPending = Number(row.regPending ?? 0);
                        const daySlaPending = Number(row.daySlaPending ?? 0);

                        const openRow = () =>
                          navigateToItem({
                            key,
                            region: row.region ? String(row.region) : undefined,
                            cabang: row.cabang ? String(row.cabang) : undefined,
                          });

                        return (
                          <tr
                            key={key}
                            tabIndex={0}
                            onClick={openRow}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                openRow();
                              }
                            }}
                            className="cursor-pointer transition hover:bg-blue-50/50 focus-visible:bg-blue-50 focus-visible:outline-none"
                          >
                            <td className="px-4 py-3">
                              <p className="text-sm font-extrabold text-slate-900">
                                {label}
                              </p>
                              {effectiveLevel === "nasional" && (
                                <p className="text-[11px] font-medium text-slate-500">
                                  {Number(row.branchCount ?? 0)} Cabang •{" "}
                                  {Number(row.acCount ?? 0)} AC
                                </p>
                              )}
                              {effectiveLevel === "region" && (
                                <p className="text-[11px] font-medium text-slate-500">
                                  PIC:{" "}
                                  <strong className="font-bold text-slate-700">
                                    {String(row.pic ?? "-")}
                                  </strong>{" "}
                                  • {Number(row.storeCount ?? 0)} Toko •{" "}
                                  {Number(row.acCount ?? 0)} AC
                                </p>
                              )}
                              {effectiveLevel === "cabang" && (
                                <p className="text-[11px] font-medium text-slate-500">
                                  AM:{" "}
                                  <strong className="font-bold text-slate-700">
                                    {String(row.namaAm ?? "-")}
                                  </strong>{" "}
                                  • {Number(row.storeCount ?? 0)} Toko
                                </p>
                              )}
                            </td>

                            <td className="px-3 py-3 text-right font-mono tabular-nums">
                              <span className="text-sm font-extrabold text-rose-700">
                                {pending.toLocaleString("id-ID")}
                              </span>
                              <span className="ml-1 text-[11px] font-semibold text-slate-400">
                                / {total.toLocaleString("id-ID")}
                              </span>
                            </td>

                            <td className="px-3 py-3 text-right font-mono tabular-nums">
                              <span className="font-bold text-[#00529B]">
                                {dsPending}
                              </span>
                              <span className="mx-1 text-slate-300">/</span>
                              <span className="font-bold text-[#107C41]">
                                {regPending}
                              </span>
                            </td>

                            <td className="px-3 py-3 text-right font-mono tabular-nums">
                              {daySlaPending > 0 ? (
                                <span className="inline-flex items-center gap-1 rounded-md bg-rose-100 px-2 py-0.5 font-extrabold text-rose-800">
                                  <AlertTriangle className="h-3 w-3" />
                                  {daySlaPending}
                                </span>
                              ) : (
                                <span className="font-semibold text-slate-400">
                                  0
                                </span>
                              )}
                            </td>

                            <td className="px-3 py-3 text-right">
                              <div className="flex items-center justify-end gap-2">
                                <div className="h-2 w-20 overflow-hidden rounded-full bg-slate-100">
                                  <div
                                    style={{
                                      width: `${Math.min(100, Math.max(0, pct))}%`,
                                    }}
                                    className={`h-full rounded-full ${
                                      pct >= 75
                                        ? "bg-[#107C41]"
                                        : pct >= 40
                                          ? "bg-[#00529B]"
                                          : "bg-amber-500"
                                    }`}
                                  />
                                </div>
                                <span className="w-11 font-mono font-extrabold tabular-nums text-slate-800">
                                  {pct}%
                                </span>
                              </div>
                            </td>

                            <td className="px-3 py-3 text-right">
                              {effectiveLevel === "cabang" ? (
                                row.tempadOpenedToday ? (
                                  <span className="inline-flex items-center gap-1 rounded-md bg-emerald-50 px-2 py-0.5 font-mono text-[11px] font-bold text-emerald-800">
                                    <Clock className="h-3 w-3" />
                                    {String(row.tempadDurationLabel ?? "Aktif")}
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 rounded-md bg-rose-50 px-2 py-0.5 text-[11px] font-bold text-rose-800">
                                    <EyeOff className="h-3 w-3" />
                                    Belum Buka
                                  </span>
                                )
                              ) : (
                                <span className="inline-flex items-center gap-1 font-mono font-bold tabular-nums text-emerald-800">
                                  <Eye className="h-3.5 w-3.5 text-emerald-600" />
                                  {Number(row.activeAcCount ?? 0)}/
                                  {Number(row.acCount ?? 0)}
                                </span>
                              )}
                            </td>

                            <td className="px-4 py-3 text-right">
                              <span className="inline-flex items-center gap-0.5 text-xs font-bold text-[#00529B]">
                                <span>Detail</span>
                                <ChevronRight className="h-4 w-4" />
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                      {sortedItems.length === 0 && (
                        <tr>
                          <td
                            colSpan={7}
                            className="px-4 py-10 text-center text-xs font-semibold text-slate-500"
                          >
                            Tidak ada data untuk cakupan filter ini.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </main>
        </div>
      </div>

      {/* =================================================================== */}
      {/* 2. MOBILE PURPOSE-BUILT FIELD LAYOUT (< 1024px)                     */}
      {/*    Zero horizontal table scroll, 44px+ tap targets, thumb-first     */}
      {/* =================================================================== */}
      <div className="flex min-h-dvh flex-col lg:hidden">
        {/* Compact Sticky Mobile Top Bar */}
        <header className="sticky top-0 z-20 border-b border-slate-200 bg-white">
          <div className="flex items-center justify-between gap-2 px-3.5 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <Link
                href={backHref}
                aria-label="Kembali ke level sebelumnya"
                className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-700 active:bg-slate-200"
              >
                <ArrowLeft className="h-4 w-4" />
              </Link>
              <div className="min-w-0">
                <h1 className="truncate text-sm font-extrabold text-slate-900">
                  {pageTitle}
                </h1>
                <p className="truncate text-[11px] font-medium text-slate-500">
                  {user.email}
                </p>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <input
                type="date"
                aria-label="Pilih tanggal"
                value={tanggal}
                onChange={(e) => setTanggal(e.target.value)}
                className="h-10 rounded-lg border border-slate-200 bg-slate-50 px-2 font-mono text-[11px] font-bold text-slate-800"
              />
              <CorpUserBadge user={user} onLogout={onLogout} compact />
            </div>
          </div>

          {/* Horizontal Scrollable Region Quick-Pills */}
          {availableRegions.length > 0 && (
            <div className="flex gap-1.5 overflow-x-auto border-t border-slate-100 px-3.5 py-2">
              <Link
                href="/nasional/"
                className={`inline-flex h-9 shrink-0 items-center rounded-lg px-3 text-xs font-bold ${
                  effectiveLevel === "nasional"
                    ? "bg-[#00529B] text-white"
                    : "bg-slate-100 text-slate-700"
                }`}
              >
                Nasional
              </Link>
              {availableRegions.map((reg) => {
                const active =
                  resolvedRegion?.toUpperCase() === reg.toUpperCase() &&
                  effectiveLevel !== "nasional";
                return (
                  <Link
                    key={reg}
                    href={`/region/?r=${encodeURIComponent(reg)}`}
                    className={`inline-flex h-9 shrink-0 items-center rounded-lg px-3 text-xs font-bold ${
                      active
                        ? "bg-[#00529B] text-white"
                        : "bg-slate-100 text-slate-700"
                    }`}
                  >
                    {reg}
                  </Link>
                );
              })}
            </div>
          )}
        </header>

        {/* Mobile Content Feed */}
        <main className="flex-1 space-y-3.5 px-3.5 pt-3.5 pb-24">
          {data?.isFallbackDate && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-950">
              Menampilkan data terakhir:{" "}
              <span className="font-mono">{data.tanggal}</span>
            </div>
          )}

          {errorMsg && (
            <div
              role="alert"
              className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs font-bold text-rose-800"
            >
              {errorMsg}
            </div>
          )}

          {/* Mobile 2x2 KPI Summary */}
          {data && (
            <div className="grid grid-cols-2 gap-2.5">
              <div className="rounded-xl border border-slate-200 bg-white p-3">
                <p className="text-[10.5px] font-bold uppercase text-slate-500">
                  Pending Aktif
                </p>
                <p className="mt-0.5 font-mono text-2xl font-extrabold tabular-nums text-rose-700">
                  {data.summary.pending.toLocaleString("id-ID")}
                </p>
                <p className="text-[11px] font-semibold text-slate-500">
                  {data.summary.completionPct}% selesai ({data.summary.total})
                </p>
              </div>

              <div className="rounded-xl border border-rose-200 bg-rose-50/70 p-3">
                <p className="text-[10.5px] font-bold uppercase text-rose-800">
                  ⚠️ Day SLA
                </p>
                <p className="mt-0.5 font-mono text-2xl font-extrabold tabular-nums text-rose-800">
                  {data.summary.daySlaPending.toLocaleString("id-ID")}
                </p>
                <p className="text-[11px] font-semibold text-rose-800/80">
                  &gt;12 Jam: {data.summary.over12hPending}
                </p>
              </div>

              <div className="rounded-xl border border-slate-200 bg-white p-3">
                <p className="text-[10.5px] font-bold uppercase text-slate-500">
                  DS vs Reguler
                </p>
                <p className="mt-0.5 font-mono text-xl font-extrabold tabular-nums">
                  <span className="text-[#00529B]">
                    {data.summary.dsPending}
                  </span>
                  <span className="mx-1 text-slate-300">/</span>
                  <span className="text-[#107C41]">
                    {data.summary.regPending}
                  </span>
                </p>
                <p className="text-[11px] font-semibold text-slate-500">
                  Pending DS / REG
                </p>
              </div>

              <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-3">
                <p className="text-[10.5px] font-bold uppercase text-emerald-900">
                  AC TemPad
                </p>
                <p className="mt-0.5 font-mono text-xl font-extrabold tabular-nums text-emerald-800">
                  {data.summary.activeAcCount}{" "}
                  <span className="text-xs font-bold text-rose-700">
                    ({data.summary.neverOpenedAcCount} off)
                  </span>
                </p>
                <p className="text-[11px] font-semibold text-emerald-900/80">
                  Aktif / Belum buka
                </p>
              </div>
            </div>
          )}

          {/* Collapsible Visual Charts on Mobile */}
          {data && (
            <div className="space-y-2.5">
              <button
                type="button"
                onClick={() => setShowMobileCharts((v) => !v)}
                className="flex h-11 w-full cursor-pointer items-center justify-between rounded-xl border border-slate-200 bg-white px-3.5 text-xs font-extrabold text-slate-800 active:bg-slate-50"
              >
                <span className="inline-flex items-center gap-2">
                  <BarChart3 className="h-4 w-4 text-[#00529B]" />
                  <span>
                    {showMobileCharts
                      ? "Sembunyikan Grafik Ringkas"
                      : "Lihat Grafik Ringkas"}
                  </span>
                </span>
                {showMobileCharts ? (
                  <ChevronUp className="h-4 w-4 text-slate-500" />
                ) : (
                  <ChevronDown className="h-4 w-4 text-slate-500" />
                )}
              </button>

              {showMobileCharts && (
                <CorpVisualAnalytics
                  level={effectiveLevel}
                  summary={data.summary}
                  rankItems={rankItems}
                  onSelectRankItem={(item) => {
                    const found = (data.items ?? []).find(
                      (r) => String(r.key ?? "") === item.key
                    );
                    navigateToItem({
                      key: item.key,
                      region: found?.region ? String(found.region) : undefined,
                      cabang: found?.cabang ? String(found.cabang) : undefined,
                    });
                  }}
                />
              )}
            </div>
          )}

          {/* Mobile Search + Copy */}
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Cari cabang, AC, toko..."
                className="h-11 w-full rounded-xl border border-slate-300 bg-white pl-9 pr-3 text-sm font-medium text-slate-900 focus-visible:outline-2 focus-visible:outline-[#00529B]"
              />
            </div>
            <button
              type="button"
              disabled={!data}
              onClick={() => void handleCopySummary()}
              aria-label="Salin ringkasan teks"
              className="flex h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 text-xs font-bold text-slate-700 active:bg-slate-100"
            >
              {copiedSummary ? (
                <Check className="h-4 w-4 text-[#107C41]" />
              ) : (
                <Copy className="h-4 w-4 text-slate-500" />
              )}
              <span>{copiedSummary ? "Disalin" : "Salin"}</span>
            </button>
          </div>

          {/* Mobile Reflowed Action Cards */}
          {loading && !data ? (
            <div className="flex items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white py-12 text-xs font-bold text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin text-[#00529B]" />
              <span>Memuat data...</span>
            </div>
          ) : effectiveLevel === "ac" ? (
            <div className="space-y-2.5">
              {sortedItems.map((item) => {
                const daySla =
                  typeof item.daySla === "number" ? item.daySla : null;
                const isDone = Boolean(item.isDone);
                return (
                  <article
                    key={String(item.id)}
                    className="space-y-2 rounded-xl border border-slate-200 bg-white p-3.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-xs font-extrabold text-slate-900">
                          <span className="font-mono text-[#00529B]">
                            {String(item.kodeToko ?? "-")}
                          </span>{" "}
                          {String(item.namaToko ?? "-")}
                        </p>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px] font-bold text-slate-600">
                          <span>{String(item.shipment ?? "-")}</span>
                          {String(item.orderType ?? "")
                            .replace(/[\s_-]+/g, "")
                            .toUpperCase()
                            .includes("TAGI") && (
                            <span
                              title="Order Type: TAG I"
                              className="inline-flex -rotate-1 items-center rounded border border-indigo-900 bg-indigo-600 px-1.5 py-0.25 text-[9px] font-black tracking-wide text-white"
                            >
                              TAG I
                            </span>
                          )}
                        </div>
                      </div>
                      {daySla !== null && daySla >= 1 ? (
                        <span className="shrink-0 rounded-md bg-rose-100 px-2 py-0.5 font-mono text-[11px] font-extrabold text-rose-800">
                          ⚠️ {daySla} Hr
                        </span>
                      ) : (
                        <span className="shrink-0 rounded-md bg-slate-100 px-2 py-0.5 text-[10.5px] font-bold text-slate-700">
                          {String(item.sla ?? "-")}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span className="rounded bg-blue-50 px-1.5 py-0.5 font-extrabold text-[#00529B]">
                        {String(item.tipe ?? "REG")}
                      </span>
                      <span
                        className={`rounded px-2 py-0.5 font-bold ${
                          isDone
                            ? "bg-emerald-50 text-emerald-800"
                            : "bg-amber-50 text-amber-900"
                        }`}
                      >
                        {String(item.status ?? "Belum")}
                      </span>
                      {Boolean(item.grouping) && (
                        <span className="font-semibold text-slate-600">
                          • {String(item.grouping)}
                        </span>
                      )}
                    </div>

                    {Boolean(item.kendala) && (
                      <p className="rounded-lg bg-slate-50 px-2.5 py-1.5 text-xs text-slate-700">
                        {String(item.kendala)}
                      </p>
                    )}

                    <p className="text-[11px] font-medium text-slate-500">
                      Respon: {String(item.updatedBy || "Belum ada respon")}
                    </p>
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="space-y-2.5">
              {sortedItems.map((row) => {
                const key = String(row.key ?? "");
                const label = String(row.label ?? key);
                const pending = Number(row.pending ?? 0);
                const total = Number(row.total ?? 0);
                const pct = Number(row.completionPct ?? 0);
                const dsPending = Number(row.dsPending ?? 0);
                const regPending = Number(row.regPending ?? 0);
                const daySlaPending = Number(row.daySlaPending ?? 0);

                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() =>
                      navigateToItem({
                        key,
                        region: row.region ? String(row.region) : undefined,
                        cabang: row.cabang ? String(row.cabang) : undefined,
                      })
                    }
                    className="block w-full cursor-pointer rounded-xl border border-slate-200 bg-white p-3.5 text-left active:bg-slate-50"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-extrabold text-slate-900">
                          {label}
                        </p>
                        <p className="mt-0.5 text-[11px] font-medium text-slate-500">
                          {effectiveLevel === "nasional"
                            ? `${Number(row.branchCount ?? 0)} Cabang • ${Number(row.acCount ?? 0)} AC`
                            : effectiveLevel === "region"
                              ? `PIC ${String(row.pic ?? "-")} • ${Number(row.storeCount ?? 0)} Toko`
                              : `AM ${String(row.namaAm ?? "-")} • ${Number(row.storeCount ?? 0)} Toko`}
                        </p>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <div className="text-right font-mono tabular-nums">
                          <span className="block text-base leading-none font-extrabold text-rose-700">
                            {pending.toLocaleString("id-ID")}
                          </span>
                          <span className="text-[10px] font-semibold text-slate-400">
                            / {total}
                          </span>
                        </div>
                        <ChevronRight className="h-4 w-4 text-slate-400" />
                      </div>
                    </div>

                    {/* Progress bar */}
                    <div className="mt-2.5 flex items-center gap-2">
                      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100">
                        <div
                          style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                          className={`h-full rounded-full ${
                            pct >= 75
                              ? "bg-[#107C41]"
                              : pct >= 40
                                ? "bg-[#00529B]"
                                : "bg-amber-500"
                          }`}
                        />
                      </div>
                      <span className="font-mono text-[11px] font-extrabold tabular-nums text-slate-700">
                        {pct}%
                      </span>
                    </div>

                    {/* Chips */}
                    <div className="mt-2.5 flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                      <div className="flex items-center gap-2 font-mono font-bold tabular-nums">
                        <span className="text-[#00529B]">DS {dsPending}</span>
                        <span className="text-[#107C41]">REG {regPending}</span>
                        {daySlaPending > 0 && (
                          <span className="rounded bg-rose-100 px-1.5 py-0.5 text-rose-800">
                            ⚠️ {daySlaPending}
                          </span>
                        )}
                      </div>

                      {effectiveLevel === "cabang" ? (
                        row.tempadOpenedToday ? (
                          <span className="inline-flex items-center gap-1 rounded bg-emerald-50 px-1.5 py-0.5 font-mono font-bold text-emerald-800">
                            <Clock className="h-3 w-3" />
                            {String(row.tempadDurationLabel ?? "Aktif")}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded bg-rose-50 px-1.5 py-0.5 font-bold text-rose-800">
                            <EyeOff className="h-3 w-3" />
                            Belum Buka
                          </span>
                        )
                      ) : (
                        <span className="font-mono font-bold text-emerald-800">
                          AC {Number(row.activeAcCount ?? 0)}/
                          {Number(row.acCount ?? 0)}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </main>

        {/* Mobile Sticky Bottom Filter Bar */}
        <div className="safe-bottom-bar fixed inset-x-0 bottom-0 z-20 flex items-center justify-between gap-2 border-t border-slate-200 bg-white pt-2.5">
          <div className="grid flex-1 grid-cols-3 gap-1 rounded-xl bg-slate-100 p-1">
            {(["ALL", "DS", "REG"] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTipe(t)}
                className={`h-9 cursor-pointer rounded-lg text-xs font-extrabold transition ${
                  tipe === t
                    ? "bg-[#00529B] text-white"
                    : "text-slate-600"
                }`}
              >
                {t === "ALL" ? "Semua" : t}
              </button>
            ))}
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={() => void fetchHierarchy()}
            aria-label="Segarkan data"
            className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-xl bg-[#00529B] text-white active:bg-[#003F7A]"
          >
            <RefreshCw
              className={`h-4 w-4 ${loading ? "animate-spin" : ""}`}
            />
          </button>
        </div>
      </div>
    </div>
  );
}
