import type { DropdownOptionItem, MonitoringTicket } from "@/types/database";

export const REQ_BATAL_INFO_TEXT =
  "Pilih Status Pesanan [REQ BATAL] agar bisa langsung diproses tim HO Digital Store";

const EXCLUDED_AC_DELIVERY_GROUPING_KEYWORDS = [
  "pembatalan",
  "req batal",
  "request batal",
  "batal",
  "cancel",
];

/**
 * Menyaring opsi Grouping Kendala untuk status pengiriman AC/AM (AKAN DIKIRIM / SELESAI KIRIM)
 * agar pilihan pembatalan (seperti "Pembatalan Order") tidak muncul ganda, karena AC/AM
 * sudah memiliki status khusus [REQ BATAL] dengan daftar alasan tersendiri.
 */
export function filterAcDeliveryGroupingOptions(
  options: DropdownOptionItem[]
): DropdownOptionItem[] {
  return options.filter((opt) => {
    const lower = opt.label.trim().toLowerCase();
    if (!lower) return false;
    return !EXCLUDED_AC_DELIVERY_GROUPING_KEYWORDS.some((kw) =>
      lower.includes(kw)
    );
  });
}

export type AcOrderStatus =
  | ""
  | "REQ BATAL"
  | "AKAN DIKIRIM"
  | "SELESAI KIRIM"
  | "BARANG DARI DC BELUM DIKIRIM"
  | "BARANG SUDAH DITERIMA TIDAK BISA POD"
  | "SUDAH BATAL"
  | "SUDAH DIKIRIM";

export interface AcOrderStatusMeta {
  value: Exclude<AcOrderStatus, "">;
  label: string;
  pillClass: string;
  needsCategory: "REQ_BATAL" | "GROUPING" | "NONE";
}

export const AC_ORDER_STATUS_OPTIONS: AcOrderStatusMeta[] = [
  {
    value: "REQ BATAL",
    label: "REQ BATAL",
    pillClass: "bg-[#B91C1C] text-white border-[#991B1B]",
    needsCategory: "REQ_BATAL",
  },
  {
    value: "AKAN DIKIRIM",
    label: "AKAN DIKIRIM",
    pillClass: "bg-[#BBF7D0] text-[#166534] border-[#86EFAC]",
    needsCategory: "GROUPING",
  },
  {
    value: "SELESAI KIRIM",
    label: "SELESAI KIRIM",
    pillClass: "bg-[#15803D] text-white border-[#166534]",
    needsCategory: "GROUPING",
  },
  {
    value: "BARANG DARI DC BELUM DIKIRIM",
    label: "BARANG DARI DC BELUM DIKIRIM",
    pillClass: "bg-zinc-200 text-zinc-800 border-zinc-400",
    needsCategory: "NONE",
  },
  {
    value: "BARANG SUDAH DITERIMA TIDAK BISA POD",
    label: "BARANG SUDAH DITERIMA TIDAK BISA POD",
    pillClass: "bg-red-100 text-red-900 border-red-300",
    needsCategory: "NONE",
  },
];

export const DEFAULT_REQ_BATAL_CATEGORIES = [
  "Diluar Jangkauan Toko",
  "Item Kosong",
  "Kendala Delivery",
  "Kendala Operasional",
  "Kendala Transaksi",
  "Konsumen Salah Alamat",
  "Konsumen Tidak Bisa Dihubungi",
  "Barang TAG I Belum datang ke toko",
];

export const DEFAULT_PEMBATALAN_CATEGORIES = [
  "Customer tidak bisa dihubungi",
  "Indikasi Fiktif",
  "Titik alamat tidak sesuai",
  "Reques Konsumen",
  "konsumen butuh cepat",
  "Kendala Opasional",
  "Kendala Pengiriman",
];

const TAG_REQ_BATAL = "[REQ BATAL]";
const TAG_AKAN_DIKIRIM = "[AKAN DIKIRIM]";
const TAG_SELESAI_KIRIM = "[SELESAI KIRIM]";
const TAG_DC_BELUM = "[BARANG DARI DC BELUM DIKIRIM]";
const TAG_TIDAK_POD = "[BARANG SUDAH DITERIMA TIDAK BISA POD]";

