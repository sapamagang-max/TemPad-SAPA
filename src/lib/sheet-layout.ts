export type SheetColumnId =
  | "kode_toko"
  | "nama_toko"
  | "shipment"
  | "nama_konsumen"
  | "sla"
  | "status_pesanan"
  | "proses_pic"
  | "kategori_alasan"
  | "bukti_otorisasi"
  | "deskripsi"
  | "aksi"
  | "jam"
  | "tipe"
  | "info_toko"
  | "status_order_pusat"
  | "updated_by";

export type SheetDensity = "compact" | "normal" | "comfortable";

export interface SheetColumnDef {
  id: SheetColumnId;
  label: string;
  shortLabel: string;
  defaultWidth: number;
  minWidth: number;
  maxWidth: number;
  defaultVisible: boolean;
  sortable: boolean;
  editable: boolean;
  align?: "left" | "center";
}

export const SHEET_COLUMNS: SheetColumnDef[] = [
  {
    id: "kode_toko",
    label: "Kode Toko",
    shortLabel: "Kode",
    defaultWidth: 94,
    minWidth: 74,
    maxWidth: 220,
    defaultVisible: true,
    sortable: true,
    editable: false,
  },
  {
    id: "nama_toko",
    label: "Nama Toko",
    shortLabel: "Toko",
    defaultWidth: 148,
    minWidth: 105,
    maxWidth: 340,
    defaultVisible: true,
    sortable: true,
    editable: false,
  },
  {
    id: "shipment",
    label: "No. Shipment",
    shortLabel: "Shipment",
    defaultWidth: 162,
    minWidth: 128,
    maxWidth: 280,
    defaultVisible: true,
    sortable: true,
    editable: false,
  },
  {
    id: "nama_konsumen",
    label: "Nama Konsumen",
    shortLabel: "Konsumen",
    defaultWidth: 136,
    minWidth: 96,
    maxWidth: 300,
    defaultVisible: true,
    sortable: true,
    editable: false,
  },
  {
    id: "sla",
    label: "SLA",
    shortLabel: "SLA",
    defaultWidth: 108,
    minWidth: 84,
    maxWidth: 200,
    defaultVisible: true,
    sortable: true,
    editable: false,
  },
  {
    id: "status_pesanan",
    label: "Status Pesanan",
    shortLabel: "Status",
    defaultWidth: 185,
    minWidth: 145,
    maxWidth: 340,
    defaultVisible: true,
    sortable: true,
    editable: true,
  },
  {
    id: "proses_pic",
    label: "Proses PIC HO",
    shortLabel: "Proses PIC",
    defaultWidth: 170,
    minWidth: 132,
    maxWidth: 300,
    defaultVisible: true,
    sortable: true,
    editable: false,
  },
  {
    id: "kategori_alasan",
    label: "Kategori / Grouping",
    shortLabel: "Kategori",
    defaultWidth: 185,
    minWidth: 145,
    maxWidth: 360,
    defaultVisible: true,
    sortable: true,
    editable: true,
  },
  {
    id: "bukti_otorisasi",
    label: "Bukti / Otorisasi",
    shortLabel: "Bukti",
    defaultWidth: 156,
    minWidth: 128,
    maxWidth: 260,
    defaultVisible: true,
    sortable: false,
    editable: true,
  },
  {
    id: "deskripsi",
    label: "Deskripsi / Kendala",
    shortLabel: "Deskripsi",
    defaultWidth: 215,
    minWidth: 140,
    maxWidth: 520,
    defaultVisible: true,
    sortable: false,
    editable: true,
  },
  {
    id: "aksi",
    label: "Simpan",
    shortLabel: "Simpan",
    defaultWidth: 88,
    minWidth: 78,
    maxWidth: 140,
    defaultVisible: true,
    sortable: false,
    editable: true,
    align: "center",
  },
  {
    id: "jam",
    label: "Jam Tarikan",
    shortLabel: "Jam",
    defaultWidth: 88,
    minWidth: 72,
    maxWidth: 150,
    defaultVisible: false,
    sortable: true,
    editable: false,
    align: "center",
  },
  {
    id: "tipe",
    label: "Tipe (DS/REG)",
    shortLabel: "Tipe",
    defaultWidth: 78,
    minWidth: 64,
    maxWidth: 120,
    defaultVisible: false,
    sortable: true,
    editable: false,
    align: "center",
  },
  {
    id: "info_toko",
    label: "Motor & Personil",
    shortLabel: "Motor/Org",
    defaultWidth: 165,
    minWidth: 110,
    maxWidth: 280,
    defaultVisible: false,
    sortable: false,
    editable: false,
  },
  {
    id: "status_order_pusat",
    label: "Status Pusat",
    shortLabel: "Pusat",
    defaultWidth: 150,
    minWidth: 105,
    maxWidth: 260,
    defaultVisible: false,
    sortable: true,
    editable: false,
  },
  {
    id: "updated_by",
    label: "Update / Sync",
    shortLabel: "Update",
    defaultWidth: 155,
    minWidth: 110,
    maxWidth: 260,
    defaultVisible: false,
    sortable: true,
    editable: false,
  },
];

