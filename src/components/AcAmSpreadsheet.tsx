"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  ChevronDown,
  Copy,
  GripVertical,
  Image as ImageIcon,
  Info,
  Loader2,
  Plus,
  Save,
  Search,
  ShieldCheck,
  Tag,
  Upload,
  X,
} from "lucide-react";
import {
  AC_ORDER_STATUS_OPTIONS,
  buildSistemSapaPayloadFromAcSheet,
  extractTokoReqBatalInfo,
  filterAcDeliveryGroupingOptions,
  getAcStatusMeta,
  isTagiOrderType,
  isTokoReqBatalPendingAc,
  parseTicketToAcSpreadsheet,
  REQ_BATAL_INFO_TEXT,
  requiresCategoryForStatus,
  resolvePicProgressForAc,
  type AcOrderStatus,
} from "@/lib/ac-am-status";
import type { ManualTicketDraftForProof } from "@/components/AddAcTicketModal";
import {
  columnIndexToLetter,
  getColumnWidth,
  SHEET_COLUMN_MAP,
  type SheetColumnId,
  type SheetLayoutPrefs,
} from "@/lib/sheet-layout";
import {
  EMPTY_SAVED_PROOF,
  hasValidProofAuthorization,
  ProofAuthorizationDrawer,
  type SavedProofMeta,
  type SaveProofRequestPayload,
} from "@/components/ProofAuthorizationDrawer";
import { computeTempadDaySla, SlaBadge } from "@/components/SlaBadge";
import { SyncSourceBadge } from "@/components/SyncSourceBadge";
import type {
  DropdownOptionItem,
  MonitoringTicket,
  PublicWorkflowNode,
} from "@/types/database";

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

interface ActiveCellState {
  ticketId: number;
  colId: SheetColumnId;
  rowNumber: number;
  colLetter: string;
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
  workflowNodes?: PublicWorkflowNode[];
  layoutPrefs: SheetLayoutPrefs;
  onChangeLayoutPrefs: (
    updater: (prev: SheetLayoutPrefs) => SheetLayoutPrefs
  ) => void;
  onAddReqBatalOption: (label: string) => Promise<DropdownOptionItem>;
  onSaveRow: (
    ticket: MonitoringTicket,
    payload: AcSpreadsheetSavePayload
  ) => Promise<void>;
  proofsByKey: Record<string, SavedProofMeta>;
  googleDriveReady?: boolean;
  onSaveProof: (
    ticket: MonitoringTicket,
    payload: SaveProofRequestPayload
  ) => Promise<SavedProofMeta>;
  caption?: string;
  showFormulaBar?: boolean;
  referenceDate?: string;
  supervisorName?: string;
  isCompletedSection?: boolean;
  pendingAutoProofDraft?: ManualTicketDraftForProof | null;
  onConsumedAutoProofDraft?: () => void;
}

function getTicketProofKey(ticket: MonitoringTicket): string {
  return `${ticket.tanggal}|${ticket.tipe}|${ticket.shipment}`;
}

const ROW_NUM_COL_WIDTH = 44;

const collator = new Intl.Collator("id", {
  numeric: true,
  sensitivity: "base",
});

function getSlaScore(ticket: MonitoringTicket): number {
  const days =
    typeof ticket.day_sla === "number" && ticket.day_sla >= 1
      ? ticket.day_sla
      : computeTempadDaySla(ticket.tanggal, ticket.shipment, ticket.ship_date);
  if (days !== null && days >= 1) {
    return 100 + days;
  }
  const raw = (ticket.sla ?? "").trim();
  const match = raw.match(/^(\d+)\./);
  return match ? Number(match[1]) : 0;
}

function getJamMinutes(jam: string | null | undefined): number {
  const raw = (jam ?? "").trim().replace(".", ":");
  const [h, m] = raw.split(":").map((n) => Number(n));
  if (Number.isNaN(h)) return -1;
  return h * 60 + (Number.isNaN(m) ? 0 : m);
}

