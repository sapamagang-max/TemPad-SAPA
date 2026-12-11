import type { MonitoringTicket } from "@/types/database";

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
const TAG_DC_BELUM = "[BARANG DARI DC BELUM DIKIRIM]";
const TAG_TIDAK_POD = "[BARANG SUDAH DITERIMA TIDAK BISA POD]";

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

  if (rawStatus === "sudah batal") {
    const cleanDesc = rawKendala.startsWith(TAG_REQ_BATAL)
      ? rawKendala.slice(TAG_REQ_BATAL.length).trim()
      : rawKendala;
    return {
      statusPesanan: "SUDAH BATAL",
      kategoriAlasan: rawGrouping,
      deskripsi: cleanDesc,
    };
  }

  if (rawStatus === "sudah dikirim") {
    const cleanDesc = rawKendala.startsWith(TAG_TIDAK_POD)
      ? rawKendala.slice(TAG_TIDAK_POD.length).trim()
      : rawKendala;
    return {
      statusPesanan: "SUDAH DIKIRIM",
      kategoriAlasan: rawGrouping,
      deskripsi: cleanDesc,
    };
  }

  if (rawKendala.startsWith(TAG_REQ_BATAL)) {
    return {
      statusPesanan: "REQ BATAL",
      kategoriAlasan: rawGrouping,
      deskripsi: rawKendala.slice(TAG_REQ_BATAL.length).trim(),
    };
  }

  if (rawKendala.startsWith(TAG_DC_BELUM)) {
    return {
      statusPesanan: "BARANG DARI DC BELUM DIKIRIM",
      kategoriAlasan: "",
      deskripsi: rawKendala.slice(TAG_DC_BELUM.length).trim(),
    };
  }

  if (rawKendala.startsWith(TAG_TIDAK_POD)) {
    return {
      statusPesanan: "BARANG SUDAH DITERIMA TIDAK BISA POD",
      kategoriAlasan: "",
      deskripsi: rawKendala.slice(TAG_TIDAK_POD.length).trim(),
    };
  }

  if (rawKendala.startsWith(TAG_AKAN_DIKIRIM)) {
    return {
      statusPesanan: "AKAN DIKIRIM",
      kategoriAlasan: rawGrouping,
      deskripsi: rawKendala.slice(TAG_AKAN_DIKIRIM.length).trim(),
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

  switch (input.statusPesanan) {
    case "REQ BATAL":
      return {
        status: "Eskalasi Pusat Bantuan",
        grouping: cat || null,
        kendala: desc ? `${TAG_REQ_BATAL} ${desc}` : TAG_REQ_BATAL,
      };
    case "AKAN DIKIRIM":
      return {
        status: "Proses",
        grouping: cat || null,
        kendala: desc ? `${TAG_AKAN_DIKIRIM} ${desc}` : TAG_AKAN_DIKIRIM,
      };
    case "SELESAI KIRIM":
      return {
        status: "Selesai",
        grouping: cat || null,
        kendala: desc || null,
      };
    case "BARANG DARI DC BELUM DIKIRIM":
      return {
        status: "Proses",
        grouping: "Kendala Driver / Armada",
        kendala: desc ? `${TAG_DC_BELUM} ${desc}` : TAG_DC_BELUM,
      };
    case "BARANG SUDAH DITERIMA TIDAK BISA POD":
      return {
        status: "Eskalasi Pusat Bantuan",
        grouping: "Kendala Aplikasi / Sistem",
        kendala: desc ? `${TAG_TIDAK_POD} ${desc}` : TAG_TIDAK_POD,
      };
    case "SUDAH BATAL":
      return {
        status: "Sudah Batal",
        grouping: cat || null,
        kendala: desc ? `${TAG_REQ_BATAL} ${desc}` : TAG_REQ_BATAL,
      };
    case "SUDAH DIKIRIM":
      return {
        status: "Sudah Dikirim",
        grouping: cat || null,
        kendala: desc ? `${TAG_TIDAK_POD} ${desc}` : TAG_TIDAK_POD,
      };
    default:
      return {
        status: "Proses",
        grouping: cat || null,
        kendala: desc || null,
      };
  }
}
