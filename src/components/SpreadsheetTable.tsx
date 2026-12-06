"use client";

import { useState } from "react";
import { Check, Copy, Edit3, History, Loader2, Save } from "lucide-react";
import { SlaBadge } from "@/components/SlaBadge";
import { SyncSourceBadge } from "@/components/SyncSourceBadge";
import type {
  DropdownOptionsMap,
  ReportPayload,
} from "@/components/ReportDrawer";
import type { MonitoringTicket } from "@/types/database";

interface RowDraft {
  status: string;
  grouping: string;
  kondisi_motor: string;
  jumlah_personil: string;
  kendala: string;
}

interface SpreadsheetTableProps {
  tickets: MonitoringTicket[];
  options: DropdownOptionsMap;
  selectedIds: number[];
  showStoreColumn?: boolean;
  onToggleSelect: (id: number) => void;
  onToggleSelectAll: () => void;
  onSaveRow: (ticket: MonitoringTicket, payload: ReportPayload) => Promise<void>;
  onOpenDetail: (ticket: MonitoringTicket) => void;
}

function buildInitialDraft(ticket: MonitoringTicket): RowDraft {
  return {
    status:
      ticket.status && ticket.status !== "Belum" ? ticket.status : "Proses",
    grouping: ticket.grouping ?? "",
    kondisi_motor: ticket.kondisi_motor ?? "",
    jumlah_personil:
      typeof ticket.jumlah_personil === "number"
        ? String(ticket.jumlah_personil)
        : "",
    kendala: ticket.kendala ?? "",
  };
}