export function AcAmSpreadsheet({
  tickets,
  groupingOptions,
  reqBatalOptions,
  workflowNodes = [],
  layoutPrefs,
  onChangeLayoutPrefs,
  onAddReqBatalOption,
  onSaveRow,
  proofsByKey,
  googleDriveReady = true,
  onSaveProof,
  caption = "Spreadsheet Pendingan AC/AM",
  showFormulaBar = true,
  referenceDate,
  supervisorName,
  isCompletedSection = false,
  pendingAutoProofDraft = null,
  onConsumedAutoProofDraft,
}: AcAmSpreadsheetProps) {
  const [drafts, setDrafts] = useState<Record<number, SheetRowDraft>>({});
  const [drawerTicketId, setDrawerTicketId] = useState<number | null>(null);
  const [validationBanner, setValidationBanner] = useState<string | null>(null);
  const [savingIds, setSavingIds] = useState<Record<number, boolean>>({});
  const [savedIds, setSavedIds] = useState<Record<number, boolean>>({});
  const [savingAll, setSavingAll] = useState(false);
  const [copiedId, setCopiedId] = useState<number | null>(null);

  const [activeCell, setActiveCell] = useState<ActiveCellState | null>(null);
  const [sortState, setSortState] = useState<{
    colId: SheetColumnId;
    direction: "ascending" | "descending";
  } | null>(null);
  const [sortAnnouncement, setSortAnnouncement] = useState("");

  // Column drag-reorder & resize states
  const [draggingCol, setDraggingCol] = useState<SheetColumnId | null>(null);
  const [dragOverCol, setDragOverCol] = useState<SheetColumnId | null>(null);
  const [resizingCol, setResizingCol] = useState<SheetColumnId | null>(null);

  // Dropdown popover states
  const [popover, setPopover] = useState<ActivePopoverState | null>(null);
  const [tokoInfoPopover, setTokoInfoPopover] = useState<{
    ticket: MonitoringTicket;
    top: number;
    left: number;
  } | null>(null);
  const [popoverSearch, setPopoverSearch] = useState("");
  const [showAddNew, setShowAddNew] = useState(false);
  const [newCategoryInput, setNewCategoryInput] = useState("");
  const [addingCategory, setAddingCategory] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  const popoverRef = useRef<HTMLDivElement | null>(null);

  // Filter Grouping Kendala agar opsi Pembatalan tidak tampil ganda saat pilih AKAN DIKIRIM / SELESAI KIRIM
  const deliveryGroupingOptions = useMemo(
    () => filterAcDeliveryGroupingOptions(groupingOptions),
    [groupingOptions]
  );

  // Auto-buka drawer bukti jika AC/AM baru menambah baris manual berstatus REQ BATAL
  useEffect(() => {
    if (!pendingAutoProofDraft) return;
    const found = tickets.some((t) => t.id === pendingAutoProofDraft.ticketId);
    if (!found) return;
    const id = window.setTimeout(() => {
      setDrafts((prev) => ({
        ...prev,
        [pendingAutoProofDraft.ticketId]: {
          statusPesanan: pendingAutoProofDraft.statusPesanan,
          kategoriAlasan: pendingAutoProofDraft.kategoriAlasan,
          deskripsi: pendingAutoProofDraft.deskripsi,
        },
      }));
      setDrawerTicketId(pendingAutoProofDraft.ticketId);
      onConsumedAutoProofDraft?.();
    }, 0);
    return () => window.clearTimeout(id);
  }, [pendingAutoProofDraft, tickets, onConsumedAutoProofDraft]);

  useEffect(() => {
    if (!popover && !tokoInfoPopover) return;
    function handleOutsideClick(e: MouseEvent) {
      if (
        popoverRef.current &&
        !popoverRef.current.contains(e.target as Node)
      ) {
        setPopover(null);
      }
      const target = e.target as HTMLElement | null;
      if (!target?.closest("[data-toko-info-popover]")) {
        setTokoInfoPopover(null);
      }
    }
    function handleEsc(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setPopover(null);
        setTokoInfoPopover(null);
      }
    }
    document.addEventListener("mousedown", handleOutsideClick);
    document.addEventListener("keydown", handleEsc);
    return () => {
      document.removeEventListener("mousedown", handleOutsideClick);
      document.removeEventListener("keydown", handleEsc);
    };
  }, [popover, tokoInfoPopover]);

  const visibleColumns = useMemo(() => {
    const hiddenSet = new Set(layoutPrefs.hidden);
    const cols = layoutPrefs.order.filter((id) => !hiddenSet.has(id));
    return cols.length > 0 ? cols : (["kode_toko", "shipment", "status_pesanan", "aksi"] as SheetColumnId[]);
  }, [layoutPrefs.order, layoutPrefs.hidden]);

  // Sticky left pixel offsets for frozen columns
  const stickyOffsets = useMemo(() => {
    const offsets: Partial<Record<SheetColumnId, number>> = {};
    let left = ROW_NUM_COL_WIDTH;
    const maxFreeze = Math.min(layoutPrefs.freezeCount, Math.max(0, visibleColumns.length - 1));
    for (let i = 0; i < maxFreeze; i++) {
      const colId = visibleColumns[i];
      offsets[colId] = left;
      left += getColumnWidth(colId, layoutPrefs);
    }
    return offsets;
  }, [visibleColumns, layoutPrefs]);

  const lastFrozenColId = useMemo(() => {
    const maxFreeze = Math.min(layoutPrefs.freezeCount, Math.max(0, visibleColumns.length - 1));
    return maxFreeze > 0 ? visibleColumns[maxFreeze - 1] : null;
  }, [visibleColumns, layoutPrefs.freezeCount]);

  const totalTableWidth = useMemo(() => {
    return (
      ROW_NUM_COL_WIDTH +
      visibleColumns.reduce(
        (sum, colId) => sum + getColumnWidth(colId, layoutPrefs),
        0
      )
    );
  }, [visibleColumns, layoutPrefs]);

  function getRowValues(ticket: MonitoringTicket): SheetRowDraft {
    return drafts[ticket.id] ?? parseTicketToAcSpreadsheet(ticket);
  }

  const sortedTickets = useMemo(() => {
    if (!sortState) {
      return [...tickets].sort((a, b) => {
        const aToko = isTokoReqBatalPendingAc(a) ? 0 : 1;
        const bToko = isTokoReqBatalPendingAc(b) ? 0 : 1;
        return aToko - bToko;
      });
    }
    const factor = sortState.direction === "ascending" ? 1 : -1;
    const copy = [...tickets];
    copy.sort((a, b) => {
      switch (sortState.colId) {
        case "kode_toko":
          return factor * collator.compare(a.kode_toko ?? "", b.kode_toko ?? "");
        case "nama_toko":
          return factor * collator.compare(a.nama_toko ?? "", b.nama_toko ?? "");
        case "shipment":
          return factor * collator.compare(a.shipment, b.shipment);
        case "nama_konsumen":
          return factor * collator.compare(a.nama_konsumen ?? "", b.nama_konsumen ?? "");
        case "sla":
          return factor * (getSlaScore(a) - getSlaScore(b));
        case "jam":
          return (
            factor *
            (getJamMinutes(a.last_jam ?? a.jam) -
              getJamMinutes(b.last_jam ?? b.jam))
          );
        case "tipe":
          return factor * collator.compare(a.tipe, b.tipe);
        case "status_order_pusat":
          return (
            factor *
            collator.compare(
              a.status_order_pusat ?? "",
              b.status_order_pusat ?? ""
            )
          );
        case "updated_by":
          return (
            factor *
            collator.compare(a.updated_by ?? "", b.updated_by ?? "")
          );
        case "status_pesanan": {
          const aPic = resolvePicProgressForAc(a, workflowNodes);
          const bPic = resolvePicProgressForAc(b, workflowNodes);
          const av =
            (!drafts[a.id] && aPic && aPic.state !== "WAITING"
              ? aPic.label
              : (drafts[a.id] ?? parseTicketToAcSpreadsheet(a)).statusPesanan) || "";
          const bv =
            (!drafts[b.id] && bPic && bPic.state !== "WAITING"
              ? bPic.label
              : (drafts[b.id] ?? parseTicketToAcSpreadsheet(b)).statusPesanan) || "";
          return factor * collator.compare(av, bv);
        }
        case "kategori_alasan": {
          const av = (drafts[a.id] ?? parseTicketToAcSpreadsheet(a)).kategoriAlasan;
          const bv = (drafts[b.id] ?? parseTicketToAcSpreadsheet(b)).kategoriAlasan;
          return factor * collator.compare(av, bv);
        }
        default:
          return 0;
      }
    });
    return copy;
  }, [tickets, sortState, drafts, workflowNodes]);

  function handleSort(colId: SheetColumnId) {
    const colDef = SHEET_COLUMN_MAP[colId];
    if (!colDef.sortable) return;
    setSortState((prev) => {
      const nextDir =
        prev && prev.colId === colId && prev.direction === "ascending"
          ? "descending"
          : "ascending";
      setSortAnnouncement(
        `Diurutkan berdasarkan ${colDef.label}, ${nextDir === "ascending" ? "naik" : "turun"}, ${tickets.length} baris`
      );
      return { colId, direction: nextDir };
    });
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

  function startColumnResize(
    e: React.PointerEvent<HTMLDivElement>,
    colId: SheetColumnId
  ) {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startWidth = getColumnWidth(colId, layoutPrefs);
    const colDef = SHEET_COLUMN_MAP[colId];
    setResizingCol(colId);

    const onMove = (moveEvent: PointerEvent) => {
      const delta = moveEvent.clientX - startX;
      const nextWidth = Math.max(
        colDef.minWidth,
        Math.min(colDef.maxWidth, Math.round(startWidth + delta))
      );
      onChangeLayoutPrefs((prev) => ({
        ...prev,
        widths: { ...prev.widths, [colId]: nextWidth },
      }));
    };

    const onUp = () => {
      setResizingCol(null);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  function resetColumnWidth(colId: SheetColumnId) {
    onChangeLayoutPrefs((prev) => {
      const nextWidths = { ...prev.widths };
      delete nextWidths[colId];
      return { ...prev, widths: nextWidths };
    });
  }

  function handleDropColumn(targetColId: SheetColumnId) {
    if (!draggingCol || draggingCol === targetColId) {
      setDraggingCol(null);
      setDragOverCol(null);
      return;
    }
    onChangeLayoutPrefs((prev) => {
      const nextOrder = [...prev.order];
      const fromIdx = nextOrder.indexOf(draggingCol);
      const toIdx = nextOrder.indexOf(targetColId);
      if (fromIdx < 0 || toIdx < 0) return prev;
      nextOrder.splice(fromIdx, 1);
      nextOrder.splice(toIdx, 0, draggingCol);
      return { ...prev, order: nextOrder };
    });
    setDraggingCol(null);
    setDragOverCol(null);
  }

  function openCellPopover(
    e: React.MouseEvent<HTMLButtonElement>,
    ticketId: number,
    column: "STATUS" | "CATEGORY",
    rowNumber: number,
    colLetter: string
  ) {
    const rect = e.currentTarget.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom;
    const openUp = spaceBelow < 320 && rect.top > 300;
    const width = 310;
    const left = Math.min(rect.left, window.innerWidth - width - 16);
    setActiveCell({
      ticketId,
      colId: column === "STATUS" ? "status_pesanan" : "kategori_alasan",
      rowNumber,
      colLetter,
    });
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

  function isTicketFromYesterday(ticket: MonitoringTicket): boolean {
    return Boolean(referenceDate && ticket.tanggal && ticket.tanggal < referenceDate);
  }

  function getTicketProof(ticket: MonitoringTicket): SavedProofMeta | undefined {
    return proofsByKey[getTicketProofKey(ticket)];
  }

  async function saveSingleRow(
    ticket: MonitoringTicket,
    overrideProof?: SavedProofMeta
  ) {
    const row = getRowValues(ticket);
    if (!row.statusPesanan) return;

    if (
      requiresCategoryForStatus(row.statusPesanan) &&
      !row.kategoriAlasan.trim()
    ) {
      setValidationBanner(
        `Shipment ${ticket.shipment} (${row.statusPesanan}) wajib memilih ${
          row.statusPesanan === "REQ BATAL"
            ? "Alasan REQ BATAL"
            : "Kategori / Grouping"
        } terlebih dahulu sebelum disimpan.`
      );
      return;
    }

    const currentProof = overrideProof ?? getTicketProof(ticket);
    if (
      row.statusPesanan === "REQ BATAL" &&
      !hasValidProofAuthorization(currentProof)
    ) {
      setValidationBanner(
        `Shipment ${ticket.shipment} (REQ BATAL) wajib melampirkan Bukti Gambar atau mencentang Persetujuan Otorisasi terlebih dahulu.`
      );
      setDrawerTicketId(ticket.id);
      return;
    }

    setValidationBanner(null);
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

  const dirtyTickets = sortedTickets.filter((t) => {
    const d = drafts[t.id];
    return Boolean(d && d.statusPesanan);
  });

  async function saveAllDirtyRows() {
    if (dirtyTickets.length === 0) return;

    const missingCategoryTicket = dirtyTickets.find((t) => {
      const row = getRowValues(t);
      return (
        requiresCategoryForStatus(row.statusPesanan) &&
        !row.kategoriAlasan.trim()
      );
    });

    if (missingCategoryTicket) {
      const missingRow = getRowValues(missingCategoryTicket);
      setValidationBanner(
        `Shipment ${missingCategoryTicket.shipment} (${missingRow.statusPesanan}) wajib memilih ${
          missingRow.statusPesanan === "REQ BATAL"
            ? "Alasan REQ BATAL"
            : "Kategori / Grouping"
        } sebelum disimpan.`
      );
      return;
    }

    const missingProofTicket = dirtyTickets.find((t) => {
      const row = getRowValues(t);
      return (
        row.statusPesanan === "REQ BATAL" &&
        !hasValidProofAuthorization(getTicketProof(t))
      );
    });

    if (missingProofTicket) {
      setValidationBanner(
        `Shipment ${missingProofTicket.shipment} berstatus REQ BATAL dan wajib memiliki Bukti Gambar atau Centang Persetujuan sebelum disimpan.`
      );
      setDrawerTicketId(missingProofTicket.id);
      return;
    }

    setValidationBanner(null);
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
    ? sortedTickets.find((t) => t.id === popover.ticketId) ?? null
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

  // Formula bar display value for active cell
  const activeTicketForFormula = activeCell
    ? sortedTickets.find((t) => t.id === activeCell.ticketId) ?? null
    : null;

  const formulaBarValue = useMemo(() => {
    if (!activeCell || !activeTicketForFormula) return "";
    const row = drafts[activeTicketForFormula.id] ?? parseTicketToAcSpreadsheet(activeTicketForFormula);
    switch (activeCell.colId) {
      case "kode_toko":
        return activeTicketForFormula.kode_toko ?? "";
      case "nama_toko":
        return activeTicketForFormula.nama_toko ?? "";
      case "shipment":
        return activeTicketForFormula.shipment;
      case "nama_konsumen":
        return activeTicketForFormula.nama_konsumen ?? "";
      case "sla":
        return activeTicketForFormula.sla ?? "";
      case "status_pesanan": {
        const badge = resolvePicProgressForAc(
          activeTicketForFormula,
          workflowNodes
        );
        if (!drafts[activeTicketForFormula.id] && badge && badge.state !== "WAITING") {
          const acPart = row.statusPesanan ? `Pengajuan AC: ${row.statusPesanan}` : "";
          const picPart = badge.picName ? `PIC: ${badge.picName}` : "";
          const meta = [acPart, picPart].filter(Boolean).join(" • ");
          return meta ? `${badge.label} (${meta})` : badge.label;
        }
        if (!drafts[activeTicketForFormula.id] && badge?.state === "WAITING") {
          return `${row.statusPesanan || "(Belum dipilih)"} • Menunggu Proses PIC HO`;
        }
        return row.statusPesanan || "(Belum dipilih)";
      }
      case "kategori_alasan":
        return row.kategoriAlasan || "";
      case "bukti_otorisasi": {
        const pf = proofsByKey[getTicketProofKey(activeTicketForFormula)];
        if (pf?.hasImage) {
          return `Drive: ${pf.drivePrimaryPath ?? pf.driveFileName ?? "Bukti Terlampir"}`;
        }
        if (pf?.approvedWithoutImage) return "Disetujui (Persetujuan AC/AM)";
        return row.statusPesanan === "REQ BATAL"
          ? "Wajib Upload Bukti / Centang Persetujuan"
          : "Opsional (Klik untuk melampirkan)";
      }
      case "deskripsi":
        return row.deskripsi;
      case "jam":
        return activeTicketForFormula.last_jam ?? activeTicketForFormula.jam;
      case "tipe":
        return activeTicketForFormula.tipe;
      case "info_toko":
        return [
          activeTicketForFormula.kondisi_motor
            ? `Motor: ${activeTicketForFormula.kondisi_motor}`
            : null,
          typeof activeTicketForFormula.jumlah_personil === "number"
            ? `Personil: ${activeTicketForFormula.jumlah_personil}`
            : null,
        ]
          .filter(Boolean)
          .join(" • ");
      case "status_order_pusat":
        return activeTicketForFormula.status_order_pusat ?? "";
      case "updated_by":
        return activeTicketForFormula.updated_by ?? activeTicketForFormula.status;
      default:
        return "";
    }
  }, [activeCell, activeTicketForFormula, drafts, proofsByKey, workflowNodes]);

  const cellPaddingClass =
    layoutPrefs.density === "compact"
      ? "px-2 py-0.5 text-[11.5px] leading-tight"
      : layoutPrefs.density === "comfortable"
        ? "px-3 py-2 text-[13px]"
        : "px-2 py-1 text-[12px] leading-tight";

  const textWrapClass = layoutPrefs.wrapText
    ? "whitespace-normal break-words"
    : "whitespace-nowrap truncate";

  function renderCellContent(
    colId: SheetColumnId,
    ticket: MonitoringTicket,
    row: SheetRowDraft,
    rowNumber: number,
    colLetter: string,
    isDirty: boolean,
    isSaving: boolean,
    isSaved: boolean
  ) {
    const statusMeta = getAcStatusMeta(row.statusPesanan);
    const needsCategory = statusMeta?.needsCategory ?? "NONE";
    const isYesterday = isTicketFromYesterday(ticket);
    const showYesterdayOnShipment =
      isYesterday && !visibleColumns.includes("kode_toko");

    switch (colId) {
      case "kode_toko": {
        const hasTokoUpdate = Boolean(
          ticket.updated_by?.trim().toUpperCase().startsWith("TOKO:")
        );
        const tokoReq = extractTokoReqBatalInfo(ticket);
        return (
          <div className={`${cellPaddingClass} flex items-center justify-between gap-1`}>
            <div className="flex min-w-0 items-center gap-1">
              <span className={`font-mono font-bold text-slate-900 ${textWrapClass}`}>
                {ticket.kode_toko || "-"}
              </span>
              {isYesterday && (
                <span
                  title={`Data hari sebelumnya (${ticket.tanggal})`}
                  className="inline-flex shrink-0 items-center rounded bg-amber-100 px-1 py-0.25 text-[9px] font-extrabold text-amber-900"
                >
                  H-1
                </span>
              )}
            </div>
            {(hasTokoUpdate || tokoReq.isTokoReqBatal) && (
              <button
                type="button"
                data-toko-info-popover="trigger"
                onClick={(e) => {
                  e.stopPropagation();
                  const rect = e.currentTarget.getBoundingClientRect();
                  setTokoInfoPopover({
                    ticket,
                    top: Math.min(rect.bottom + 6, window.innerHeight - 230),
                    left: Math.min(rect.left, window.innerWidth - 340),
                  });
                }}
                title="Klik untuk melihat isi laporan lengkap dari Anak Toko"
                className={`inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded px-1 py-0.5 text-[9px] font-black tracking-tight transition ${
                  tokoReq.isTokoReqBatal
                    ? "bg-[#E31E24] text-white shadow-2xs hover:bg-red-700"
                    : "bg-sky-100 text-[#00529B] hover:bg-sky-200"
                }`}
              >
                {tokoReq.isTokoReqBatal ? "BATAL" : "TOKO"}
              </button>
            )}
          </div>
        );
      }

      case "nama_toko":
        return (
          <div
            className={`${cellPaddingClass} font-medium text-slate-800 ${textWrapClass}`}
            title={ticket.nama_toko ?? undefined}
          >
            {ticket.nama_toko || "-"}
          </div>
        );

      case "shipment": {
        const tokoReq = extractTokoReqBatalInfo(ticket);
        const isTagi = isTagiOrderType(ticket.order_type);
        return (
          <div className={`${cellPaddingClass} relative flex items-center justify-between gap-1`}>
            <div className="flex min-w-0 items-center gap-1">
              <span
                className={`min-w-0 font-mono font-semibold text-slate-900 ${textWrapClass}`}
                title={ticket.shipment}
              >
                {ticket.shipment}
              </span>
              {isTagi && (
                <span
                  title="Order Type: TAG I (pengurangan masa tenggang 3 hari SLA)"
                  className="inline-flex shrink-0 -rotate-1 items-center rounded border border-indigo-900 bg-indigo-600 px-1.5 py-0.25 text-[9px] font-black tracking-wide text-white shadow-2xs"
                >
                  TAG I
                </span>
              )}
              {tokoReq.isTokoReqBatal && (
                <button
                  type="button"
                  data-toko-info-popover="trigger"
                  onClick={(e) => {
                    e.stopPropagation();
                    const rect = e.currentTarget.getBoundingClientRect();
                    setTokoInfoPopover({
                      ticket,
                      top: Math.min(rect.bottom + 6, window.innerHeight - 230),
                      left: Math.min(rect.left, window.innerWidth - 340),
                    });
                  }}
                  title={`Stiker REQ BATAL Anak Toko (${tokoReq.pelapor}): ${tokoReq.alasan || "Pembatalan"} — klik untuk lihat rincian & validasi`}
                  className="inline-flex shrink-0 -rotate-1 cursor-pointer items-center gap-0.5 rounded bg-[#E31E24] px-1.5 py-0.5 text-[9px] font-black tracking-wide text-white shadow-2xs ring-1 ring-white hover:bg-red-700"
                >
                  <Tag className="h-2.5 w-2.5 shrink-0" aria-hidden="true" />
                  <span>REQ TOKO</span>
                </button>
              )}
              {showYesterdayOnShipment && (
                <span
                  title={`Data hari sebelumnya (${ticket.tanggal})`}
                  className="inline-flex shrink-0 items-center rounded bg-amber-100 px-1 py-0.25 text-[9px] font-extrabold text-amber-900"
                >
                  H-1
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                copyShipment(ticket);
              }}
              aria-label={`Salin ${ticket.shipment}`}
              title="Salin No. Shipment"
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-slate-400 hover:bg-slate-200/80 hover:text-slate-700"
            >
              {copiedId === ticket.id ? (
                <Check className="h-3 w-3 text-[#107C41]" aria-hidden="true" />
              ) : (
                <Copy className="h-3 w-3" aria-hidden="true" />
              )}
            </button>
          </div>
        );
      }

      case "nama_konsumen":
        return (
          <div
            className={`${cellPaddingClass} font-medium text-slate-800 ${textWrapClass}`}
            title={ticket.nama_konsumen ?? undefined}
          >
            {ticket.nama_konsumen || "-"}
          </div>
        );

      case "sla":
        return (
          <div className={cellPaddingClass}>
            {ticket.sla || ticket.day_sla ? (
              <SlaBadge
                sla={ticket.sla}
                daySla={ticket.day_sla}
                tanggal={ticket.tanggal}
                shipment={ticket.shipment}
                shipDate={ticket.ship_date}
                orderType={ticket.order_type}
                muted={isCompletedSection}
              />
            ) : (
              <span className="text-slate-400">—</span>
            )}
          </div>
        );

      case "jam":
        return (
          <div className={`${cellPaddingClass} text-center font-mono font-semibold tabular-nums text-slate-700`}>
            {(ticket.last_jam ?? ticket.jam).replace(/\./g, ":")}
          </div>
        );

      case "tipe":
        return (
          <div className={`${cellPaddingClass} text-center`}>
            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-bold text-slate-700">
              {ticket.tipe}
            </span>
          </div>
        );

      case "info_toko": {
        const parts = [
          ticket.kondisi_motor ? ticket.kondisi_motor : null,
          typeof ticket.jumlah_personil === "number"
            ? `${ticket.jumlah_personil} org`
            : null,
        ].filter(Boolean);
        return (
          <div
            className={`${cellPaddingClass} text-xs text-slate-600 ${textWrapClass}`}
            title={parts.join(" • ") || undefined}
          >
            {parts.length > 0 ? parts.join(" • ") : <span className="text-slate-400">—</span>}
          </div>
        );
      }

      case "status_order_pusat":
        return (
          <div
            className={`${cellPaddingClass} text-xs text-slate-700 ${textWrapClass}`}
            title={ticket.status_order_pusat ?? undefined}
          >
            {ticket.status_order_pusat || "—"}
          </div>
        );

      case "updated_by":
        return (
          <div className={cellPaddingClass}>
            <SyncSourceBadge status={ticket.status} updatedBy={ticket.updated_by} />
          </div>
        );

      case "status_pesanan": {
        const picProgress = resolvePicProgressForAc(ticket, workflowNodes);
        const isTokoReq = isTokoReqBatalPendingAc(ticket);
        const hasOverlaidPic =
          !isDirty && Boolean(picProgress && picProgress.state !== "WAITING");
        const isWaitingPic = !isDirty && picProgress?.state === "WAITING";
        const needsAction = hasOverlaidPic && Boolean(picProgress?.needsAcAction);

        return (
          <div className="p-0.5">
            <button
              type="button"
              onClick={(e) =>
                openCellPopover(e, ticket.id, "STATUS", rowNumber, colLetter)
              }
              className={`flex min-h-[26px] w-full items-center justify-between gap-1 rounded px-1.5 py-0.5 text-left transition focus:outline-none ${
                needsAction
                  ? "border border-orange-300/90 bg-orange-50/75 hover:bg-orange-100/75"
                  : "hover:bg-slate-100/80"
              }`}
            >
              <div className="flex min-w-0 flex-1 items-center gap-1">
                {hasOverlaidPic && picProgress ? (
                  <span
                    className={`inline-flex max-w-full items-center gap-1 truncate rounded border px-1.5 py-0.5 text-[10.5px] font-bold leading-none ${picProgress.pillClass}`}
                    title={`${picProgress.label}${
                      statusMeta ? ` (Pengajuan AC: ${statusMeta.label})` : ""
                    }${picProgress.picName ? ` • PIC ${picProgress.picName}` : ""}`}
                  >
                    {needsAction && (
                      <AlertCircle
                        className="h-2.5 w-2.5 shrink-0"
                        aria-hidden="true"
                      />
                    )}
                    <span className="truncate">{picProgress.label}</span>
                  </span>
                ) : statusMeta ? (
                  <span
                    className={`inline-flex max-w-full items-center gap-1 truncate rounded border px-1.5 py-0.5 text-[10.5px] font-bold leading-none ${statusMeta.pillClass}`}
                    title={`${statusMeta.label}${isTokoReq ? " • Butuh Bukti/Otorisasi AC" : isWaitingPic ? " • Menunggu proses PIC" : ""}`}
                  >
                    <span className="truncate">{statusMeta.label}</span>
                    {isWaitingPic && (
                      <span className="shrink-0 text-[9px] font-black opacity-75">
                        (HO)
                      </span>
                    )}
                  </span>
                ) : (
                  <span className="truncate text-[11px] text-slate-400">
                    Pilih status...
                  </span>
                )}
              </div>
              <ChevronDown
                className="h-3 w-3 shrink-0 text-slate-400"
                aria-hidden="true"
              />
            </button>
          </div>
        );
      }

      case "kategori_alasan": {
        const missingRequiredCategory =
          requiresCategoryForStatus(row.statusPesanan) &&
          !row.kategoriAlasan.trim();
        return (
          <div className="p-0.5">
            {needsCategory === "NONE" ? (
              <div className="px-2 py-1.5 text-xs text-slate-400">
                {row.statusPesanan ? "Tidak perlu" : "—"}
              </div>
            ) : (
              <button
                type="button"
                onClick={(e) =>
                  openCellPopover(e, ticket.id, "CATEGORY", rowNumber, colLetter)
                }
                className={`flex min-h-[30px] w-full items-center justify-between gap-1.5 rounded px-2 py-1 text-left transition focus:outline-none ${
                  missingRequiredCategory
                    ? "border border-red-300 bg-red-50/75 hover:bg-red-100/70"
                    : "hover:bg-slate-100/80"
                }`}
              >
                {row.kategoriAlasan ? (
                  <span
                    className="inline-flex max-w-[calc(100%-20px)] items-center rounded-full border border-slate-300 bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-800"
                    title={row.kategoriAlasan}
                  >
                    <span className="truncate">{row.kategoriAlasan}</span>
                  </span>
                ) : (
                  <span className="inline-flex min-w-0 items-center gap-1 truncate text-xs font-bold text-red-700">
                    <span className="truncate">
                      {needsCategory === "REQ_BATAL"
                        ? "Wajib pilih alasan batal..."
                        : "Wajib pilih grouping..."}
                    </span>
                    <span className="shrink-0 rounded bg-red-600 px-1 py-0.25 text-[9px] font-extrabold text-white">
                      WAJIB
                    </span>
                  </span>
                )}
                <ChevronDown
                  className={`h-3.5 w-3.5 shrink-0 ${
                    missingRequiredCategory ? "text-red-500" : "text-slate-400"
                  }`}
                  aria-hidden="true"
                />
              </button>
            )}
          </div>
        );
      }

      case "bukti_otorisasi": {
        const proof = getTicketProof(ticket);
        const isReqBatal = row.statusPesanan === "REQ BATAL";
        const hasImage = Boolean(proof?.hasImage);
        const hasApproval = Boolean(proof?.approvedWithoutImage);
        const isValid = hasImage || hasApproval;
        const missingRequired = isReqBatal && !isValid;

        return (
          <div className="p-0.5">
            <button
              type="button"
              data-proof-trigger={ticket.id}
              data-missing-proof={missingRequired ? "true" : undefined}
              onClick={(e) => {
                e.stopPropagation();
                setActiveCell({
                  ticketId: ticket.id,
                  colId: "bukti_otorisasi",
                  rowNumber,
                  colLetter,
                });
                setDrawerTicketId(ticket.id);
              }}
              className={`flex min-h-[30px] w-full items-center justify-between gap-1.5 rounded-md border px-2 py-1 text-left text-[11px] font-bold transition focus-visible:outline-2 focus-visible:outline-[#1A73E8] ${
                missingRequired
                  ? "border-red-400 bg-red-50 text-red-700 hover:bg-red-100"
                  : hasImage
                    ? "border-blue-300 bg-blue-50 text-[#00529B] hover:bg-blue-100"
                    : hasApproval
                      ? "border-emerald-300 bg-emerald-50 text-[#107C41] hover:bg-emerald-100"
                      : isDirty
                        ? "border-blue-300 bg-blue-50/45 text-slate-700 hover:bg-blue-50"
                        : "border-slate-200 bg-slate-50/80 text-slate-600 hover:border-slate-300 hover:bg-slate-100"
              }`}
            >
              <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                {missingRequired ? (
                  <>
                    <Upload className="h-3.5 w-3.5 shrink-0 text-red-600" aria-hidden="true" />
                    <span className="truncate">
                      {isTokoReqBatalPendingAc(ticket)
                        ? "Validasi Bukti / Acc"
                        : "Wajib Upload / Acc"}
                    </span>
                  </>
                ) : hasImage ? (
                  <>
                    <ImageIcon className="h-3.5 w-3.5 shrink-0 text-[#00529B]" aria-hidden="true" />
                    <span className="truncate">
                      {hasApproval ? "Foto + Acc" : "Bukti Terlampir"}
                    </span>
                  </>
                ) : hasApproval ? (
                  <>
                    <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-[#107C41]" aria-hidden="true" />
                    <span className="truncate">Disetujui (Acc)</span>
                  </>
                ) : (
                  <>
                    <Upload className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
                    <span className="truncate font-semibold text-slate-500">
                      Upload Bukti
                    </span>
                  </>
                )}
              </span>
              {missingRequired && (
                <span className="shrink-0 rounded bg-red-600 px-1 py-0.25 text-[9px] font-black text-white">
                  WAJIB
                </span>
              )}
            </button>
          </div>
        );
      }

      case "deskripsi":
        return (
          <div className="p-0.5">
            <input
              type="text"
              data-sheet-desc-row={rowNumber}
              value={row.deskripsi}
              onFocus={() =>
                setActiveCell({
                  ticketId: ticket.id,
                  colId: "deskripsi",
                  rowNumber,
                  colLetter,
                })
              }
              onChange={(e) =>
                updateRowDraft(ticket, { deskripsi: e.target.value })
              }
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void saveSingleRow(ticket);
                } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  const targetRow =
                    e.key === "ArrowDown" ? rowNumber + 1 : rowNumber - 1;
                  const nextInput = document.querySelector<HTMLInputElement>(
                    `input[data-sheet-desc-row="${targetRow}"]`
                  );
                  if (nextInput) {
                    e.preventDefault();
                    nextInput.focus();
                  }
                }
              }}
              placeholder={
                isDirty ? "Isi kendala (disarankan)..." : "Ketik kendala..."
              }
              aria-label={`Deskripsi ${ticket.shipment}`}
              className={`w-full rounded px-2 text-slate-900 placeholder:text-slate-400 focus:outline-none ${
                isDirty && !row.deskripsi.trim()
                  ? "bg-blue-50/40 ring-1 ring-inset ring-blue-200"
                  : "bg-transparent"
              } ${
                layoutPrefs.density === "compact"
                  ? "py-1 text-[12px]"
                  : "py-1.5 text-[13px]"
              }`}
            />
          </div>
        );

      case "aksi":
        return (
          <div className="p-1 text-center">
            <button
              type="button"
              onClick={() => void saveSingleRow(ticket)}
              disabled={isSaving || !row.statusPesanan}
              className={`inline-flex h-7 w-full items-center justify-center gap-1 rounded px-2 text-xs font-bold transition-colors disabled:opacity-35 ${
                isDirty
                  ? "bg-[#107C41] text-white hover:bg-[#0B5A30]"
                  : isSaved
                    ? "bg-emerald-100 text-emerald-800"
                    : "border border-slate-300 bg-slate-50 text-slate-700 hover:bg-slate-200"
              }`}
            >
              {isSaving ? (
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              ) : isSaved && !isDirty ? (
                <>
                  <Check className="h-3 w-3" aria-hidden="true" />
                  <span>Oke</span>
                </>
              ) : (
                <span>Simpan</span>
              )}
            </button>
          </div>
        );
    }
  }

  return (
    <div className="flex flex-col">
      {/* Live region untuk screen reader saat sort berubah */}
      <div role="status" className="sr-only-live">
        {sortAnnouncement}
      </div>

      {/* Formula Bar Interaktif ala Excel / Google Sheets */}
      {showFormulaBar && (
        <div className="flex items-center gap-2 border-b border-slate-300 bg-white px-2.5 py-1.5 text-xs">
          <div
            title="Koordinat sel aktif"
            className="flex h-7 w-14 shrink-0 items-center justify-center rounded border border-slate-300 bg-slate-50 font-mono text-xs font-bold text-slate-700"
          >
            {activeCell ? `${activeCell.colLetter}${activeCell.rowNumber}` : "A1"}
          </div>
          <span className="shrink-0 font-serif text-sm font-bold italic text-slate-400 select-none">
            fx
          </span>
          {activeCell?.colId === "deskripsi" && activeTicketForFormula ? (
            <input
              type="text"
              value={formulaBarValue}
              onChange={(e) =>
                updateRowDraft(activeTicketForFormula, {
                  deskripsi: e.target.value,
                })
              }
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void saveSingleRow(activeTicketForFormula);
                }
              }}
              placeholder="Edit deskripsi langsung di formula bar..."
              aria-label="Formula bar edit deskripsi"
              className="h-7 min-w-0 flex-1 rounded border border-transparent bg-slate-50/70 px-2 font-medium text-slate-900 focus:border-[#1A73E8] focus:bg-white focus:outline-none"
            />
          ) : (
            <div className="flex h-7 min-w-0 flex-1 items-center truncate rounded bg-slate-50/60 px-2 text-slate-600">
              {activeCell && activeTicketForFormula ? (
                <span className="truncate font-medium text-slate-800">
                  {formulaBarValue || "—"}
                </span>
              ) : (
                <span className="truncate text-slate-400">
                  Klik sel untuk melihat isi • Tarik pembatas kolom untuk ubah lebar • Seret huruf kolom untuk pindah posisi
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Banner Validasi Wajib Bukti REQ BATAL */}
      {validationBanner && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-red-300 bg-red-50 px-3.5 py-2 text-xs font-bold text-red-800"
        >
          <span className="inline-flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0 text-red-600" aria-hidden="true" />
            <span>{validationBanner}</span>
          </span>
          <button
            type="button"
            onClick={() => setValidationBanner(null)}
            className="rounded px-2 py-0.5 text-[11px] font-extrabold text-red-700 hover:bg-red-100"
          >
            Tutup
          </button>
        </div>
      )}

      {/* Bar Simpan Semua saat ada perubahan */}
      {dirtyTickets.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-300 bg-amber-50 px-3.5 py-2">
          <p className="text-xs font-bold text-amber-950">
            <strong>{dirtyTickets.length} baris</strong> belum disimpan ke SistemSAPA.
          </p>
          <button
            type="button"
            onClick={() => void saveAllDirtyRows()}
            disabled={savingAll}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[#107C41] px-3.5 text-xs font-bold text-white shadow-2xs hover:bg-[#0B5A30] disabled:opacity-60"
          >
            {savingAll ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Save className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>Simpan Semua ({dirtyTickets.length})</span>
          </button>
        </div>
      )}

      {/* Grid Spreadsheet */}
      <div
        tabIndex={0}
        role="region"
        aria-label={caption}
        className="sheet-grid-container max-h-[78vh] overflow-auto bg-white focus:outline-none"
      >
        <table
          style={{ width: totalTableWidth, tableLayout: "fixed" }}
          className="border-separate border-spacing-0 text-left"
        >
          <caption className="sr-only">{caption}</caption>
          <colgroup>
            <col style={{ width: ROW_NUM_COL_WIDTH }} />
            {visibleColumns.map((colId) => (
              <col
                key={colId}
                style={{ width: getColumnWidth(colId, layoutPrefs) }}
              />
            ))}
          </colgroup>

          <thead className="sticky top-0 z-20">
            {/* Baris Huruf Kolom A, B, C... (Draggable untuk pindah urutan kolom!) */}
            <tr className="bg-[#F1F5F9] text-center text-[11px] font-semibold text-slate-500 select-none">
              <th
                scope="col"
                style={{ position: "sticky", left: 0, zIndex: 30 }}
                className="border-b border-r border-slate-300 bg-[#E2E8F0] py-1"
                aria-label="Nomor Baris"
              />
              {visibleColumns.map((colId, idx) => {
                const letter = columnIndexToLetter(idx);
                const stickyLeft = stickyOffsets[colId];
                const isStickyRight = colId === "aksi" && stickyLeft === undefined;
                const isFrozenEdge = colId === lastFrozenColId;
                const isDragTarget =
                  dragOverCol === colId && draggingCol !== colId;

                return (
                  <th
                    key={colId}
                    scope="col"
                    draggable
                    onDragStart={(e) => {
                      setDraggingCol(colId);
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("text/plain", colId);
                    }}
                    onDragOver={(e) => {
                      e.preventDefault();
                      if (dragOverCol !== colId) setDragOverCol(colId);
                    }}
                    onDragLeave={() => {
                      if (dragOverCol === colId) setDragOverCol(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      handleDropColumn(colId);
                    }}
                    onDragEnd={() => {
                      setDraggingCol(null);
                      setDragOverCol(null);
                    }}
                    style={
                      stickyLeft !== undefined
                        ? { position: "sticky", left: stickyLeft, zIndex: 25 }
                        : isStickyRight
                          ? { position: "sticky", right: 0, zIndex: 25 }
                          : undefined
                    }
                    title={`Seret kolom ${letter} (${SHEET_COLUMN_MAP[colId].label}) untuk ubah urutan • Tarik tepi kanan untuk ubah lebar`}
                    className={`relative cursor-grab border-b border-r border-slate-300 py-1 active:cursor-grabbing ${
                      isDragTarget
                        ? "bg-blue-200 text-[#00529B]"
                        : stickyLeft !== undefined || isStickyRight
                          ? "bg-[#E2E8F0] text-slate-700"
                          : "bg-[#F1F5F9]"
                    } ${isFrozenEdge ? "border-r-2 border-r-slate-400" : ""} ${
                      isStickyRight
                        ? "border-l border-l-slate-300 shadow-[-4px_0_8px_-4px_rgba(15,23,42,0.14)]"
                        : ""
                    }`}
                  >
                    <span className="inline-flex items-center gap-0.5">
                      <GripVertical
                        className="h-3 w-3 opacity-45"
                        aria-hidden="true"
                      />
                      {letter}
                    </span>
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={`Ubah lebar kolom ${SHEET_COLUMN_MAP[colId].label}`}
                      data-resizing={resizingCol === colId ? "true" : "false"}
                      onPointerDown={(e) => startColumnResize(e, colId)}
                      onDoubleClick={() => resetColumnWidth(colId)}
                      className="sheet-resizer"
                    />
                  </th>
                );
              })}
            </tr>

            {/* Baris Header Nama Kolom (Sortable + Resizable) */}
            <tr className="text-[11px] font-bold tracking-wide uppercase">
              <th
                scope="col"
                style={{ position: "sticky", left: 0, zIndex: 30 }}
                className="border-b border-r border-slate-300 bg-[#F1F5F9] py-2 text-center text-slate-500 select-none"
              >
                1
              </th>
              {visibleColumns.map((colId) => {
                const colDef = SHEET_COLUMN_MAP[colId];
                const stickyLeft = stickyOffsets[colId];
                const isStickyRight = colId === "aksi" && stickyLeft === undefined;
                const isFrozenEdge = colId === lastFrozenColId;
                const isSorted = sortState?.colId === colId;

                const headerBgClass = colDef.editable
                  ? colId === "aksi"
                    ? "bg-slate-800 text-white border-r-slate-700"
                    : "bg-[#FEF3C7] text-slate-900 border-r-amber-300"
                  : "bg-slate-900 text-white border-r-slate-700";

                return (
                  <th
                    key={colId}
                    scope="col"
                    aria-sort={isSorted ? sortState.direction : undefined}
                    style={
                      stickyLeft !== undefined
                        ? { position: "sticky", left: stickyLeft, zIndex: 25 }
                        : isStickyRight
                          ? { position: "sticky", right: 0, zIndex: 25 }
                          : undefined
                    }
                    className={`relative border-b border-b-slate-400 border-r ${headerBgClass} ${
                      isFrozenEdge ? "border-r-2 border-r-emerald-500" : ""
                    } ${
                      isStickyRight
                        ? "border-l border-l-slate-600 shadow-[-4px_0_8px_-4px_rgba(15,23,42,0.22)]"
                        : ""
                    }`}
                  >
                    {colDef.sortable ? (
                      <button
                        type="button"
                        {...({ "aria-description": "Sortable" } as Record<
                          string,
                          string
                        >)}
                        onClick={() => handleSort(colId)}
                        className={`flex min-h-[34px] w-full items-center gap-1 px-2.5 py-1.5 text-left text-[11px] font-bold uppercase tracking-wide focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#1A73E8] ${
                          colDef.align === "center"
                            ? "justify-center"
                            : "justify-between"
                        }`}
                      >
                        <span className="truncate">{colDef.label}</span>
                        {isSorted ? (
                          sortState.direction === "ascending" ? (
                            <ArrowUp className="h-3 w-3 shrink-0 opacity-90" aria-hidden="true" />
                          ) : (
                            <ArrowDown className="h-3 w-3 shrink-0 opacity-90" aria-hidden="true" />
                          )
                        ) : (
                          <ArrowUpDown className="h-3 w-3 shrink-0 opacity-35" aria-hidden="true" />
                        )}
                      </button>
                    ) : (
                      <div
                        className={`flex min-h-[34px] items-center px-2.5 py-1.5 ${
                          colDef.align === "center" ? "justify-center" : ""
                        }`}
                      >
                        <span className="truncate">{colDef.label}</span>
                      </div>
                    )}

                    <div
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={`Ubah lebar kolom ${colDef.label}`}
                      data-resizing={resizingCol === colId ? "true" : "false"}
                      onPointerDown={(e) => startColumnResize(e, colId)}
                      onDoubleClick={() => resetColumnWidth(colId)}
                      className="sheet-resizer"
                    />
                  </th>
                );
              })}
            </tr>
          </thead>

          <tbody>
            {sortedTickets.map((ticket, rowIdx) => {
              const rowNumber = rowIdx + 2;
              const row = getRowValues(ticket);
              const isDirty = Boolean(drafts[ticket.id]);
              const isSaving = Boolean(savingIds[ticket.id]);
              const isSaved = Boolean(savedIds[ticket.id]);
              const isYesterday = isTicketFromYesterday(ticket);
              const isTokoReq = isTokoReqBatalPendingAc(ticket);
              const rowBg = isDirty
                ? "bg-amber-50/70"
                : isTokoReq
                  ? "bg-rose-50/55"
                  : isYesterday
                    ? "bg-amber-50/35"
                    : rowIdx % 2 === 1
                      ? "bg-slate-50/45"
                      : "bg-white";
              const stickyBg = isDirty
                ? "bg-[#FFFBEB]"
                : isTokoReq
                  ? "bg-[#FFF1F2]"
                  : isYesterday
                    ? "bg-[#FFFDF2]"
                    : rowIdx % 2 === 1
                      ? "bg-[#F8FAFC]"
                      : "bg-white";

              return (
                <tr
                  key={ticket.id}
                  className={`${rowBg} hover:bg-blue-50/35`}
                >
                  {/* Nomor Baris Sticky */}
                  <th
                    scope="row"
                    style={{ position: "sticky", left: 0, zIndex: 10 }}
                    className={`border-b border-r border-slate-300 py-0.5 text-center font-mono text-[11px] font-semibold select-none ${
                      isTokoReq
                        ? "border-l-[4px] border-l-[#E31E24] bg-rose-100/80 text-rose-900"
                        : activeCell?.ticketId === ticket.id
                          ? "bg-blue-100 text-[#00529B]"
                          : "bg-[#F8FAFC] text-slate-500"
                    }`}
                  >
                    {rowNumber}
                  </th>

                  {visibleColumns.map((colId, colIdx) => {
                    const colLetter = columnIndexToLetter(colIdx);
                    const stickyLeft = stickyOffsets[colId];
                    const isStickyRight = colId === "aksi" && stickyLeft === undefined;
                    const isFrozenEdge = colId === lastFrozenColId;
                    const isActive =
                      activeCell?.ticketId === ticket.id &&
                      activeCell?.colId === colId;
                    const colDef = SHEET_COLUMN_MAP[colId];

                    return (
                      <td
                        key={colId}
                        onClick={() =>
                          setActiveCell({
                            ticketId: ticket.id,
                            colId,
                            rowNumber,
                            colLetter,
                          })
                        }
                        style={
                          stickyLeft !== undefined
                            ? { position: "sticky", left: stickyLeft, zIndex: 5 }
                            : isStickyRight
                              ? { position: "sticky", right: 0, zIndex: 8 }
                              : undefined
                        }
                        className={`border-b border-r border-slate-200 align-middle ${
                          stickyLeft !== undefined || isStickyRight ? stickyBg : ""
                        } ${isFrozenEdge ? "border-r-2 border-r-slate-300" : ""} ${
                          isStickyRight
                            ? "border-l border-l-slate-300 shadow-[-4px_0_8px_-4px_rgba(15,23,42,0.12)]"
                            : ""
                        } ${
                          isActive
                            ? "sheet-cell-active"
                            : colDef.editable
                              ? "sheet-cell-focus"
                              : ""
                        }`}
                      >
                        {renderCellContent(
                          colId,
                          ticket,
                          row,
                          rowNumber,
                          colLetter,
                          isDirty,
                          isSaving,
                          isSaved
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Popover Detail Laporan Anak Toko (Bisa Dibaca Penuh Tanpa Terpotong!) */}
      {tokoInfoPopover && (() => {
        const t = tokoInfoPopover.ticket;
        const info = extractTokoReqBatalInfo(t);
        return (
          <div
            data-toko-info-popover="panel"
            style={{
              position: "fixed",
              top: tokoInfoPopover.top,
              left: Math.max(12, tokoInfoPopover.left),
              width: 330,
            }}
            className="z-50 overflow-hidden rounded-xl border border-slate-300 bg-white shadow-xl"
          >
            <div
              className={`flex items-center justify-between px-3 py-2 text-xs font-extrabold ${
                info.isTokoReqBatal
                  ? "bg-[#E31E24] text-white"
                  : "bg-[#00529B] text-white"
              }`}
            >
              <span className="inline-flex items-center gap-1.5">
                <Tag className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  {info.isTokoReqBatal
                    ? "STIKER REQ BATAL ANAK TOKO"
                    : "LAPORAN ANAK TOKO"}
                </span>
              </span>
              <button
                type="button"
                onClick={() => setTokoInfoPopover(null)}
                aria-label="Tutup info toko"
                className="rounded p-0.5 hover:bg-white/20"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="space-y-2 p-3 text-xs">
              <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-1.5">
                <span className="font-mono font-extrabold text-slate-900">
                  {t.kode_toko} • {t.shipment}
                </span>
                <span className="text-[11px] font-semibold text-slate-500">
                  {t.nama_toko}
                </span>
              </div>
              <dl className="space-y-1.5">
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-500">Pelapor:</dt>
                  <dd className="text-right font-bold text-slate-900">
                    {t.updated_by || t.nama_pejabat || "-"}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-slate-500">Alasan / Grouping:</dt>
                  <dd className="text-right font-extrabold text-rose-700">
                    {info.alasan || t.grouping || "-"}
                  </dd>
                </div>
                {(t.kondisi_motor || typeof t.jumlah_personil === "number") && (
                  <div className="flex justify-between gap-2">
                    <dt className="text-slate-500">Motor / Personil:</dt>
                    <dd className="text-right font-semibold text-slate-700">
                      {[
                        t.kondisi_motor,
                        typeof t.jumlah_personil === "number"
                          ? `${t.jumlah_personil} org`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" • ")}
                    </dd>
                  </div>
                )}
              </dl>
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-2">
                <p className="text-[10.5px] font-bold uppercase text-slate-500">
                  Catatan Lengkap Toko:
                </p>
                <p className="mt-0.5 text-xs leading-relaxed font-medium text-slate-800">
                  {info.catatan || t.kendala || "Tidak ada catatan tambahan."}
                </p>
              </div>
              {info.isTokoReqBatal && (
                <button
                  type="button"
                  onClick={() => {
                    setTokoInfoPopover(null);
                    setDrawerTicketId(t.id);
                  }}
                  className="flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-[#107C41] text-xs font-extrabold text-white hover:bg-[#0B5A30]"
                >
                  <Upload className="h-3.5 w-3.5" />
                  <span>Validasi &amp; Lampirkan Bukti AC/AM</span>
                </button>
              )}
            </div>
          </div>
        );
      })()}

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
          className="z-50 overflow-hidden rounded-xl border border-slate-300 bg-white shadow-xl"
        >
          <div className="border-b border-slate-200 bg-slate-50 p-2">
            <p className="mb-1.5 px-1 text-[11px] font-bold uppercase tracking-wide text-slate-500">
              {popover.column === "STATUS"
                ? "Status Pesanan"
                : activeStatusMeta?.needsCategory === "REQ_BATAL"
                  ? "Kategori Alasan Req Batal"
                  : "Kategori / Grouping Pengiriman"}
            </p>
            {popover.column === "STATUS" && (
              <p className="mb-1.5 flex items-start gap-1 rounded-lg border border-blue-200 bg-blue-50/80 px-2 py-1 text-[10.5px] font-semibold leading-snug text-[#00529B]">
                <Info className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
                <span>{REQ_BATAL_INFO_TEXT}</span>
              </p>
            )}
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                aria-hidden="true"
              />
              <input
                type="text"
                value={popoverSearch}
                onChange={(e) => setPopoverSearch(e.target.value)}
                placeholder="Cari pilihan..."
                autoFocus
                className="w-full rounded-lg border border-slate-300 bg-white py-1.5 pl-8 pr-2 text-xs font-medium text-slate-900 focus:border-[#1A73E8] focus:outline-none"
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
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-slate-100"
                    >
                      <span
                        className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-bold ${opt.pillClass}`}
                      >
                        {opt.label}
                      </span>
                      {selected && (
                        <Check
                          className="h-4 w-4 shrink-0 text-[#1A73E8]"
                          aria-hidden="true"
                        />
                      )}
                    </button>
                  );
                })
              : (activeStatusMeta?.needsCategory === "REQ_BATAL"
                  ? reqBatalOptions
                  : deliveryGroupingOptions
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
                        className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-slate-100"
                      >
                        <span className="inline-flex items-center rounded-full border border-slate-300 bg-slate-100 px-2.5 py-0.5 text-xs font-semibold text-slate-800">
                          {opt.label}
                        </span>
                        {selected && (
                          <Check
                            className="h-4 w-4 shrink-0 text-[#1A73E8]"
                            aria-hidden="true"
                          />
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
                    className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-[#1A73E8] bg-white px-3 py-1.5 text-xs font-bold text-[#1A73E8] hover:bg-blue-50"
                  >
                    <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Tambah Alasan Req Batal Baru</span>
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
                          void handleCreateNewCategory();
                        }
                      }}
                      placeholder="Ketik alasan baru..."
                      maxLength={80}
                      autoFocus
                      className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-900 focus:border-[#1A73E8] focus:outline-none"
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
                        className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700"
                      >
                        Batal
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleCreateNewCategory()}
                        disabled={addingCategory}
                        className="inline-flex items-center gap-1 rounded-lg bg-[#107C41] px-3 py-1 text-xs font-bold text-white hover:bg-[#0B5A30] disabled:opacity-60"
                      >
                        {addingCategory && (
                          <Loader2
                            className="h-3 w-3 animate-spin"
                            aria-hidden="true"
                          />
                        )}
                        <span>Simpan</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
        </div>
      )}

      {/* Side Drawer Kanan: Upload Bukti Gambar / Centang Persetujuan Otorisasi */}
      {(() => {
        const drawerTicket =
          drawerTicketId !== null
            ? sortedTickets.find((t) => t.id === drawerTicketId) ?? null
            : null;
        const drawerRow = drawerTicket ? getRowValues(drawerTicket) : null;
        return (
          <ProofAuthorizationDrawer
            key={
              drawerTicket
                ? `proof-${drawerTicket.id}-${getTicketProof(drawerTicket)?.updatedAt ?? "new"}`
                : "proof-closed"
            }
            open={Boolean(drawerTicket)}
            ticket={drawerTicket}
            statusPesanan={drawerRow?.statusPesanan ?? ""}
            kategoriAlasan={drawerRow?.kategoriAlasan ?? ""}
            isYesterday={drawerTicket ? isTicketFromYesterday(drawerTicket) : false}
            supervisorName={supervisorName}
            googleDriveReady={googleDriveReady}
            initialProof={
              drawerTicket
                ? getTicketProof(drawerTicket) ?? EMPTY_SAVED_PROOF
                : EMPTY_SAVED_PROOF
            }
            onClose={() => setDrawerTicketId(null)}
            onSaveProof={async (payload, saveRowImmediately) => {
              if (!drawerTicket) return;
              const savedMeta = await onSaveProof(drawerTicket, payload);
              setValidationBanner(null);
              setDrawerTicketId(null);
              const shouldAutoPromoteTokoReq =
                isTokoReqBatalPendingAc(drawerTicket) &&
                hasValidProofAuthorization(savedMeta);
              if (saveRowImmediately || shouldAutoPromoteTokoReq) {
                await saveSingleRow(drawerTicket, savedMeta);
              }
            }}
          />
        );
      })()}
    </div>
  );
}