export const SHEET_COLUMN_MAP: Record<SheetColumnId, SheetColumnDef> =
  Object.fromEntries(SHEET_COLUMNS.map((c) => [c.id, c])) as Record<
    SheetColumnId,
    SheetColumnDef
  >;

export interface SheetLayoutPrefs {
  order: SheetColumnId[];
  hidden: SheetColumnId[];
  widths: Partial<Record<SheetColumnId, number>>;
  freezeCount: 0 | 1 | 2 | 3;
  density: SheetDensity;
  wrapText: boolean;
}

export const DEFAULT_SHEET_LAYOUT: SheetLayoutPrefs = {
  order: SHEET_COLUMNS.map((c) => c.id),
  hidden: SHEET_COLUMNS.filter((c) => !c.defaultVisible).map((c) => c.id),
  widths: {},
  freezeCount: 1,
  density: "normal",
  wrapText: false,
};

const SHEET_LAYOUT_STORAGE_KEY = "tempad_sapa_ac_sheet_layout_v1";

export function readSheetLayoutPrefs(): SheetLayoutPrefs {
  if (typeof window === "undefined") return DEFAULT_SHEET_LAYOUT;
  try {
    const raw = window.localStorage.getItem(SHEET_LAYOUT_STORAGE_KEY);
    if (!raw) return DEFAULT_SHEET_LAYOUT;
    const parsed = JSON.parse(raw) as Partial<SheetLayoutPrefs>;
    const validIds = new Set<SheetColumnId>(SHEET_COLUMNS.map((c) => c.id));

    const order: SheetColumnId[] = [];
    if (Array.isArray(parsed.order)) {
      for (const id of parsed.order) {
        if (validIds.has(id as SheetColumnId) && !order.includes(id as SheetColumnId)) {
          order.push(id as SheetColumnId);
        }
      }
    }
    for (const c of SHEET_COLUMNS) {
      if (!order.includes(c.id)) {
        if (c.id === "proses_pic") {
          const stIdx = order.indexOf("status_pesanan");
          if (stIdx >= 0) {
            order.splice(stIdx + 1, 0, c.id);
            continue;
          }
        }
        if (c.id === "bukti_otorisasi") {
          const descIdx = order.indexOf("deskripsi");
          if (descIdx >= 0) {
            order.splice(descIdx, 0, c.id);
            continue;
          }
        }
        order.push(c.id);
      }
    }

    const hidden: SheetColumnId[] = Array.isArray(parsed.hidden)
      ? parsed.hidden.filter((id): id is SheetColumnId =>
          validIds.has(id as SheetColumnId)
        )
      : DEFAULT_SHEET_LAYOUT.hidden;

    const widths: Partial<Record<SheetColumnId, number>> = {};
    if (parsed.widths && typeof parsed.widths === "object") {
      for (const c of SHEET_COLUMNS) {
        const w = parsed.widths[c.id];
        if (typeof w === "number" && Number.isFinite(w)) {
          widths[c.id] = Math.max(c.minWidth, Math.min(c.maxWidth, Math.round(w)));
        }
      }
    }

    const freezeCount: 0 | 1 | 2 | 3 =
      parsed.freezeCount === 0 ||
      parsed.freezeCount === 1 ||
      parsed.freezeCount === 2 ||
      parsed.freezeCount === 3
        ? parsed.freezeCount
        : DEFAULT_SHEET_LAYOUT.freezeCount;

    const density: SheetDensity =
      parsed.density === "compact" ||
      parsed.density === "normal" ||
      parsed.density === "comfortable"
        ? parsed.density
        : DEFAULT_SHEET_LAYOUT.density;

    return {
      order,
      hidden,
      widths,
      freezeCount,
      density,
      wrapText: Boolean(parsed.wrapText),
    };
  } catch {
    return DEFAULT_SHEET_LAYOUT;
  }
}

export function saveSheetLayoutPrefs(prefs: SheetLayoutPrefs): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SHEET_LAYOUT_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Abaikan jika storage diblokir browser
  }
}

export function getColumnWidth(
  colId: SheetColumnId,
  prefs: SheetLayoutPrefs
): number {
  return prefs.widths[colId] ?? SHEET_COLUMN_MAP[colId].defaultWidth;
}

export function columnIndexToLetter(index: number): string {
  let n = index;
  let out = "";
  while (n >= 0) {
    out = String.fromCharCode((n % 26) + 65) + out;
    n = Math.floor(n / 26) - 1;
  }
  return out;
}
