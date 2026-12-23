"use client";

import { useMemo } from "react";
import { AlertTriangle, CheckCircle2, Eye, EyeOff } from "lucide-react";

export interface CorpSummaryMetrics {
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

export interface CorpChartRankItem {
  key: string;
  label: string;
  pending: number;
  total: number;
  dsPending: number;
  regPending: number;
  daySlaPending: number;
  completionPct: number;
}

interface CorpVisualAnalyticsProps {
  level: "nasional" | "region" | "cabang" | "ac";
  summary: CorpSummaryMetrics;
  rankItems: CorpChartRankItem[];
  onSelectRankItem?: (item: CorpChartRankItem) => void;
}

export function CorpVisualAnalytics({
  level,
  summary,
  rankItems,
  onSelectRankItem,
}: CorpVisualAnalyticsProps) {
  // SVG Donut math for Completion %
  const radius = 38;
  const circumference = 2 * Math.PI * radius;
  const clampedPct = Math.max(0, Math.min(100, summary.completionPct));
  const strokeDashoffset = circumference - (clampedPct / 100) * circumference;

  const dsShare =
    summary.pending > 0
      ? Math.round((summary.dsPending / summary.pending) * 100)
      : 0;
  const regShare = summary.pending > 0 ? 100 - dsShare : 0;

  // SLA breakdown proportions
  const under12hPending = Math.max(
    0,
    summary.pending - summary.daySlaPending - summary.over12hPending
  );
  const daySlaPct =
    summary.pending > 0
      ? Math.round((summary.daySlaPending / summary.pending) * 100)
      : 0;
  const over12hPct =
    summary.pending > 0
      ? Math.round((summary.over12hPending / summary.pending) * 100)
      : 0;
  const under12hPct = Math.max(0, 100 - daySlaPct - over12hPct);

  // AC TemPad Compliance
  const totalMonitoredAc = summary.activeAcCount + summary.neverOpenedAcCount;
  const acCompliancePct =
    totalMonitoredAc > 0
      ? Math.round((summary.activeAcCount / totalMonitoredAc) * 100)
      : 0;

  // Top 6 items for horizontal ranking bar chart
  const topRank = useMemo(() => {
    return [...rankItems]
      .sort((a, b) => b.pending - a.pending || b.daySlaPending - a.daySlaPending)
      .slice(0, 6);
  }, [rankItems]);

  const maxPending = Math.max(1, ...topRank.map((r) => r.pending));

  const rankTitle =
    level === "nasional"
      ? "Sebaran Pendingan per Region"
      : level === "region"
        ? "Top 6 Cabang Pending Tertinggi"
        : "Top 6 AC Pending Tertinggi";

  return (
    <section
      aria-label="Ringkasan Visual & Grafik"
      className="grid grid-cols-1 gap-4 lg:grid-cols-12"
    >
      {/* Panel 1: Penyelesaian & Komposisi DS vs Reguler */}
      <div className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-4 lg:col-span-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-[11px] font-bold tracking-wider uppercase text-slate-500">
              Status Penyelesaian
            </p>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-3xl font-extrabold tracking-tight tabular-nums text-slate-900">
                {summary.pending.toLocaleString("id-ID")}
              </span>
              <span className="text-xs font-bold text-rose-700">Pending</span>
            </div>
            <p className="mt-0.5 text-xs font-medium text-slate-600">
              <span className="font-mono font-bold tabular-nums text-emerald-700">
                {summary.done.toLocaleString("id-ID")}
              </span>{" "}
              selesai dari{" "}
              <span className="font-mono font-bold tabular-nums text-slate-800">
                {summary.total.toLocaleString("id-ID")}
              </span>{" "}
              order
            </p>
          </div>

          {/* Crisp SVG Donut Ring */}
          <div className="relative flex h-24 w-24 shrink-0 items-center justify-center">
            <svg
              viewBox="0 0 96 96"
              className="h-full w-full -rotate-90"
              role="img"
              aria-label={`Tingkat penyelesaian ${clampedPct}%`}
            >
              <circle
                cx="48"
                cy="48"
                r={radius}
                fill="none"
                stroke="#E2E8F0"
                strokeWidth="9"
              />
              <circle
                cx="48"
                cy="48"
                r={radius}
                fill="none"
                stroke={clampedPct >= 75 ? "#107C41" : clampedPct >= 40 ? "#00529B" : "#E31E24"}
                strokeWidth="9"
                strokeLinecap="round"
                strokeDasharray={circumference}
                strokeDashoffset={strokeDashoffset}
              />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center">
              <span className="font-mono text-base font-extrabold tabular-nums text-slate-900">
                {clampedPct}%
              </span>
              <span className="text-[9.5px] font-bold uppercase text-slate-500">
                Selesai
              </span>
            </div>
          </div>
        </div>

        {/* DS vs REG Split Proportion Bar */}
        <div className="mt-4 space-y-2 border-t border-slate-100 pt-3">
          <div className="flex items-center justify-between text-xs font-bold">
            <span className="flex items-center gap-1.5 text-[#00529B]">
              <span className="h-2.5 w-2.5 rounded-xs bg-[#00529B]" />
              DS:{" "}
              <span className="font-mono tabular-nums">
                {summary.dsPending.toLocaleString("id-ID")}
              </span>{" "}
              <span className="text-[11px] font-semibold text-slate-500">
                ({dsShare}%)
              </span>
            </span>
            <span className="flex items-center gap-1.5 text-[#107C41]">
              <span className="h-2.5 w-2.5 rounded-xs bg-[#107C41]" />
              REG:{" "}
              <span className="font-mono tabular-nums">
                {summary.regPending.toLocaleString("id-ID")}
              </span>{" "}
              <span className="text-[11px] font-semibold text-slate-500">
                ({regShare}%)
              </span>
            </span>
          </div>
          <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
            {summary.pending > 0 ? (
              <>
                <div
                  style={{ width: `${dsShare}%` }}
                  className="h-full bg-[#00529B] transition-all"
                  title={`Digital Store: ${summary.dsPending} (${dsShare}%)`}
                />
                <div
                  style={{ width: `${regShare}%` }}
                  className="h-full bg-[#107C41] transition-all"
                  title={`Reguler: ${summary.regPending} (${regShare}%)`}
                />
              </>
            ) : (
              <div className="h-full w-full bg-emerald-200" />
            )}
          </div>
        </div>
      </div>

      {/* Panel 2: Grafik Ranking Horizontal (Hanya untuk level nasional/region/cabang) */}
      {level !== "ac" ? (
        <div className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-4 lg:col-span-5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <p className="text-[11px] font-bold tracking-wider uppercase text-slate-500">
                {rankTitle}
              </p>
              <p className="text-[11px] font-medium text-slate-500">
                Klik batang untuk langsung masuk detail
              </p>
            </div>
            <div className="flex items-center gap-2 text-[10.5px] font-bold text-slate-600">
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-xs bg-[#00529B]" />
                DS
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-xs bg-[#107C41]" />
                REG
              </span>
            </div>
          </div>

          {topRank.length === 0 ? (
            <div className="flex flex-1 items-center justify-center py-6 text-xs font-semibold text-slate-500">
              Belum ada pendingan pada cakupan ini.
            </div>
          ) : (
            <div className="mt-3 space-y-2.5">
              {topRank.map((item) => {
                const totalW = Math.max(
                  4,
                  Math.round((item.pending / maxPending) * 100)
                );
                const dsInner =
                  item.pending > 0
                    ? Math.round((item.dsPending / item.pending) * 100)
                    : 0;
                const cleanLabel = item.label.replace(/^DC\s+/i, "");

                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => onSelectRankItem?.(item)}
                    className="group block w-full cursor-pointer rounded-lg p-1 text-left transition hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-[#00529B]"
                  >
                    <div className="mb-1 flex items-center justify-between gap-2 text-xs">
                      <span className="truncate font-bold text-slate-800 group-hover:text-[#00529B]">
                        {cleanLabel}
                      </span>
                      <div className="flex shrink-0 items-center gap-2 font-mono tabular-nums">
                        {item.daySlaPending > 0 && (
                          <span className="rounded bg-rose-50 px-1.5 py-0.5 text-[10px] font-extrabold text-rose-700">
                            ⚠️ {item.daySlaPending}
                          </span>
                        )}
                        <span className="font-extrabold text-slate-900">
                          {item.pending.toLocaleString("id-ID")}
                        </span>
                      </div>
                    </div>
                    <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
                      <div
                        style={{ width: `${totalW}%` }}
                        className="flex h-full overflow-hidden rounded-full"
                      >
                        <div
                          style={{ width: `${dsInner}%` }}
                          className="h-full bg-[#00529B]"
                        />
                        <div
                          style={{ width: `${100 - dsInner}%` }}
                          className="h-full bg-[#107C41]"
                        />
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ) : null}

      {/* Panel 3: Risiko SLA & Kepatuhan TemPad AC */}
      <div
        className={`flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-4 ${
          level === "ac" ? "lg:col-span-8" : "lg:col-span-3"
        }`}
      >
        <div>
          <p className="text-[11px] font-bold tracking-wider uppercase text-slate-500">
            Risiko SLA &amp; Kedisiplinan AC
          </p>

          {/* SLA Stacked Bar */}
          <div className="mt-3 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1 font-bold text-rose-700">
                <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                Day SLA (≥ 1 Hari)
              </span>
              <span className="font-mono font-extrabold tabular-nums text-rose-700">
                {summary.daySlaPending.toLocaleString("id-ID")}
              </span>
            </div>
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-amber-800">
                &gt; 12 Jam (Hari Ini)
              </span>
              <span className="font-mono font-bold tabular-nums text-amber-800">
                {summary.over12hPending.toLocaleString("id-ID")}
              </span>
            </div>
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-600">
                &lt; 12 Jam (Normal)
              </span>
              <span className="font-mono font-bold tabular-nums text-slate-700">
                {under12hPending.toLocaleString("id-ID")}
              </span>
            </div>

            <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-slate-100 pt-0">
              {summary.pending > 0 ? (
                <>
                  <div
                    style={{ width: `${daySlaPct}%` }}
                    className="h-full bg-[#E31E24]"
                    title={`Day SLA: ${summary.daySlaPending}`}
                  />
                  <div
                    style={{ width: `${over12hPct}%` }}
                    className="h-full bg-amber-500"
                    title={`> 12 Jam: ${summary.over12hPending}`}
                  />
                  <div
                    style={{ width: `${under12hPct}%` }}
                    className="h-full bg-slate-400"
                    title={`< 12 Jam: ${under12hPending}`}
                  />
                </>
              ) : (
                <div className="h-full w-full bg-emerald-200" />
              )}
            </div>
          </div>
        </div>

        {/* AC Compliance Block */}
        <div className="mt-4 space-y-2 border-t border-slate-100 pt-3">
          <div className="flex items-center justify-between text-xs">
            <span className="font-bold text-slate-700">Kepatuhan Buka TemPad</span>
            <span className="font-mono font-extrabold tabular-nums text-[#107C41]">
              {acCompliancePct}%
            </span>
          </div>
          <div className="flex h-2 w-full overflow-hidden rounded-full bg-slate-100">
            <div
              style={{ width: `${acCompliancePct}%` }}
              className="h-full bg-[#107C41]"
            />
          </div>
          <div className="flex items-center justify-between text-[11px] font-semibold">
            <span className="inline-flex items-center gap-1 text-emerald-800">
              <Eye className="h-3 w-3" aria-hidden="true" />
              {summary.activeAcCount} AC Aktif
            </span>
            <span className="inline-flex items-center gap-1 text-rose-700">
              {summary.neverOpenedAcCount > 0 ? (
                <EyeOff className="h-3 w-3" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="h-3 w-3 text-emerald-700" aria-hidden="true" />
              )}
              {summary.neverOpenedAcCount} Belum Buka
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
