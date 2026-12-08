"use client";

import { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  Copy,
  Loader2,
  Plus,
  Save,
  Search,
} from "lucide-react";
import {
  AC_ORDER_STATUS_OPTIONS,
  buildSistemSapaPayloadFromAcSheet,
  getAcStatusMeta,
  parseTicketToAcSpreadsheet,
  type AcOrderStatus,
} from "@/lib/ac-am-status";
import type { DropdownOptionItem } from "@/components/ReportDrawer";
import { SyncSourceBadge } from "@/components/SyncSourceBadge";
import type { MonitoringTicket } from "@/types/database";

interface SheetRowDraft {
  statusPesanan: AcOrderStatus;
  kategoriAlasan: string;
  deskripsi: string;
}

interface ActivePopoverState {
  ticketId: number;
  column: "STATUS" | "CATEGORY";
  top: number;
  left: number;
  openUp: boolean;
}

export interface AcSpreadsheetSavePayload {
  status: string;
  grouping: string | null;
  kendala: string | null;
}

interface AcAmSpreadsheetProps {
  tickets: MonitoringTicket[];
  groupingOptions: DropdownOptionItem[];
  reqBatalOptions: DropdownOptionItem[];
  onAddReqBatalOption: (label: string) => Promise<DropdownOptionItem>;
  onSaveRow: (
    ticket: MonitoringTicket,
    payload: AcSpreadsheetSavePayload
  ) => Promise<void>;
}