function extractTagCategoryAndDesc(
  rawKendala: string,
  tag: string,
  fallbackGrouping: string
): { kategoriAlasan: string; deskripsi: string } {
  const rest = rawKendala.startsWith(tag)
    ? rawKendala.slice(tag.length).trim()
    : rawKendala.trim();
  const parenMatch = rest.match(/^\(([^)]+)\)\s*(.*)$/);
  if (parenMatch) {
    return {
      kategoriAlasan: parenMatch[1].trim() || fallbackGrouping,
      deskripsi: parenMatch[2].trim(),
    };
  }
  return {
    kategoriAlasan: fallbackGrouping,
    deskripsi: rest,
  };
}

export const PROCESSED_STATUS_METAS: Record<
  "SUDAH BATAL" | "SUDAH DIKIRIM",
  AcOrderStatusMeta
> = {
  "SUDAH BATAL": {
    value: "SUDAH BATAL",
    label: "SUDAH BATAL",
    pillClass: "bg-purple-700 text-white border-purple-900",
    needsCategory: "REQ_BATAL",
  },
  "SUDAH DIKIRIM": {
    value: "SUDAH DIKIRIM",
    label: "SUDAH DIKIRIM",
    pillClass: "bg-emerald-700 text-white border-emerald-900",
    needsCategory: "NONE",
  },
};

export function getAcStatusMeta(
  value: AcOrderStatus
): AcOrderStatusMeta | null {
  if (!value) return null;
  if (value === "SUDAH BATAL" || value === "SUDAH DIKIRIM") {
    return PROCESSED_STATUS_METAS[value];
  }
  return AC_ORDER_STATUS_OPTIONS.find((o) => o.value === value) ?? null;
}

/**
 * Mengurai nilai kolom database SistemSAPA menjadi kolom Spreadsheet AC/AM (E, F, G).
 */
export function parseTicketToAcSpreadsheet(ticket: MonitoringTicket): {
  statusPesanan: AcOrderStatus;
  kategoriAlasan: string;
  deskripsi: string;
} {
  const rawKendala = ticket.kendala?.trim() ?? "";
  const rawStatus = ticket.status.trim().toLowerCase();
  const rawGrouping = ticket.grouping?.trim() ?? "";

  if (
    rawStatus === "sudah batal" ||
    rawStatus === "pembatalan selesai" ||
    rawStatus === "pembatalan ditolak"
  ) {
    const extracted = extractTagCategoryAndDesc(
      rawKendala,
      TAG_REQ_BATAL,
      rawGrouping
    );
    return {
      statusPesanan: "SUDAH BATAL",
      kategoriAlasan: extracted.kategoriAlasan,
      deskripsi: extracted.deskripsi,
    };
  }

  if (
    rawStatus === "sudah dikirim" ||
    rawStatus === "titik sudah disesuaikan" ||
    rawStatus === "pod ditolak" ||
    rawStatus === "status pesanan sudah selesai"
  ) {
    const extracted = extractTagCategoryAndDesc(
      rawKendala,
      TAG_TIDAK_POD,
      rawGrouping
    );
    return {
      statusPesanan: "SUDAH DIKIRIM",
      kategoriAlasan: extracted.kategoriAlasan,
      deskripsi: extracted.deskripsi,
    };
  }

  if (rawKendala.startsWith(TAG_REQ_BATAL)) {
    const extracted = extractTagCategoryAndDesc(
      rawKendala,
      TAG_REQ_BATAL,
      rawGrouping
    );
    return {
      statusPesanan: "REQ BATAL",
      kategoriAlasan: extracted.kategoriAlasan,
      deskripsi: extracted.deskripsi,
    };
  }

  if (rawKendala.startsWith(TAG_DC_BELUM)) {
    const extracted = extractTagCategoryAndDesc(rawKendala, TAG_DC_BELUM, "");
    return {
      statusPesanan: "BARANG DARI DC BELUM DIKIRIM",
      kategoriAlasan: "",
      deskripsi: extracted.deskripsi,
    };
  }

  if (rawKendala.startsWith(TAG_TIDAK_POD)) {
    const extracted = extractTagCategoryAndDesc(rawKendala, TAG_TIDAK_POD, "");
    return {
      statusPesanan: "BARANG SUDAH DITERIMA TIDAK BISA POD",
      kategoriAlasan: "",
      deskripsi: extracted.deskripsi,
    };
  }

  if (rawKendala.startsWith(TAG_AKAN_DIKIRIM)) {
    const extracted = extractTagCategoryAndDesc(
      rawKendala,
      TAG_AKAN_DIKIRIM,
      rawGrouping
    );
    return {
      statusPesanan: "AKAN DIKIRIM",
      kategoriAlasan: extracted.kategoriAlasan,
      deskripsi: extracted.deskripsi,
    };
  }

  if (rawKendala.startsWith(TAG_SELESAI_KIRIM)) {
    const extracted = extractTagCategoryAndDesc(
      rawKendala,
      TAG_SELESAI_KIRIM,
      rawGrouping
    );
    return {
      statusPesanan: "SELESAI KIRIM",
      kategoriAlasan: extracted.kategoriAlasan,
      deskripsi: extracted.deskripsi,
    };
  }

  if (
    rawStatus === "selesai" ||
    rawStatus === "done" ||
    rawStatus === "closed"
  ) {
    return {
      statusPesanan: "SELESAI KIRIM",
      kategoriAlasan: rawGrouping,
      deskripsi: rawKendala,
    };
  }

  if (rawStatus === "proses") {
    return {
      statusPesanan: "AKAN DIKIRIM",
      kategoriAlasan: rawGrouping,
      deskripsi: rawKendala,
    };
  }

  if (rawStatus === "eskalasi pusat bantuan") {
    return {
      statusPesanan: "REQ BATAL",
      kategoriAlasan: rawGrouping,
      deskripsi: rawKendala,
    };
  }

  return {
    statusPesanan: "",
    kategoriAlasan: rawGrouping,
    deskripsi: rawKendala,
  };
}

