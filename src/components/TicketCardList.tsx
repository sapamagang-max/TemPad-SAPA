"use client";

import { useState } from "react";
import { Check, Copy, Edit3, History, MessageSquare } from "lucide-react";
import { SlaBadge } from "@/components/SlaBadge";
import { SyncSourceBadge } from "@/components/SyncSourceBadge";
import type { MonitoringTicket } from "@/types/database";

interface TicketCardListProps {
  tickets: MonitoringTicket[];
  selectedIds: number[];
  showStoreInfo?: boolean;
  onToggleSelect: (id: number) => void;
  onOpenReport: (ticket: MonitoringTicket) => void;
}

export function TicketCardList({
  tickets,
  selectedIds,
  showStoreInfo = false,
  onToggleSelect,
  onOpenReport,
}: TicketCardListProps) {
  const [copiedId, setCopiedId] = useState<number | null>(null);

  function copyShipment(ticket: MonitoringTicket) {
    navigator.clipboard?.writeText(ticket.shipment).catch(() => {});
    setCopiedId(ticket.id);
    setTimeout(
      () => setCopiedId((cur) => (cur === ticket.id ? null : cur)),
      1500
    );
  }

  return (
    <div className="space-y-2.5">
      {tickets.map((ticket, index) => {
        const isSelected = selectedIds.includes(ticket.id);
        const hasReport = Boolean(
          ticket.updated_by || ticket.status !== "Belum"
        );

        return (
          <article
            key={ticket.id}
            className={`overflow-hidden rounded-lg border transition-colors ${
              isSelected
                ? "border-[#1A73E8] bg-blue-50/40 ring-1 ring-[#1A73E8]"
                : "border-slate-300 bg-white"
            } shadow-xs`}
          >
            {/* Header Baris ala Spreadsheet */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-2">
              <label className="inline-flex cursor-pointer items-center gap-2">
                <span className="rounded bg-slate-200 px-1.5 py-0.5 font-mono text-[11px] font-bold text-slate-600">
                  #{index + 1}
                </span>
                <input
                  type="checkbox"
                  checked={isSelected}
                  onChange={() => onToggleSelect(ticket.id)}
                  aria-label={`Pilih ${ticket.shipment}`}
                  className="h-4 w-4 cursor-pointer accent-[#107C41]"
                />
                <SyncSourceBadge
                  status={ticket.status}
                  updatedBy={ticket.updated_by}
                />
              </label>

              <SlaBadge sla={ticket.sla} />
            </div>

            {/* Isi Sel */}
            <div className="p-3.5">
              {showStoreInfo && (
                <p className="mb-1 text-xs font-bold text-[#107C41]">
                  [{ticket.kode_toko}] {ticket.nama_toko}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <span className="break-all font-mono text-base font-bold text-slate-900">
                  {ticket.shipment}
                </span>
                <button
                  type="button"
                  onClick={() => copyShipment(ticket)}
                  className="inline-flex items-center gap-1 rounded border border-slate-300 bg-slate-50 px-2 py-0.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  {copiedId === ticket.id ? (
                    <>
                      <Check className="h-3 w-3 text-[#107C41]" />
                      Disalin
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      Salin
                    </>
                  )}
                </button>
                <span className="rounded border border-slate-300 bg-slate-100 px-1.5 py-0.5 text-[11px] font-bold text-slate-700">
                  {ticket.tipe}
                </span>
              </div>

              <p className="mt-1.5 text-base font-bold text-slate-900">
                {ticket.nama_konsumen || "-"}
              </p>
              <p className="text-xs text-slate-500">
                {ticket.payment || "-"} • Jam{" "}
                <strong className="text-slate-700">
                  {ticket.last_jam || ticket.jam}
                </strong>
                {(ticket.jam_count ?? 1) > 1 && (
                  <span className="ml-1.5 inline-flex items-center gap-1 font-semibold text-[#1A73E8]">
                    <History className="h-3 w-3" />
                    Muncul {ticket.jam_count}x
                  </span>
                )}
              </p>

              {(ticket.grouping || ticket.kondisi_motor || ticket.kendala) && (
                <div className="mt-2.5 rounded-md border border-slate-200 bg-slate-50 p-2.5 text-xs text-slate-700">
                  <div className="flex flex-wrap gap-1.5 font-semibold">
                    {ticket.grouping && (
                      <span className="rounded border border-slate-300 bg-white px-2 py-0.5">
                        Alasan: {ticket.grouping}
                      </span>
                    )}
                    {ticket.kondisi_motor && (
                      <span className="rounded border border-slate-300 bg-white px-2 py-0.5">
                        Motor: {ticket.kondisi_motor}
                      </span>
                    )}
                  </div>
                  {ticket.kendala && (
                    <p className="mt-1.5 flex items-start gap-1.5 text-slate-700">
                      <MessageSquare className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
                      <span>{ticket.kendala}</span>
                    </p>
                  )}
                </div>
              )}

              {ticket.previous_report_summary && (
                <p className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-medium text-amber-900">
                  Riwayat jam {ticket.previous_report_summary.jam}:{" "}
                  {ticket.previous_report_summary.status}
                  {ticket.previous_report_summary.kendala
                    ? ` — ${ticket.previous_report_summary.kendala}`
                    : ""}
                </p>
              )}

              <button
                type="button"
                onClick={() => onOpenReport(ticket)}
                className={`mt-3 flex w-full items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-sm font-bold transition-colors ${
                  hasReport
                    ? "border border-slate-300 bg-slate-50 text-slate-800 hover:bg-slate-100"
                    : "bg-[#107C41] text-white hover:bg-[#0B5A30]"
                }`}
              >
                <Edit3 className="h-4 w-4" />
                <span>
                  {hasReport
                    ? "Ubah Alasan / Laporan"
                    : "Isi Alasan Keterlambatan"}
                </span>
              </button>
            </div>
          </article>
        );
      })}
    </div>
  );
}
