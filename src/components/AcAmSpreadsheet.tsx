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
    <div className="space-y-3">
      {/* Bar Simpan Semua Perubahan */}
      {dirtyTickets.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-zinc-900 bg-[#FFD100] px-4 py-2.5 nb-shadow-sm">
          <p className="text-sm font-extrabold text-zinc-900">
            Ada <strong>{dirtyTickets.length} baris</strong> yang sudah diubah
            di spreadsheet dan siap disimpan ke SistemSAPA.
          </p>
          <button
            type="button"
            onClick={saveAllDirtyRows}
            disabled={savingAll}
            className="inline-flex items-center gap-2 rounded-lg border-2 border-zinc-900 bg-[#10B981] px-4 py-1.5 text-sm font-extrabold text-white hover:bg-emerald-600 disabled:opacity-60"
          >
            {savingAll ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Save className="h-4 w-4" />
            )}
            <span>Simpan Semua ({dirtyTickets.length})</span>
          </button>
        </div>
      )}

      {/* Grid Spreadsheet Ala Google Sheets */}
      <div className="max-h-[74vh] overflow-auto rounded-xl border-2 border-zinc-900 bg-white nb-shadow">
        <table className="w-full min-w-[1120px] border-collapse text-left text-[13px]">
          <thead className="sticky top-0 z-10">
            <tr className="border-b-2 border-zinc-900">
              <th className="w-10 border-r border-zinc-700 bg-zinc-200 p-2 text-center text-xs font-extrabold text-zinc-700">
                #
              </th>
              <th className="w-24 border-r border-zinc-700 bg-zinc-900 px-2.5 py-2.5 text-xs font-extrabold tracking-wide text-white uppercase">
                Kode Toko
              </th>
              <th className="min-w-[155px] border-r border-zinc-700 bg-zinc-900 px-2.5 py-2.5 text-xs font-extrabold tracking-wide text-white uppercase">
                Nama Toko
              </th>
              <th className="min-w-[175px] border-r border-zinc-700 bg-zinc-900 px-2.5 py-2.5 text-xs font-extrabold tracking-wide text-white uppercase">
                No. Shipment
              </th>
              <th className="min-w-[150px] border-r border-zinc-900 bg-zinc-900 px-2.5 py-2.5 text-xs font-extrabold tracking-wide text-white uppercase">
                Nama Konsumen
              </th>
              <th className="min-w-[215px] border-r border-zinc-900 bg-[#F59E0B] px-2.5 py-2.5 text-xs font-extrabold tracking-wide text-zinc-950 uppercase">
                Status Pesanan
              </th>
              <th className="min-w-[235px] border-r border-zinc-900 bg-[#F59E0B] px-2.5 py-2.5 text-xs font-extrabold tracking-wide text-zinc-950 uppercase">
                Kategori Alasan / Grouping
              </th>
              <th className="min-w-[270px] border-r border-zinc-900 bg-[#F59E0B] px-2.5 py-2.5 text-xs font-extrabold tracking-wide text-zinc-950 uppercase">
                Deskripsi Alasan / Kendala Pengirimannya
              </th>
              <th className="w-24 bg-zinc-900 px-2.5 py-2.5 text-center text-xs font-extrabold tracking-wide text-white uppercase">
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
                  className={`border-b border-zinc-300 transition-colors ${
                    isDirty
                      ? "bg-amber-50"
                      : index % 2 === 0
                        ? "bg-white"
                        : "bg-zinc-50/50"
                  } hover:bg-blue-50/40`}
                >
                  {/* Nomor Baris ala Spreadsheet */}
                  <td className="border-r border-zinc-300 bg-zinc-100 p-2 text-center text-xs font-bold text-zinc-600 select-none">
                    {index + 1}
                  </td>

                  {/* Kolom A: Kode Toko */}
                  <td className="border-r border-zinc-300 px-2.5 py-2 font-mono font-extrabold text-zinc-900">
                    {ticket.kode_toko || "-"}
                  </td>

                  {/* Kolom B: Nama Toko */}
                  <td className="border-r border-zinc-300 px-2.5 py-2 font-semibold text-zinc-900">
                    {ticket.nama_toko || "-"}
                  </td>

                  {/* Kolom C: No. Shipment */}
                  <td className="border-r border-zinc-300 px-2.5 py-2">
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="font-mono font-bold text-zinc-900">
                        {ticket.shipment}
                      </span>
                      <button
                        type="button"
                        onClick={() => copyShipment(ticket)}
                        title="Salin No. Shipment"
                        className="rounded p-1 text-zinc-400 hover:bg-zinc-200 hover:text-zinc-800"
                      >
                        {copiedId === ticket.id ? (
                          <Check className="h-3.5 w-3.5 text-[#10B981]" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </td>

                  {/* Kolom D: Nama Konsumen */}
                  <td className="border-r border-zinc-300 px-2.5 py-2 font-semibold text-zinc-800">
                    {ticket.nama_konsumen || "-"}
                  </td>

                  {/* Kolom E: STATUS PESANAN (Pill Dropdown) */}
                  <td className="border-r border-zinc-300 p-1.5">
                    <button
                      type="button"
                      onClick={(e) => openCellPopover(e, ticket.id, "STATUS")}
                      className="flex w-full items-center justify-between gap-2 rounded-lg border border-transparent bg-transparent px-2 py-1 text-left hover:border-zinc-400 hover:bg-white focus:border-[#00529B] focus:outline-none"
                    >
                      {statusMeta ? (
                        <span
                          className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-extrabold leading-tight ${statusMeta.pillClass}`}
                        >
                          {statusMeta.label}
                        </span>
                      ) : (
                        <span className="text-xs font-medium text-zinc-400">
                          -- Pilih Status --
                        </span>
                      )}
                      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                    </button>
                  </td>

                  {/* Kolom F: KATEGORI ALASAN / GROUPING KENDALA */}
                  <td className="border-r border-zinc-300 p-1.5">
                    {needsCategory === "NONE" ? (
                      <div className="px-2 py-1 text-xs font-medium text-zinc-400">
                        {row.statusPesanan ? "Tidak perlu kategori" : "—"}
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={(e) =>
                          openCellPopover(e, ticket.id, "CATEGORY")
                        }
                        className="flex w-full items-center justify-between gap-2 rounded-lg border border-transparent bg-transparent px-2 py-1 text-left hover:border-zinc-400 hover:bg-white focus:border-[#00529B] focus:outline-none"
                      >
                        {row.kategoriAlasan ? (
                          <span className="inline-flex items-center rounded-full border border-zinc-300 bg-zinc-100 px-2.5 py-0.5 text-[11px] font-bold text-zinc-900">
                            {row.kategoriAlasan}
                          </span>
                        ) : (
                          <span className="text-xs font-bold text-[#00529B]">
                            {needsCategory === "REQ_BATAL"
                              ? "Pilih Alasan Req Batal..."
                              : "Pilih Grouping Kendala..."}
                          </span>
                        )}
                        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                      </button>
                    )}
                  </td>

                  {/* Kolom G: DESKRIPSI ALASAN PEMBATALAN / KENDALA */}
                  <td className="border-r border-zinc-300 p-1">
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
                      className="w-full rounded px-2 py-1.5 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#00529B]"
                    />
                  </td>

                  {/* Kolom H: Simpan */}
                  <td className="p-1.5 text-center">
                    <button
                      type="button"
                      onClick={() => saveSingleRow(ticket)}
                      disabled={isSaving || !row.statusPesanan}
                      className={`inline-flex w-full items-center justify-center gap-1 rounded-lg border border-zinc-900 px-2.5 py-1.5 text-xs font-extrabold transition-all disabled:opacity-40 ${
                        isDirty
                          ? "bg-[#10B981] text-white hover:bg-emerald-600"
                          : isSaved
                            ? "bg-emerald-100 text-emerald-900"
                            : "bg-zinc-100 text-zinc-800 hover:bg-zinc-200"
                      }`}
                    >
                      {isSaving ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : isSaved && !isDirty ? (
                        <>
                          <Check className="h-3.5 w-3.5" />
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

      {/* Popover Dropdown ala Google Sheets */}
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
          className="z-50 overflow-hidden rounded-xl border-2 border-zinc-900 bg-white shadow-xl"
        >
          {/* Header & Search */}
          <div className="border-b border-zinc-200 bg-zinc-50 p-2">
            <p className="mb-1.5 px-1 text-[11px] font-extrabold uppercase tracking-wide text-zinc-500">
              {popover.column === "STATUS"
                ? "Pilih Status Pesanan"
                : activeStatusMeta?.needsCategory === "REQ_BATAL"
                  ? "Kategori Alasan Req Batal"
                  : "Grouping Kendala (SistemSAPA)"}
            </p>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
              <input
                type="text"
                value={popoverSearch}
                onChange={(e) => setPopoverSearch(e.target.value)}
                placeholder="Cari pilihan..."
                autoFocus
                className="w-full rounded-lg border border-zinc-300 bg-white py-1.5 pl-8 pr-2 text-xs font-semibold text-zinc-900 focus:border-[#00529B] focus:outline-none"
              />
            </div>
          </div>

          {/* Daftar Pilihan */}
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
                          // Reset kategori jika jenis dropdown berubah
                          kategoriAlasan:
                            prevNeed === nextNeed
                              ? activePopoverRow.kategoriAlasan
                              : "",
                        });
                        setPopover(null);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-zinc-100"
                    >
                      <span
                        className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-extrabold ${opt.pillClass}`}
                      >
                        {opt.label}
                      </span>
                      {selected && (
                        <Check className="h-4 w-4 shrink-0 text-[#00529B]" />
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
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-zinc-100"
                      >
                        <span className="inline-flex items-center rounded-full border border-zinc-300 bg-zinc-100 px-2.5 py-0.5 text-xs font-bold text-zinc-900">
                          {opt.label}
                        </span>
                        {selected && (
                          <Check className="h-4 w-4 shrink-0 text-[#00529B]" />
                        )}
                      </button>
                    );
                  })}
          </div>

          {/* Tambah Kategori Alasan REQ BATAL Baru */}
          {popover.column === "CATEGORY" &&
            activeStatusMeta?.needsCategory === "REQ_BATAL" && (
              <div className="border-t border-zinc-200 bg-zinc-50 p-2">
                {!showAddNew ? (
                  <button
                    type="button"
                    onClick={() => setShowAddNew(true)}
                    className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-[#00529B] bg-white px-3 py-1.5 text-xs font-extrabold text-[#00529B] hover:bg-blue-50"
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
                      className="w-full rounded-lg border border-zinc-400 bg-white px-2.5 py-1.5 text-xs font-bold text-zinc-900 focus:border-[#00529B] focus:outline-none"
                    />
                    {addError && (
                      <p className="text-[11px] font-bold text-[#E31E24]">
                        {addError}
                      </p>
                    )}
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setShowAddNew(false)}
                        className="rounded-lg border border-zinc-300 bg-white px-2.5 py-1 text-xs font-bold text-zinc-700"
                      >
                        Batal
                      </button>
                      <button
                        type="button"
                        onClick={handleCreateNewCategory}
                        disabled={addingCategory}
                        className="inline-flex items-center gap-1 rounded-lg bg-[#00529B] px-3 py-1 text-xs font-extrabold text-white hover:bg-blue-800 disabled:opacity-60"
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