/**
 * Memetakan input Spreadsheet AC/AM (Kolom E, F, G) ke payload update `monitoring_tickets` SistemSAPA.
 */
export function buildSistemSapaPayloadFromAcSheet(input: {
  statusPesanan: AcOrderStatus;
  kategoriAlasan: string;
  deskripsi: string;
}): {
  status: string;
  grouping: string | null;
  kendala: string | null;
} {
  const desc = input.deskripsi.trim();
  const cat = input.kategoriAlasan.trim();
  const detailText = cat && desc ? `(${cat}) ${desc}` : cat ? `(${cat})` : desc;

  // Semua pengisian AC/AM tetap berstatus "Belum" di Monitoring HO agar diproses/divalidasi
  // terlebih dahulu oleh PIC di menu Pengajuan & Validasi AC/AM (bukan otomatis "Selesai").
  // GRUPING / ALASAN juga dibiarkan null agar tetap murni memisahkan Pilihan AC vs Validasi PIC HO.
  switch (input.statusPesanan) {
    case "REQ BATAL":
      return {
        status: "Belum",
        grouping: null,
        kendala: detailText ? `${TAG_REQ_BATAL} ${detailText}` : TAG_REQ_BATAL,
      };
    case "AKAN DIKIRIM":
      return {
        status: "Belum",
        grouping: null,
        kendala: detailText ? `${TAG_AKAN_DIKIRIM} ${detailText}` : TAG_AKAN_DIKIRIM,
      };
    case "SELESAI KIRIM":
      return {
        status: "Belum",
        grouping: null,
        kendala: detailText ? `${TAG_SELESAI_KIRIM} ${detailText}` : TAG_SELESAI_KIRIM,
      };
    case "BARANG DARI DC BELUM DIKIRIM":
      return {
        status: "Belum",
        grouping: null,
        kendala: desc ? `${TAG_DC_BELUM} ${desc}` : TAG_DC_BELUM,
      };
    case "BARANG SUDAH DITERIMA TIDAK BISA POD":
      return {
        status: "Belum",
        grouping: null,
        kendala: desc ? `${TAG_TIDAK_POD} ${desc}` : TAG_TIDAK_POD,
      };
    case "SUDAH BATAL":
      return {
        status: "Sudah Batal",
        grouping: null,
        kendala: detailText ? `${TAG_REQ_BATAL} ${detailText}` : TAG_REQ_BATAL,
      };
    case "SUDAH DIKIRIM":
      return {
        status: "Sudah Dikirim",
        grouping: null,
        kendala: desc ? `${TAG_TIDAK_POD} ${desc}` : TAG_TIDAK_POD,
      };
    default:
      return {
        status: "Belum",
        grouping: null,
        kendala: desc || null,
      };
  }
}
