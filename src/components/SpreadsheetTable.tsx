"use client";

import { useState } from "react";
import {
  Check,
  Copy,
  Edit3,
  Loader2,
  Save,
  History,
} from "lucide-react";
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
    setTimeout(() => setCopiedId((cur) => (cur === ticket.id ? null : cur)), 1500);
  }

  return (
    <div className="space-y-3">
      {/* Baris Simpan Semua jika user mengedit banyak baris ala Excel */}
      {dirtyTickets.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-zinc-900 bg-[#FFD100] px-4 py-3 nb-shadow-sm">
          <p className="text-sm font-extrabold text-zinc-900">
            Ada <strong>{dirtyTickets.length} baris</strong> yang sudah diubah
            dan belum disimpan ke SistemSAPA.
          </p>
          <button
            type="button"
            onClick={saveAllDirtyRows}
            disabled={savingAll}
            className="inline-flex items-center gap-2 rounded-xl border-2 border-zinc-900 bg-[#10B981] px-4 py-2 text-sm font-extrabold text-white hover:bg-emerald-600 disabled:opacity-60"
          >
            {savingAll ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Save className="h-4 w-4" />
            )}
            <span>Simpan Semua Perubahan ({dirtyTickets.length})</span>
          </button>
        </div>
      )}

      <p className="text-xs font-semibold text-zinc-600">
        Tips Mode Excel: Ubah Status, Alasan Telat, Motor, atau Catatan langsung
        di dalam sel tabel, lalu tekan <kbd className="rounded border border-zinc-400 bg-white px-1.5 py-0.5 font-mono text-[11px] font-bold">Enter</kbd> atau klik{" "}
        <strong>Simpan</strong>.
      </p>

      <div className="max-h-[72vh] overflow-auto rounded-xl border-2 border-zinc-900 bg-white nb-shadow">
        <table className="w-full min-w-[1000px] border-collapse text-left text-sm">
          <thead className="sticky top-0 z-10">
            <tr className="border-b-2 border-zinc-900 bg-[#00529B] text-white">
              <th className="w-10 border-r border-blue-800 p-2.5 text-center">
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={onToggleSelectAll}
                  aria-label="Pilih semua baris"
                  className="h-4 w-4 cursor-pointer accent-[#FFD100]"
                />
              </th>
              <th className="w-12 border-r border-blue-800 p-2.5 text-center font-extrabold">
                No
              </th>
              {showStoreColumn && (
                <th className="min-w-[140px] border-r border-blue-800 p-2.5 font-extrabold">
                  Toko
                </th>
              )}
              <th className="min-w-[180px] border-r border-blue-800 p-2.5 font-extrabold">
                No. Shipment &amp; Konsumen
              </th>
              <th className="min-w-[120px] border-r border-blue-800 p-2.5 font-extrabold">
                Lama Tertunda
              </th>
              <th className="min-w-[165px] border-r border-blue-800 p-2.5 font-extrabold">
                Status
              </th>
              <th className="min-w-[200px] border-r border-blue-800 p-2.5 font-extrabold">
                Alasan Telat (SistemSAPA)
              </th>
              <th className="min-w-[175px] border-r border-blue-800 p-2.5 font-extrabold">
                Kondisi Motor
              </th>
              <th className="w-20 border-r border-blue-800 p-2.5 text-center font-extrabold">
                Personil
              </th>
              <th className="min-w-[210px] border-r border-blue-800 p-2.5 font-extrabold">
                Catatan / Keterangan
              </th>
              <th className="w-36 p-2.5 text-center font-extrabold">Aksi</th>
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
                  className={`border-b border-zinc-300 transition-colors ${
                    isDirty
                      ? "bg-amber-50"
                      : isSelected
                        ? "bg-blue-50"
                        : index % 2 === 0
                          ? "bg-white"
                          : "bg-[#FFFDF5]"
                  } hover:bg-blue-50/50`}
                >
                  {/* Checkbox */}
                  <td className="border-r border-zinc-300 p-2 text-center align-middle">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => onToggleSelect(ticket.id)}
                      aria-label={`Pilih ${ticket.shipment}`}
                      className="h-4 w-4 cursor-pointer accent-[#00529B]"
                    />
                  </td>

                  {/* Nomor Baris */}
                  <td className="border-r border-zinc-300 p-2 text-center font-bold text-zinc-600 align-middle">
                    {index + 1}
                  </td>

                  {/* Kolom Toko (khusus AC/AM) */}
                  {showStoreColumn && (
                    <td className="border-r border-zinc-300 p-2 align-top">
                      <span className="inline-block rounded border border-zinc-900 bg-zinc-100 px-1.5 py-0.5 text-xs font-extrabold text-[#00529B]">
                        {ticket.kode_toko}
                      </span>
                      <p className="mt-0.5 text-xs font-bold text-zinc-800">
                        {ticket.nama_toko || "-"}
                      </p>
                    </td>
                  )}

                  {/* Shipment & Konsumen */}
                  <td className="border-r border-zinc-300 p-2.5 align-top">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono text-sm font-black text-zinc-900">
                        {ticket.shipment}
                      </span>
                      <button
                        type="button"
                        onClick={() => copyShipment(ticket)}
                        title="Salin No. Shipment"
                        className="rounded border border-zinc-400 bg-white p-1 text-zinc-600 hover:bg-zinc-100"
                      >
                        {copiedId === ticket.id ? (
                          <Check className="h-3.5 w-3.5 text-[#10B981]" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                      <span className="rounded border border-zinc-900 bg-[#FFD100] px-1.5 py-0.5 text-[11px] font-extrabold text-zinc-900">
                        {ticket.tipe}
                      </span>
                    </div>
                    <p className="mt-1 text-sm font-bold text-zinc-800">
                      {ticket.nama_konsumen || "-"}
                    </p>
                    <p className="text-xs text-zinc-600">
                      {ticket.payment || "-"} • Jam {ticket.last_jam || ticket.jam}
                      {(ticket.jam_count ?? 1) > 1 && (
                        <span className="ml-1 inline-flex items-center gap-0.5 font-bold text-[#00529B]">
                          <History className="h-3 w-3" />({ticket.jam_count}x)
                        </span>
                      )}
                    </p>
                    <div className="mt-1.5">
                      <SyncSourceBadge
                        status={ticket.status}
                        updatedBy={ticket.updated_by}
                      />
                    </div>
                  </td>

                  {/* SLA */}
                  <td className="border-r border-zinc-300 p-2.5 align-top">
                    <SlaBadge sla={ticket.sla} />
                    {ticket.status_order_pusat && (
                      <p className="mt-1 text-xs font-medium text-zinc-600">
                        {ticket.status_order_pusat}
                      </p>
                    )}
                    {ticket.previous_report_summary && (
                      <p className="mt-1 rounded border border-amber-400 bg-amber-50 p-1 text-[11px] font-semibold text-amber-900">
                        Jam {ticket.previous_report_summary.jam}:{" "}
                        {ticket.previous_report_summary.status}
                      </p>
                    )}
                  </td>

                  {/* Inline Status */}
                  <td className="border-r border-zinc-300 p-2 align-middle">
                    <select
                      value={draft.status}
                      onChange={(e) =>
                        updateField(ticket, "status", e.target.value)
                      }
                      aria-label={`Status ${ticket.shipment}`}
                      className="w-full rounded-lg border-2 border-zinc-700 bg-white px-2 py-2 text-sm font-bold text-zinc-900 focus:border-[#00529B] focus:outline-none"
                    >
                      {options.status.map((opt) => (
                        <option key={opt.id} value={opt.label}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </td>

                  {/* Inline Alasan Telat (grouping) */}
                  <td className="border-r border-zinc-300 p-2 align-middle">
                    <select
                      value={draft.grouping}
                      onChange={(e) =>
                        updateField(ticket, "grouping", e.target.value)
                      }
                      aria-label={`Alasan telat ${ticket.shipment}`}
                      className="w-full rounded-lg border-2 border-zinc-700 bg-white px-2 py-2 text-sm font-bold text-zinc-900 focus:border-[#00529B] focus:outline-none"
                    >
                      <option value="">-- Pilih Alasan --</option>
                      {options.grouping.map((opt) => (
                        <option key={opt.id} value={opt.label}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </td>

                  {/* Inline Kondisi Motor */}
                  <td className="border-r border-zinc-300 p-2 align-middle">
                    <select
                      value={draft.kondisi_motor}
                      onChange={(e) =>
                        updateField(ticket, "kondisi_motor", e.target.value)
                      }
                      aria-label={`Kondisi motor ${ticket.shipment}`}
                      className="w-full rounded-lg border-2 border-zinc-700 bg-white px-2 py-2 text-sm font-bold text-zinc-900 focus:border-[#00529B] focus:outline-none"
                    >
                      <option value="">-- Motor --</option>
                      {options.kondisi_motor.map((opt) => (
                        <option key={opt.id} value={opt.label}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </td>

                  {/* Inline Jumlah Personil */}
                  <td className="border-r border-zinc-300 p-2 align-middle">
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
                      className="w-full rounded-lg border-2 border-zinc-700 bg-white px-2 py-2 text-center text-sm font-bold text-zinc-900 focus:border-[#00529B] focus:outline-none"
                    />
                  </td>

                  {/* Inline Catatan / Kendala */}
                  <td className="border-r border-zinc-300 p-2 align-middle">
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
                      placeholder="Ketik keterangan singkat..."
                      aria-label={`Keterangan ${ticket.shipment}`}
                      className="w-full rounded-lg border-2 border-zinc-700 bg-white px-2.5 py-2 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-[#00529B] focus:outline-none"
                    />
                  </td>

                  {/* Tombol Simpan / Detail */}
                  <td className="p-2 text-center align-middle">
                    <div className="flex flex-col gap-1.5">
                      <button
                        type="button"
                        onClick={() => saveSingleRow(ticket)}
                        disabled={isSaving}
                        className={`inline-flex items-center justify-center gap-1 rounded-lg border-2 border-zinc-900 px-3 py-1.5 text-xs font-extrabold transition-all disabled:opacity-60 ${
                          isDirty
                            ? "bg-[#10B981] text-white hover:bg-emerald-600"
                            : isSaved
                              ? "bg-emerald-100 text-emerald-900"
                              : "bg-[#00529B] text-white hover:bg-blue-800"
                        }`}
                      >
                        {isSaving ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : isSaved && !isDirty ? (
                          <>
                            <Check className="h-3.5 w-3.5" />
                            <span>Tersimpan</span>
                          </>
                        ) : (
                          <>
                            <Save className="h-3.5 w-3.5" />
                            <span>Simpan</span>
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => onOpenDetail(ticket)}
                        className="inline-flex items-center justify-center gap-1 rounded-lg border border-zinc-900 bg-white px-2 py-1 text-xs font-bold text-zinc-800 hover:bg-zinc-100"
                      >
                        <Edit3 className="h-3 w-3" />
                        <span>Form Lengkap</span>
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
