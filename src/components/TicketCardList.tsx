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
    setTimeout(() => setCopiedId((cur) => (cur === ticket.id ? null : cur)), 1500);
  }

  return (
    <div className="space-y-3">
      {tickets.map((ticket) => {
        const isSelected = selectedIds.includes(ticket.id);
        const hasReport = Boolean(ticket.updated_by || ticket.status !== "Belum");

        return (
          <article
            key={ticket.id}
            className={`rounded-xl border-2 border-zinc-900 p-4 transition-all nb-shadow-sm ${
              isSelected ? "bg-blue-50" : "bg-white"
            }`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <input
                  type="checkbox"
                  checked={isSelected}
                  onChange={() => onToggleSelect(ticket.id)}
                  aria-label={`Pilih ${ticket.shipment}`}
                  className="mt-1 h-5 w-5 cursor-pointer accent-[#00529B]"
                />
                <div>
                  {showStoreInfo && (
                    <p className="mb-1 text-xs font-extrabold text-[#00529B]">
                      [{ticket.kode_toko}] {ticket.nama_toko}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-base font-black text-zinc-900">
                      {ticket.shipment}
                    </span>
                    <button
                      type="button"
                      onClick={() => copyShipment(ticket)}
                      className="inline-flex items-center gap-1 rounded-md border border-zinc-400 bg-[#FFFDF5] px-2 py-0.5 text-xs font-bold text-zinc-700"
                    >
                      {copiedId === ticket.id ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-[#10B981]" />
                          Disalin
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          Salin
                        </>
                      )}
                    </button>
                    <span className="rounded border border-zinc-900 bg-[#FFD100] px-2 py-0.5 text-xs font-extrabold text-zinc-900">
                      {ticket.tipe}
                    </span>
                  </div>

                  <p className="mt-1 text-base font-bold text-zinc-900">
                    {ticket.nama_konsumen || "-"}
                  </p>
                  <p className="text-sm text-zinc-600">
                    {ticket.payment || "-"} • Update Pusat:{" "}
                    <strong>{ticket.last_jam || ticket.jam}</strong>
                    {(ticket.jam_count ?? 1) > 1 && (
                      <span className="ml-1.5 inline-flex items-center gap-1 font-bold text-[#00529B]">
                        <History className="h-3.5 w-3.5" />
                        Muncul {ticket.jam_count}x
                      </span>
                    )}
                  </p>
                </div>
              </div>

              <div className="flex flex-col items-end gap-1.5">
                <SlaBadge sla={ticket.sla} />
                <SyncSourceBadge
                  status={ticket.status}
                  updatedBy={ticket.updated_by}
                />
              </div>
            </div>

            {(ticket.grouping || ticket.kondisi_motor || ticket.kendala) && (
              <div className="mt-3 rounded-xl border border-zinc-400 bg-[#FFFDF5] p-3 text-sm text-zinc-800">
                <div className="flex flex-wrap gap-2 text-xs font-extrabold text-zinc-700">
                  {ticket.grouping && (
                    <span className="rounded bg-white px-2 py-0.5 border border-zinc-300">
                      Alasan: {ticket.grouping}
                    </span>
                  )}
                  {ticket.kondisi_motor && (
                    <span className="rounded bg-white px-2 py-0.5 border border-zinc-300">
                      Motor: {ticket.kondisi_motor}
                    </span>
                  )}
                </div>
                {ticket.kendala && (
                  <p className="mt-1.5 flex items-start gap-1.5 text-sm">
                    <MessageSquare className="mt-0.5 h-4 w-4 shrink-0 text-zinc-500" />
                    <span>{ticket.kendala}</span>
                  </p>
                )}
              </div>
            )}

            {ticket.previous_report_summary && (
              <p className="mt-2 rounded-lg border border-amber-400 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-900">
                Sudah pernah dilaporkan di jam {ticket.previous_report_summary.jam}:{" "}
                {ticket.previous_report_summary.status}
                {ticket.previous_report_summary.kendala
                  ? ` — ${ticket.previous_report_summary.kendala}`
                  : ""}
              </p>
            )}

            <div className="mt-3">
              <button
                type="button"
                onClick={() => onOpenReport(ticket)}
                className={`flex w-full items-center justify-center gap-2 rounded-xl border-2 border-zinc-900 px-4 py-3 text-base font-extrabold transition-all active:translate-x-[2px] active:translate-y-[2px] ${
                  hasReport
                    ? "bg-white text-zinc-900 hover:bg-zinc-100"
                    : "bg-[#00529B] text-white hover:bg-blue-800"
                }`}
              >
                <Edit3 className="h-5 w-5" />
                <span>
                  {hasReport
                    ? "Perbarui Alasan / Laporan"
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