export function SpreadsheetTable({
  tickets,
  options,
  selectedIds,
  showStoreColumn = false,
  onToggleSelect,
  onToggleSelectAll,
  onSaveRow,
  onOpenDetail,
}: SpreadsheetTableProps) {
  const [drafts, setDrafts] = useState<Record<number, RowDraft>>({});
  const [savingIds, setSavingIds] = useState<Record<number, boolean>>({});
  const [savedIds, setSavedIds] = useState<Record<number, boolean>>({});
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [savingAll, setSavingAll] = useState(false);

  const allSelected =
    tickets.length > 0 && tickets.every((t) => selectedIds.includes(t.id));

  const dirtyTickets = tickets.filter((t) => Boolean(drafts[t.id]));

  function getRowDraft(ticket: MonitoringTicket): RowDraft {
    return drafts[ticket.id] ?? buildInitialDraft(ticket);
  }

  function updateField(
    ticket: MonitoringTicket,
    field: keyof RowDraft,
    value: string
  ) {
    setDrafts((prev) => ({
      ...prev,
      [ticket.id]: {
        ...(prev[ticket.id] ?? buildInitialDraft(ticket)),
        [field]: value,
      },
    }));
    setSavedIds((prev) => {
      if (!prev[ticket.id]) return prev;
      const next = { ...prev };
      delete next[ticket.id];
      return next;
    });
  }

  async function saveSingleRow(ticket: MonitoringTicket) {
    const draft = getRowDraft(ticket);
    const parsedPersonil =
      draft.jumlah_personil.trim() === ""
        ? null
        : Number(draft.jumlah_personil.trim());

    if (
      parsedPersonil !== null &&
      (!Number.isInteger(parsedPersonil) ||
        parsedPersonil < 0 ||
        parsedPersonil > 99)
    ) {
      alert("Jumlah personil harus angka bulat 0–99.");
      return;
    }

    setSavingIds((prev) => ({ ...prev, [ticket.id]: true }));
    try {
      await onSaveRow(ticket, {
        status: draft.status || "Proses",
        grouping: draft.grouping || null,
        kondisi_motor: draft.kondisi_motor || null,
        jumlah_personil: parsedPersonil,
        nama_pejabat: null,
        kendala: draft.kendala || null,
      });

      setDrafts((prev) => {
        const next = { ...prev };
        delete next[ticket.id];
        return next;
      });
      setSavedIds((prev) => ({ ...prev, [ticket.id]: true }));
    } finally {
      setSavingIds((prev) => ({ ...prev, [ticket.id]: false }));
    }
  }

  async function saveAllDirtyRows() {
    if (dirtyTickets.length === 0) return;
    setSavingAll(true);
    try {
      for (const ticket of dirtyTickets) {
        await saveSingleRow(ticket);
      }
    } finally {
      setSavingAll(false);
    }
  }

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
      {dirtyTickets.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2.5">
          <p className="text-xs font-bold text-amber-950">
            Ada <strong>{dirtyTickets.length} baris</strong> yang sudah diubah
            dan belum disimpan ke SistemSAPA.
          </p>
          <button
            type="button"
            onClick={saveAllDirtyRows}
            disabled={savingAll}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#107C41] px-4 py-1.5 text-xs font-bold text-white hover:bg-[#0B5A30] disabled:opacity-60"
          >
            {savingAll ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            <span>Simpan Semua ({dirtyTickets.length})</span>
          </button>
        </div>
      )}

      <div className="max-h-[72vh] overflow-auto rounded-lg border border-slate-300 bg-white shadow-xs">
        <table className="w-full min-w-[980px] border-collapse text-left text-[13px]">
          <thead className="sticky top-0 z-10">
            <tr className="border-b border-slate-300 bg-slate-100 text-[11px] font-bold uppercase text-slate-600">
              <th className="w-9 border-r border-slate-300 p-2 text-center">
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={onToggleSelectAll}
                  aria-label="Pilih semua baris"
                  className="h-4 w-4 cursor-pointer accent-[#107C41]"
                />
              </th>
              <th className="w-10 border-r border-slate-300 p-2 text-center">
                #
              </th>
              {showStoreColumn && (
                <th className="min-w-[130px] border-r border-slate-300 px-2.5 py-2">
                  Toko
                </th>
              )}
              <th className="min-w-[180px] border-r border-slate-300 px-2.5 py-2">
                No. Shipment &amp; Konsumen
              </th>
              <th className="min-w-[115px] border-r border-slate-300 px-2.5 py-2">
                Lama Tertunda
              </th>
              <th className="min-w-[160px] border-r border-slate-300 px-2.5 py-2">
                Status
              </th>
              <th className="min-w-[195px] border-r border-slate-300 px-2.5 py-2">
                Alasan Telat
              </th>
              <th className="min-w-[165px] border-r border-slate-300 px-2.5 py-2">
                Kondisi Motor
              </th>
              <th className="w-20 border-r border-slate-300 px-2 py-2 text-center">
                Personil
              </th>
              <th className="min-w-[200px] border-r border-slate-300 px-2.5 py-2">
                Keterangan
              </th>
              <th className="w-32 px-2 py-2 text-center">Aksi</th>
            </tr>
          </thead>

          <tbody>
            {tickets.map((ticket, index) => {
              const draft = getRowDraft(ticket);
              const isDirty = Boolean(drafts[ticket.id]);
              const isSaving = Boolean(savingIds[ticket.id]);
              const isSaved = Boolean(savedIds[ticket.id]);
              const isSelected = selectedIds.includes(ticket.id);

              return (
                <tr
                  key={ticket.id}
                  className={`border-b border-slate-200 transition-colors ${
                    isDirty
                      ? "bg-amber-50/70"
                      : isSelected
                        ? "bg-blue-50/60"
                        : index % 2 === 0
                          ? "bg-white"
                          : "bg-slate-50/40"
                  } hover:bg-emerald-50/40`}
                >
                  <td className="border-r border-slate-200 p-2 text-center align-middle">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => onToggleSelect(ticket.id)}
                      aria-label={`Pilih ${ticket.shipment}`}
                      className="h-4 w-4 cursor-pointer accent-[#107C41]"
                    />
                  </td>

                  <td className="border-r border-slate-200 bg-slate-50 p-2 text-center text-xs font-semibold text-slate-500 align-middle">
                    {index + 1}
                  </td>

                  {showStoreColumn && (
                    <td className="border-r border-slate-200 px-2.5 py-2 align-top">
                      <span className="font-mono text-xs font-bold text-[#107C41]">
                        {ticket.kode_toko}
                      </span>
                      <p className="text-xs font-medium text-slate-700">
                        {ticket.nama_toko || "-"}
                      </p>
                    </td>
                  )}

                  <td className="border-r border-slate-200 px-2.5 py-2 align-top">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono text-xs font-bold text-slate-900">
                        {ticket.shipment}
                      </span>
                      <button
                        type="button"
                        onClick={() => copyShipment(ticket)}
                        title="Salin No. Shipment"
                        className="rounded p-1 text-slate-400 hover:bg-slate-200 hover:text-slate-700"
                      >
                        {copiedId === ticket.id ? (
                          <Check className="h-3 w-3 text-[#107C41]" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                      </button>
                    </div>
                    <p className="mt-0.5 text-xs font-semibold text-slate-800">
                      {ticket.nama_konsumen || "-"}
                    </p>
                    <p className="text-[11px] text-slate-500">
                      {ticket.payment || "-"} • Jam{" "}
                      {ticket.last_jam || ticket.jam}
                      {(ticket.jam_count ?? 1) > 1 && (
                        <span className="ml-1 inline-flex items-center gap-0.5 font-semibold text-[#1A73E8]">
                          <History className="h-3 w-3" />({ticket.jam_count}x)
                        </span>
                      )}
                    </p>
                    <div className="mt-1">
                      <SyncSourceBadge
                        status={ticket.status}
                        updatedBy={ticket.updated_by}
                      />
                    </div>
                  </td>

                  <td className="border-r border-slate-200 px-2.5 py-2 align-top">
                    <SlaBadge sla={ticket.sla} />
                    {ticket.status_order_pusat && (
                      <p className="mt-1 text-[11px] text-slate-500">
                        {ticket.status_order_pusat}
                      </p>
                    )}
                  </td>

                  <td className="border-r border-slate-200 p-1.5 align-middle">
                    <select
                      value={draft.status}
                      onChange={(e) =>
                        updateField(ticket, "status", e.target.value)
                      }
                      aria-label={`Status ${ticket.shipment}`}
                      className="w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-xs font-semibold text-slate-900 focus:border-[#1A73E8] focus:outline-none"
                    >
                      {options.status.map((opt) => (
                        <option key={opt.id} value={opt.label}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </td>

                  <td className="border-r border-slate-200 p-1.5 align-middle">
                    <select
                      value={draft.grouping}
                      onChange={(e) =>
                        updateField(ticket, "grouping", e.target.value)
                      }
                      aria-label={`Alasan telat ${ticket.shipment}`}
                      className="w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-xs font-semibold text-slate-900 focus:border-[#1A73E8] focus:outline-none"
                    >
                      <option value="">-- Pilih Alasan --</option>
                      {options.grouping.map((opt) => (
                        <option key={opt.id} value={opt.label}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </td>

                  <td className="border-r border-slate-200 p-1.5 align-middle">
                    <select
                      value={draft.kondisi_motor}
                      onChange={(e) =>
                        updateField(ticket, "kondisi_motor", e.target.value)
                      }
                      aria-label={`Kondisi motor ${ticket.shipment}`}
                      className="w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-xs font-semibold text-slate-900 focus:border-[#1A73E8] focus:outline-none"
                    >
                      <option value="">-- Motor --</option>
                      {options.kondisi_motor.map((opt) => (
                        <option key={opt.id} value={opt.label}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </td>

                  <td className="border-r border-slate-200 p-1.5 align-middle">
                    <input
                      type="number"
                      min={0}
                      max={99}
                      value={draft.jumlah_personil}
                      onChange={(e) =>
                        updateField(ticket, "jumlah_personil", e.target.value)
                      }
                      placeholder="0"
                      aria-label={`Personil ${ticket.shipment}`}
                      className="w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-center text-xs font-semibold text-slate-900 focus:border-[#1A73E8] focus:outline-none"
                    />
                  </td>

                  <td className="border-r border-slate-200 p-1.5 align-middle">
                    <input
                      type="text"
                      value={draft.kendala}
                      onChange={(e) =>
                        updateField(ticket, "kendala", e.target.value)
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          saveSingleRow(ticket);
                        }
                      }}
                      placeholder="Ketik keterangan..."
                      aria-label={`Keterangan ${ticket.shipment}`}
                      className="w-full rounded border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#1A73E8] focus:outline-none"
                    />
                  </td>

                  <td className="p-1.5 text-center align-middle">
                    <div className="flex flex-col gap-1">
                      <button
                        type="button"
                        onClick={() => saveSingleRow(ticket)}
                        disabled={isSaving}
                        className={`inline-flex items-center justify-center gap-1 rounded px-2.5 py-1 text-xs font-bold transition-colors disabled:opacity-60 ${
                          isDirty
                            ? "bg-[#107C41] text-white hover:bg-[#0B5A30]"
                            : isSaved
                              ? "bg-emerald-100 text-emerald-800"
                              : "border border-slate-300 bg-slate-100 text-slate-700 hover:bg-slate-200"
                        }`}
                      >
                        {isSaving ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : isSaved && !isDirty ? (
                          <>
                            <Check className="h-3 w-3" />
                            <span>Oke</span>
                          </>
                        ) : (
                          <span>Simpan</span>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => onOpenDetail(ticket)}
                        className="inline-flex items-center justify-center gap-1 rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-600 hover:bg-slate-50"
                      >
                        <Edit3 className="h-3 w-3" />
                        <span>Form</span>
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