export function AcAmSpreadsheet({
  tickets,
  groupingOptions,
  reqBatalOptions,
  onAddReqBatalOption,
  onSaveRow,
}: AcAmSpreadsheetProps) {
  const [drafts, setDrafts] = useState<Record<number, SheetRowDraft>>({});
  const [savingIds, setSavingIds] = useState<Record<number, boolean>>({});
  const [savedIds, setSavedIds] = useState<Record<number, boolean>>({});
  const [savingAll, setSavingAll] = useState(false);
  const [copiedId, setCopiedId] = useState<number | null>(null);

  const [popover, setPopover] = useState<ActivePopoverState | null>(null);
  const [popoverSearch, setPopoverSearch] = useState("");
  const [showAddNew, setShowAddNew] = useState(false);
  const [newCategoryInput, setNewCategoryInput] = useState("");
  const [addingCategory, setAddingCategory] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!popover) return;
    function handleOutsideClick(e: MouseEvent) {
      if (
        popoverRef.current &&
        !popoverRef.current.contains(e.target as Node)
      ) {
        setPopover(null);
      }
    }
    function handleEsc(e: KeyboardEvent) {
      if (e.key === "Escape") setPopover(null);
    }
    document.addEventListener("mousedown", handleOutsideClick);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [popover]);

  function getRowValues(ticket: MonitoringTicket): SheetRowDraft {
    return drafts[ticket.id] ?? parseTicketToAcSpreadsheet(ticket);
  }

  function updateRowDraft(
    ticket: MonitoringTicket,
    patch: Partial<SheetRowDraft>
  ) {
    setDrafts((prev) => {
      const current = prev[ticket.id] ?? parseTicketToAcSpreadsheet(ticket);
      const next: SheetRowDraft = { ...current, ...patch };
      return { ...prev, [ticket.id]: next };
    });
    setSavedIds((prev) => {
      if (!prev[ticket.id]) return prev;
      const next = { ...prev };
      delete next[ticket.id];
      return next;
    });
  }

  function openCellPopover(
    e: React.MouseEvent<HTMLButtonElement>,
    ticketId: number,
    column: "STATUS" | "CATEGORY"
  ) {
    const rect = e.currentTarget.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const openUp = spaceBelow < 320 && rect.top > 300;
    const width = 310;
    const left = Math.min(rect.left, window.innerWidth - width - 16);
    setPopoverSearch("");
    setShowAddNew(false);
    setNewCategoryInput("");
    setAddError(null);
    setPopover({
      ticketId,
      column,
      top: openUp ? rect.top - 4 : rect.bottom + 4,
      left: Math.max(8, left),
      openUp,
    });
  }

  async function saveSingleRow(ticket: MonitoringTicket) {
    const row = getRowValues(ticket);
    if (!row.statusPesanan) {
      return;
    }

    setSavingIds((prev) => ({ ...prev, [ticket.id]: true }));
    try {
      const payload = buildSistemSapaPayloadFromAcSheet(row);
      await onSaveRow(ticket, payload);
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

  const dirtyTickets = tickets.filter((t) => {
    const d = drafts[t.id];
    return Boolean(d && d.statusPesanan);
  });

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
    setTimeout(() => {
      setCopiedId((cur) => (cur === ticket.id ? null : cur));
    }, 1200);
  }

  const activePopoverTicket = popover
    ? tickets.find((t) => t.id === popover.ticketId) ?? null
    : null;
  const activePopoverRow = activePopoverTicket
    ? getRowValues(activePopoverTicket)
    : null;
  const activeStatusMeta = activePopoverRow
    ? getAcStatusMeta(activePopoverRow.statusPesanan)
    : null;

  async function handleCreateNewCategory() {
    const label = newCategoryInput.trim();
    if (label.length < 2) {
      setAddError("Ketik minimal 2 huruf.");
      return;
    }
    setAddingCategory(true);
    setAddError(null);
    try {
      const created = await onAddReqBatalOption(label);
      if (activePopoverTicket) {
        updateRowDraft(activePopoverTicket, {
          kategoriAlasan: created.label,
        });
      }
      setPopover(null);
    } catch (err) {
      setAddError(
        err instanceof Error ? err.message : "Gagal menambah kategori."
      );
    } finally {
      setAddingCategory(false);
    }
  }

  return (
    <div className="space-y-2.5">
      {dirtyTickets.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-4 py-2">
          <p className="text-xs font-bold text-amber-950">
            Ada <strong>{dirtyTickets.length} baris</strong> yang sudah diubah
            dan siap disimpan ke SistemSAPA.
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

      {/* Grid Ala Google Sheets / Excel */}
      <div className="max-h-[72vh] overflow-auto border-b border-slate-300 bg-white">
        <table className="w-full min-w-[1120px] border-collapse text-left text-[13px]">
          <thead className="sticky top-0 z-10">
            {/* Baris Huruf Kolom A, B, C... ala Excel / Google Sheets */}
            <tr className="border-b border-slate-300 bg-[#F1F5F9] text-center text-[11px] font-semibold text-slate-500 select-none">
              <th className="w-10 border-r border-slate-300 py-1" />
              <th className="border-r border-slate-300 py-1">A</th>
              <th className="border-r border-slate-300 py-1">B</th>
              <th className="border-r border-slate-300 py-1">C</th>
              <th className="border-r border-slate-300 py-1">D</th>
              <th className="border-r border-slate-300 py-1">E</th>
              <th className="border-r border-slate-300 py-1">F</th>
              <th className="border-r border-slate-300 py-1">G</th>
              <th className="py-1">H</th>
            </tr>

            {/* Baris Header Kolom */}
            <tr className="border-b border-slate-400 text-xs font-bold tracking-wide uppercase">
              <th className="w-10 border-r border-slate-300 bg-[#F1F5F9] p-2 text-center text-slate-500">
                1
              </th>
              <th className="w-24 border-r border-slate-700 bg-slate-900 px-2.5 py-2 text-white">
                Kode Toko
              </th>
              <th className="min-w-[155px] border-r border-slate-700 bg-slate-900 px-2.5 py-2 text-white">
                Nama Toko
              </th>
              <th className="min-w-[175px] border-r border-slate-700 bg-slate-900 px-2.5 py-2 text-white">
                No. Shipment
              </th>
              <th className="min-w-[155px] border-r border-slate-700 bg-slate-900 px-2.5 py-2 text-white">
                Nama Konsumen
              </th>
              <th className="min-w-[220px] border-r border-amber-500 bg-[#F59E0B] px-2.5 py-2 text-slate-950">
                Status Pesanan
              </th>
              <th className="min-w-[235px] border-r border-amber-500 bg-[#F59E0B] px-2.5 py-2 text-slate-950">
                Kategori Alasan / Grouping
              </th>
              <th className="min-w-[270px] border-r border-amber-500 bg-[#F59E0B] px-2.5 py-2 text-slate-950">
                Deskripsi Alasan / Kendala Pengirimannya
              </th>
              <th className="w-24 bg-slate-800 px-2.5 py-2 text-center text-white">
                Simpan
              </th>
            </tr>
          </thead>

          <tbody>
            {tickets.map((ticket, index) => {
              const row = getRowValues(ticket);
              const statusMeta = getAcStatusMeta(row.statusPesanan);
              const isDirty = Boolean(drafts[ticket.id]);
              const isSaving = Boolean(savingIds[ticket.id]);
              const isSaved = Boolean(savedIds[ticket.id]);
              const needsCategory = statusMeta?.needsCategory ?? "NONE";

              return (
                <tr
                  key={ticket.id}
                  className={`border-b border-slate-200 transition-colors ${
                    isDirty ? "bg-amber-50/70" : "bg-white"
                  } hover:bg-blue-50/30`}
                >
                  <td className="border-r border-slate-300 bg-[#F8FAFC] p-1.5 text-center text-xs font-semibold text-slate-500 select-none">
                    {index + 2}
                  </td>

                  <td className="border-r border-slate-200 px-2.5 py-1.5 font-mono font-bold text-slate-900">
                    <div>{ticket.kode_toko || "-"}</div>
                    {(ticket.updated_by || ticket.status !== "Belum") && (
                      <div className="mt-1 font-sans">
                        <SyncSourceBadge
                          status={ticket.status}
                          updatedBy={ticket.updated_by}
                        />
                      </div>
                    )}
                  </td>

                  <td className="border-r border-slate-200 px-2.5 py-1.5 font-medium text-slate-800">
                    <div>{ticket.nama_toko || "-"}</div>
                    {(ticket.kondisi_motor ||
                      typeof ticket.jumlah_personil === "number") && (
                      <p className="mt-0.5 text-[11px] font-normal text-slate-500">
                        {[
                          ticket.kondisi_motor
                            ? `Motor: ${ticket.kondisi_motor}`
                            : null,
                          typeof ticket.jumlah_personil === "number"
                            ? `Personil: ${ticket.jumlah_personil}`
                            : null,
                        ]
                          .filter(Boolean)
                          .join(" • ")}
                      </p>
                    )}
                  </td>

                  <td className="border-r border-slate-200 px-2.5 py-1.5">
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="font-mono font-semibold text-slate-900">
                        {ticket.shipment}
                      </span>
                      <button
                        type="button"
                        onClick={() => copyShipment(ticket)}
                        title="Salin No. Shipment"
                        className="rounded p-1 text-slate-400 hover:bg-slate-200 hover:text-slate-700"
                      >
                        {copiedId === ticket.id ? (
                          <Check className="h-3.5 w-3.5 text-[#107C41]" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </td>

                  <td className="border-r border-slate-200 px-2.5 py-1.5 font-medium text-slate-800">
                    {ticket.nama_konsumen || "-"}
                  </td>

                  {/* Sel E: STATUS PESANAN */}
                  <td className="sheet-cell-focus border-r border-slate-200 p-1">
                    <button
                      type="button"
                      onClick={(e) => openCellPopover(e, ticket.id, "STATUS")}
                      className="flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left hover:bg-slate-100 focus:outline-none"
                    >
                      {statusMeta ? (
                        <span
                          className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-bold leading-tight ${statusMeta.pillClass}`}
                        >
                          {statusMeta.label}
                        </span>
                      ) : (
                        <span className="text-xs text-slate-400">
                          Pilih status...
                        </span>
                      )}
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                    </button>
                  </td>

                  {/* Sel F: KATEGORI ALASAN / GROUPING */}
                  <td className="sheet-cell-focus border-r border-slate-200 p-1">
                    {needsCategory === "NONE" ? (
                      <div className="px-2 py-1 text-xs text-slate-400">
                        {row.statusPesanan ? "Tidak perlu" : "—"}
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={(e) =>
                          openCellPopover(e, ticket.id, "CATEGORY")
                        }
                        className="flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left hover:bg-slate-100 focus:outline-none"
                      >
                        {row.kategoriAlasan ? (
                          <span className="inline-flex items-center rounded-full border border-slate-300 bg-slate-100 px-2.5 py-0.5 text-[11px] font-semibold text-slate-800">
                            {row.kategoriAlasan}
                          </span>
                        ) : (
                          <span className="text-xs font-semibold text-[#1A73E8]">
                            {needsCategory === "REQ_BATAL"
                              ? "Pilih Alasan Req Batal..."
                              : "Pilih Grouping Kendala..."}
                          </span>
                        )}
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                      </button>
                    )}
                  </td>

                  {/* Sel G: DESKRIPSI */}
                  <td className="sheet-cell-focus border-r border-slate-200 p-0.5">
                    <input
                      type="text"
                      value={row.deskripsi}
                      onChange={(e) =>
                        updateRowDraft(ticket, { deskripsi: e.target.value })
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          saveSingleRow(ticket);
                        }
                      }}
                      placeholder="Ketik deskripsi alasan / kendala..."
                      aria-label={`Deskripsi ${ticket.shipment}`}
                      className="w-full bg-transparent px-2 py-1.5 text-[13px] text-slate-900 placeholder:text-slate-400 focus:outline-none"
                    />
                  </td>

                  {/* Sel H: Simpan */}
                  <td className="p-1 text-center">
                    <button
                      type="button"
                      onClick={() => saveSingleRow(ticket)}
                      disabled={isSaving || !row.statusPesanan}
                      className={`inline-flex w-full items-center justify-center gap-1 rounded px-2.5 py-1 text-xs font-bold transition-colors disabled:opacity-40 ${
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
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Popover Dropdown Google Sheets */}
      {popover && activePopoverTicket && activePopoverRow && (
        <div
          ref={popoverRef}
          style={{
            position: "fixed",
            left: popover.left,
            ...(popover.openUp
              ? { bottom: window.innerHeight - popover.top }
              : { top: popover.top }),
            width: 310,
          }}
          className="z-50 overflow-hidden rounded-lg border border-slate-300 bg-white shadow-xl"
        >
          <div className="border-b border-slate-200 bg-slate-50 p-2">
            <p className="mb-1.5 px-1 text-[11px] font-bold uppercase tracking-wide text-slate-500">
              {popover.column === "STATUS"
                ? "Status Pesanan"
                : activeStatusMeta?.needsCategory === "REQ_BATAL"
                  ? "Kategori Alasan Req Batal"
                  : "Grouping Kendala (SistemSAPA)"}
            </p>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={popoverSearch}
                onChange={(e) => setPopoverSearch(e.target.value)}
                placeholder="Cari pilihan..."
                autoFocus
                className="w-full rounded border border-slate-300 bg-white py-1.5 pl-8 pr-2 text-xs font-medium text-slate-900 focus:border-[#1A73E8] focus:outline-none"
              />
            </div>
          </div>

          <div className="max-h-60 overflow-y-auto p-1.5">
            {popover.column === "STATUS"
              ? AC_ORDER_STATUS_OPTIONS.filter((opt) =>
                  opt.label
                    .toLowerCase()
                    .includes(popoverSearch.trim().toLowerCase())
                ).map((opt) => {
                  const selected =
                    activePopoverRow.statusPesanan === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => {
                        const prevNeed =
                          getAcStatusMeta(activePopoverRow.statusPesanan)
                            ?.needsCategory ?? "NONE";
                        const nextNeed = opt.needsCategory;
                        updateRowDraft(activePopoverTicket, {
                          statusPesanan: opt.value,
                          kategoriAlasan:
                            prevNeed === nextNeed
                              ? activePopoverRow.kategoriAlasan
                              : "",
                        });
                        setPopover(null);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left hover:bg-slate-100"
                    >
                      <span
                        className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-bold ${opt.pillClass}`}
                      >
                        {opt.label}
                      </span>
                      {selected && (
                        <Check className="h-4 w-4 shrink-0 text-[#1A73E8]" />
                      )}
                    </button>
                  );
                })
              : (activeStatusMeta?.needsCategory === "REQ_BATAL"
                  ? reqBatalOptions
                  : groupingOptions
                )
                  .filter((opt) =>
                    opt.label
                      .toLowerCase()
                      .includes(popoverSearch.trim().toLowerCase())
                  )
                  .map((opt) => {
                    const selected =
                      activePopoverRow.kategoriAlasan === opt.label;
                    return (
                      <button
                        key={`${opt.id}-${opt.label}`}
                        type="button"
                        onClick={() => {
                          updateRowDraft(activePopoverTicket, {
                            kategoriAlasan: opt.label,
                          });
                          setPopover(null);
                        }}
                        className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left hover:bg-slate-100"
                      >
                        <span className="inline-flex items-center rounded-full border border-slate-300 bg-slate-100 px-2.5 py-0.5 text-xs font-semibold text-slate-800">
                          {opt.label}
                        </span>
                        {selected && (
                          <Check className="h-4 w-4 shrink-0 text-[#1A73E8]" />
                        )}
                      </button>
                    );
                  })}
          </div>

          {popover.column === "CATEGORY" &&
            activeStatusMeta?.needsCategory === "REQ_BATAL" && (
              <div className="border-t border-slate-200 bg-slate-50 p-2">
                {!showAddNew ? (
                  <button
                    type="button"
                    onClick={() => setShowAddNew(true)}
                    className="flex w-full items-center justify-center gap-1.5 rounded border border-dashed border-[#1A73E8] bg-white px-3 py-1.5 text-xs font-bold text-[#1A73E8] hover:bg-blue-50"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>Buat Kategori Alasan Req Batal Baru</span>
                  </button>
                ) : (
                  <div className="space-y-1.5">
                    <input
                      type="text"
                      value={newCategoryInput}
                      onChange={(e) => setNewCategoryInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleCreateNewCategory();
                        }
                      }}
                      placeholder="Ketik alasan baru..."
                      maxLength={80}
                      autoFocus
                      className="w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-900 focus:border-[#1A73E8] focus:outline-none"
                    />
                    {addError && (
                      <p className="text-[11px] font-semibold text-red-600">
                        {addError}
                      </p>
                    )}
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setShowAddNew(false)}
                        className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700"
                      >
                        Batal
                      </button>
                      <button
                        type="button"
                        onClick={handleCreateNewCategory}
                        disabled={addingCategory}
                        className="inline-flex items-center gap-1 rounded bg-[#107C41] px-3 py-1 text-xs font-bold text-white hover:bg-[#0B5A30] disabled:opacity-60"
                      >
                        {addingCategory && (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        )}
                        <span>Simpan Pilihan</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
        </div>
      )}
    </div>
  );
}
