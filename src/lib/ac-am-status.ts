import type {
  DropdownOptionItem,
  MonitoringTicket,
  PublicWorkflowNode,
} from "@/types/database";

export const REQ_BATAL_INFO_TEXT =
  "Pilih Status Pesanan [REQ BATAL] agar bisa langsung diproses tim HO Digital Store";

const EXCLUDED_AC_DELIVERY_GROUPING_KEYWORDS = [
  "pembatalan",
  "req batal",
  "request batal",
  "batal",
  "cancel",
];

export const DC_BELUM_DIKIRIM_GROUPING_LABEL = "Barang Dari DC Belum Dikirim";

export function isTagiOrderType(orderType?: string | null): boolean {
  return (orderType ?? "")
    .replace(/[\s_-]+/g, "")
    .toUpperCase()
    .includes("TAGI");
}

/**
 * Menyaring opsi Grouping Kendala untuk status pengiriman AC/AM (AKAN DIKIRIM / SELESAI KIRIM)
 * agar pilihan pembatalan tidak muncul ganda, sekaligus menyertakan opsi
 * "Barang Dari DC Belum Dikirim" yang dipindahkan dari dropdown Status Pesanan.
 */
export function filterAcDeliveryGroupingOptions(
  options: DropdownOptionItem[]
): DropdownOptionItem[] {
  const filtered = options.filter((opt) => {
    const lower = opt.label.trim().toLowerCase();
    if (!lower) return false;
    return !EXCLUDED_AC_DELIVERY_GROUPING_KEYWORDS.some((kw) =>
      lower.includes(kw)
    );
  });
  const hasDcBelum = filtered.some(
    (opt) =>
      opt.label.trim().toLowerCase() ===
      DC_BELUM_DIKIRIM_GROUPING_LABEL.toLowerCase()
  );
  if (!hasDcBelum) {
    filtered.push({
      id: -9001,
      label: DC_BELUM_DIKIRIM_GROUPING_LABEL,
      urutan: 999,
    });
  }
  return filtered;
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

export const TAG_REQ_BATAL_TOKO = "[REQ BATAL TOKO]";
const TAG_REQ_BATAL = "[REQ BATAL]";
const TAG_AKAN_DIKIRIM = "[AKAN DIKIRIM]";
const TAG_SELESAI_KIRIM = "[SELESAI KIRIM]";
const TAG_DC_BELUM = "[BARANG DARI DC BELUM DIKIRIM]";
const TAG_TIDAK_POD = "[BARANG SUDAH DITERIMA TIDAK BISA POD]";

export function isGenericPembatalanGrouping(raw?: string | null): boolean {
  return (raw ?? "").trim().toLowerCase() === "pembatalan order";
}

/**
 * Mengembalikan `true` jika pesanan ini diajukan "Pembatalan Order" oleh Anak Toko
 * dan BELUM divalidasi/diproses ulang oleh AC/AM dengan Bukti / Otorisasi.
 * Jika AC/AM tidak memvalidasi, status tiket di database tetap "Selesai" (tidak masuk /pengajuan HO).
 */
export function isTokoReqBatalPendingAc(ticket: MonitoringTicket): boolean {
  const upd = (ticket.updated_by ?? "").trim().toUpperCase();
  if (!upd.startsWith("TOKO:")) return false;
  const kendalaUpper = (ticket.kendala ?? "").trim().toUpperCase();
  if (kendalaUpper.startsWith(TAG_REQ_BATAL_TOKO)) {
    return true;
  }
  return isGenericPembatalanGrouping(ticket.grouping);
}

/**
 * Mengekstrak informasi permintaan pembatalan dari Anak Toko untuk ditampilkan sebagai badge & prefill AC/AM.
 */
export function extractTokoReqBatalInfo(ticket: MonitoringTicket): {
  isTokoReqBatal: boolean;
  alasan: string;
  catatan: string;
  pelapor: string;
} {
  const isTokoReq = isTokoReqBatalPendingAc(ticket);
  if (!isTokoReq) {
    return { isTokoReqBatal: false, alasan: "", catatan: "", pelapor: "" };
  }
  const rawKendala = ticket.kendala?.trim() ?? "";
  const rawGrouping = ticket.grouping?.trim() ?? "";
  const safeGrouping = isGenericPembatalanGrouping(rawGrouping) ? "" : rawGrouping;
  const extracted = rawKendala.toUpperCase().startsWith(TAG_REQ_BATAL_TOKO)
    ? extractTagCategoryAndDesc(rawKendala, TAG_REQ_BATAL_TOKO, safeGrouping)
    : { kategoriAlasan: safeGrouping, deskripsi: rawKendala };

  const pelapor =
    ticket.nama_pejabat?.trim() ||
    (ticket.updated_by ?? "").replace(/^TOKO:\s*/i, "").trim() ||
    "Anak Toko";

  return {
    isTokoReqBatal: true,
    alasan: extracted.kategoriAlasan || safeGrouping,
    catatan: extracted.deskripsi,
    pelapor,
  };
}

function extractTagCategoryAndDesc(
  rawKendala: string,
  tag: string,
  fallbackGrouping: string
): { kategoriAlasan: string; deskripsi: string } {
  const rest = rawKendala.toUpperCase().startsWith(tag.toUpperCase())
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
 * Mengembalikan `true` jika Status Pesanan yang dipilih AC/AM mewajibkan pengisian
 * kolom Kategori / Grouping (seperti REQ BATAL, AKAN DIKIRIM, dan SELESAI KIRIM).
 */
export function requiresCategoryForStatus(status: AcOrderStatus): boolean {
  const meta = getAcStatusMeta(status);
  return Boolean(meta && meta.needsCategory !== "NONE");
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

  // Prioritaskan tag eksplisit yang dipilih AC/AM agar pengajuan (REQ BATAL / TIDAK BISA POD / dll.)
  // tetap terbaca jelas jenis pengajuannya, sementara progres PIC tampil terpisah di kolom/badge "Proses PIC HO".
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
      statusPesanan: "AKAN DIKIRIM",
      kategoriAlasan:
        extracted.kategoriAlasan || DC_BELUM_DIKIRIM_GROUPING_LABEL,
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

  // Jika Anak Toko mengajukan Pembatalan Order (belum divalidasi Bukti/Otorisasi oleh AC/AM),
  // prefill sebagai REQ BATAL + alasan spesifik dari Anak Toko agar AC/AM tinggal validasi Bukti/Otorisasi.
  if (isTokoReqBatalPendingAc(ticket)) {
    const info = extractTokoReqBatalInfo(ticket);
    return {
      statusPesanan: "REQ BATAL",
      kategoriAlasan: info.alasan,
      deskripsi: info.catatan,
    };
  }

  if (
    rawStatus === "sudah batal" ||
    rawStatus === "pembatalan selesai" ||
    rawStatus === "pembatalan ditolak"
  ) {
    return {
      statusPesanan: "REQ BATAL",
      kategoriAlasan: rawGrouping,
      deskripsi: rawKendala,
    };
  }

  if (
    rawStatus === "sudah dikirim" ||
    rawStatus === "titik sudah disesuaikan" ||
    rawStatus === "pod ditolak" ||
    rawStatus === "status pesanan sudah selesai"
  ) {
    return {
      statusPesanan: "BARANG SUDAH DITERIMA TIDAK BISA POD",
      kategoriAlasan: rawGrouping,
      deskripsi: rawKendala,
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

export interface PicProgressBadgeInfo {
  state: "WAITING" | "IN_PROGRESS" | "DONE";
  label: string;
  pillClass: string;
  picName: string | null;
  triggerKey: "REQ_BATAL" | "TIDAK_BISA_POD" | "DC_BELUM" | "LAINNYA";
  /** True jika hasil proses PIC butuh tindakan / feedback ulang dari AC atau Anak Toko (mis. Ditolak / POD Terkunci / Eskalasi) */
  needsAcAction: boolean;
}

const AC_ACTION_REQUIRED_KEYWORDS = [
  "ditolak",
  "terkunci",
  "kunci",
  "eskalasi",
  "revisi",
  "gagal",
  "ulang",
  "belum bisa",
  "tidak bisa",
  "butuh",
  "konfirmasi",
  "pending",
  "proses",
];

/**
 * Menentukan apakah status hasil proses PIC HO membutuhkan tindak lanjut lagi oleh AC/Toko
 * (contoh: "Pesanan POD Masih Terkunci", "POD Ditolak", "Pembatalan Ditolak", "Eskalasi Pusat Bantuan").
 */
export function isPicStatusNeedsAcAction(
  rawStatus: string,
  marksProcessed?: boolean
): boolean {
  const lower = rawStatus.trim().toLowerCase();
  if (!lower || lower === "belum") return false;
  if (AC_ACTION_REQUIRED_KEYWORDS.some((kw) => lower.includes(kw))) {
    return true;
  }
  if (marksProcessed === false) {
    return true;
  }
  return false;
}

function getTonePillClass(tone?: string | null): string {
  switch ((tone ?? "").trim().toLowerCase()) {
    case "purple":
      return "border-purple-900 bg-purple-700 text-white";
    case "emerald":
    case "green":
      return "border-emerald-900 bg-emerald-700 text-white";
    case "red":
    case "danger":
      return "border-red-900 bg-[#E31E24] text-white";
    case "blue":
      return "border-blue-900 bg-[#00529B] text-white";
    case "amber":
    case "yellow":
      return "border-amber-700 bg-amber-300 text-zinc-950";
    case "orange":
      return "border-orange-900 bg-orange-600 text-white";
    case "teal":
      return "border-teal-900 bg-teal-600 text-white";
    case "pink":
      return "border-pink-900 bg-pink-600 text-white";
    case "indigo":
      return "border-indigo-900 bg-indigo-700 text-white";
    case "zinc":
      return "border-zinc-900 bg-zinc-700 text-white";
    default:
      return "border-emerald-900 bg-emerald-700 text-white";
  }
}

export function isTrackableAcPengajuan(ticket: MonitoringTicket): boolean {
  if (isTokoReqBatalPendingAc(ticket)) return false;
  const parsed = parseTicketToAcSpreadsheet(ticket);
  return (
    parsed.statusPesanan === "REQ BATAL" ||
    parsed.statusPesanan === "BARANG SUDAH DITERIMA TIDAK BISA POD" ||
    parsed.statusPesanan === "BARANG DARI DC BELUM DIKIRIM"
  );
}

/**
 * Mengurai status proses dari PIC HO untuk ditampilkan kepada AC/AM di TemPad-SAPA
 * lengkap dengan warna yang diatur Admin pada Flow Node STATUS MONITORING.
 */
export function resolvePicProgressForAc(
  ticket: MonitoringTicket,
  workflowNodes: PublicWorkflowNode[] = []
): PicProgressBadgeInfo | null {
  if (isTokoReqBatalPendingAc(ticket)) {
    return null;
  }
  const parsed = parseTicketToAcSpreadsheet(ticket);
  const triggerKey: PicProgressBadgeInfo["triggerKey"] | null =
    parsed.statusPesanan === "REQ BATAL"
      ? "REQ_BATAL"
      : parsed.statusPesanan === "BARANG SUDAH DITERIMA TIDAK BISA POD"
        ? "TIDAK_BISA_POD"
        : parsed.statusPesanan === "BARANG DARI DC BELUM DIKIRIM"
          ? "DC_BELUM"
          : null;

  const rawStatus = (ticket.status ?? "").trim();
  const statusLower = rawStatus.toLowerCase();
  const updRaw = (ticket.updated_by ?? "").trim();
  const updUpper = updRaw.toUpperCase();
  const isFromField =
    updUpper.startsWith("AC:") ||
    updUpper.startsWith("AM:") ||
    updUpper.startsWith("TOKO:");
  const picName = updRaw && !isFromField ? updRaw : null;

  const isWaitingStatus =
    !statusLower ||
    statusLower === "belum" ||
    statusLower === "menunggu proses" ||
    statusLower === "diajukan";

  if (!triggerKey) {
    // Bukan kategori pengajuan (misal AKAN DIKIRIM / SELESAI KIRIM / kosong)
    // Tampilkan hanya jika PIC HO sudah menuliskan status khusus non-Belum
    if (!picName || isWaitingStatus) return null;
  }

  const effectiveTrigger = triggerKey ?? "LAINNYA";

  if (isWaitingStatus || (isFromField && statusLower === "belum")) {
    return {
      state: "WAITING",
      label: "Menunggu PIC",
      pillClass: "border-amber-400 bg-amber-100 text-amber-950",
      picName: null,
      triggerKey: effectiveTrigger,
      needsAcAction: false,
    };
  }

  const matchedNode =
    workflowNodes.find(
      (n) =>
        n.triggerKey.toUpperCase() === effectiveTrigger &&
        (n.nextStatus.trim().toLowerCase() === statusLower ||
          n.actionLabel.trim().toLowerCase() === statusLower)
    ) ??
    workflowNodes.find(
      (n) =>
        n.nextStatus.trim().toLowerCase() === statusLower ||
        n.actionLabel.trim().toLowerCase() === statusLower
    ) ??
    null;

  if (matchedNode) {
    const needsAcAction = isPicStatusNeedsAcAction(
      rawStatus,
      matchedNode.marksProcessed
    );
    return {
      state: matchedNode.marksProcessed && !needsAcAction ? "DONE" : "IN_PROGRESS",
      label: rawStatus,
      pillClass: getTonePillClass(matchedNode.badgeTone),
      picName,
      triggerKey: effectiveTrigger,
      needsAcAction,
    };
  }

  // Fallback warna bawaan jika node belum dimuat/diubah
  let fallbackPill = "border-blue-800 bg-[#00529B] text-white";
  let fallbackDone = true;
  const needsAcAction = isPicStatusNeedsAcAction(rawStatus);
  if (statusLower === "sudah batal" || statusLower === "pembatalan selesai") {
    fallbackPill = "border-purple-900 bg-purple-700 text-white";
  } else if (
    statusLower.includes("ditolak") ||
    statusLower.includes("terkunci")
  ) {
    fallbackPill = "border-red-900 bg-[#E31E24] text-white";
    fallbackDone = false;
  } else if (statusLower.includes("eskalasi")) {
    fallbackPill = "border-amber-700 bg-amber-300 text-zinc-950";
    fallbackDone = false;
  } else if (
    statusLower === "sudah dikirim" ||
    statusLower === "titik sudah disesuaikan" ||
    statusLower === "status pesanan sudah selesai" ||
    statusLower === "selesai"
  ) {
    fallbackPill = "border-emerald-900 bg-emerald-700 text-white";
  } else if (statusLower === "proses" || needsAcAction) {
    fallbackPill = "border-orange-900 bg-orange-600 text-white";
    fallbackDone = false;
  }

  return {
    state: fallbackDone && !needsAcAction ? "DONE" : "IN_PROGRESS",
    label: rawStatus,
    pillClass: fallbackPill,
    picName,
    triggerKey: effectiveTrigger,
    needsAcAction,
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
  // GRUPING / ALASAN langsung diisi murni dengan Kategori / Grouping yang dipilih AC/AM
  // agar Pareto Analytics & Google Sheets mencatat alasan nyatanya (bukan disatukan menjadi "Pembatalan Order").
  switch (input.statusPesanan) {
    case "REQ BATAL":
      return {
        status: "Belum",
        grouping: cat || null,
        kendala: detailText ? `${TAG_REQ_BATAL} ${detailText}` : TAG_REQ_BATAL,
      };
    case "AKAN DIKIRIM":
      return {
        status: "Belum",
        grouping: cat || null,
        kendala: detailText ? `${TAG_AKAN_DIKIRIM} ${detailText}` : TAG_AKAN_DIKIRIM,
      };
    case "SELESAI KIRIM":
      return {
        status: "Belum",
        grouping: cat || null,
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
        grouping: cat || null,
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
        grouping: cat || null,
        kendala: desc || null,
      };
  }
}
