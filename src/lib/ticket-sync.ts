import type { SupabaseClient } from "@supabase/supabase-js";
import { buildUpdatedBy } from "@/lib/auth";
import { parseJamToMinutes } from "@/lib/date";
import type { MonitoringTicket, TempadSession } from "@/types/database";

/**
 * Hanya mengambil kolom yang diperlukan UI TemPad-SAPA (hemat egress Supabase).
 */
export const TICKET_SELECT_COLUMNS = [
  "id",
  "tanggal",
  "jam",
  "tipe",
  "shipment",
  "kode_toko",
  "nama_toko",
  "cabang",
  "region",
  "nama_konsumen",
  "payment",
  "status_order_pusat",
  "order_type",
  "ship_date",
  "ship_hour",
  "sla",
  "nama_ac",
  "nama_am",
  "pic",
  "status",
  "kondisi_motor",
  "jumlah_personil",
  "nama_pejabat",
  "kendala",
  "grouping",
  "status_konfirmasi_toko",
  "updated_by",
  "updated_at",
].join(", ");

export function getSlaPriorityScore(sla: string | null | undefined): number {
  const s = (sla ?? "").trim();
  if (s.startsWith("7.")) return 7;
  if (s.startsWith("6.")) return 6;
  if (s.startsWith("5.")) return 5;
  if (s.startsWith("4.")) return 4;
  if (s.startsWith("3.")) return 3;
  if (s.startsWith("2.")) return 2;
  if (s.startsWith("1.")) return 1;
  return 0;
}

export function isSampaiTujuan(statusOrderPusat: string | null | undefined): boolean {
  return (statusOrderPusat ?? "").trim().toLowerCase() === "sampai tujuan";
}

export function isTicketDone(status: string | null | undefined): boolean {
  const s = (status ?? "").trim().toLowerCase();
  return s === "selesai" || s === "done" || s === "closed";
}

export function isTicketUnresponded(ticket: Pick<MonitoringTicket, "status" | "updated_by">): boolean {
  const s = (ticket.status ?? "").trim().toLowerCase();
  return (s === "" || s === "belum") && !ticket.updated_by?.trim();
}

/**
 * Mengelompokkan baris tiket harian berdasarkan (tipe, shipment), mengambil data tarikan jam terbaru,
 * lalu melampirkan ringkasan jika sudah pernah ada laporan di jam sebelumnya hari ini.
 */
export function deduplicateAndSortTickets(
  rows: MonitoringTicket[],
  options: { showSampaiTujuan?: boolean; mode?: "TOKO" | "AC_AM" } = {}
): { tickets: MonitoringTicket[]; hiddenSampaiTujuanCount: number } {
  const groups = new Map<string, MonitoringTicket[]>();

  for (const row of rows) {
    const key = `${row.tipe}::${row.shipment}`;
    const list = groups.get(key);
    if (list) {
      list.push(row);
    } else {
      groups.set(key, [row]);
    }
  }

  let hiddenSampaiTujuanCount = 0;
  const deduped: MonitoringTicket[] = [];

  for (const list of groups.values()) {
    list.sort((a, b) => {
      const jamDiff = parseJamToMinutes(a.jam) - parseJamToMinutes(b.jam);
      if (jamDiff !== 0) return jamDiff;
      return a.id - b.id;
    });

    const latest = list[list.length - 1];
    const jamHistory = Array.from(new Set(list.map((r) => r.jam).filter(Boolean)));
    const firstJam = jamHistory[0] ?? latest.jam;
    const lastJam = jamHistory[jamHistory.length - 1] ?? latest.jam;

    // Cari apakah ada laporan di jam sebelumnya jika baris terbaru masih 'Belum'
    let previousReportSummary: MonitoringTicket["previous_report_summary"] = null;
    if (isTicketUnresponded(latest) && list.length > 1) {
      for (let i = list.length - 2; i >= 0; i -= 1) {
        const prev = list[i];
        if (!isTicketUnresponded(prev)) {
          previousReportSummary = {
            jam: prev.jam,
            status: prev.status,
            kondisi_motor: prev.kondisi_motor,
            kendala: prev.kendala,
            updated_by: prev.updated_by,
          };
          break;
        }
      }
    }

    if (!options.showSampaiTujuan && isSampaiTujuan(latest.status_order_pusat)) {
      hiddenSampaiTujuanCount += 1;
      continue;
    }

    deduped.push({
      ...latest,
      first_jam: firstJam,
      last_jam: lastJam,
      jam_count: jamHistory.length,
      jam_history: jamHistory,
      previous_report_summary: previousReportSummary,
    });
  }

  if (options.mode === "AC_AM") {
    deduped.sort((a, b) => {
      const jamDiff =
        parseJamToMinutes(b.last_jam ?? b.jam) -
        parseJamToMinutes(a.last_jam ?? a.jam);
      if (jamDiff !== 0) return jamDiff;
      const acCompare = (a.nama_ac ?? "").localeCompare(b.nama_ac ?? "");
      if (acCompare !== 0) return acCompare;
      const tokoCompare = (a.kode_toko ?? "").localeCompare(b.kode_toko ?? "");
      if (tokoCompare !== 0) return tokoCompare;
      return a.shipment.localeCompare(b.shipment);
    });
  } else {
    deduped.sort((a, b) => {
      const aUnresp = isTicketUnresponded(a) ? 0 : 1;
      const bUnresp = isTicketUnresponded(b) ? 0 : 1;
      if (aUnresp !== bUnresp) return aUnresp - bUnresp;

      const aDone = isTicketDone(a.status) ? 1 : 0;
      const bDone = isTicketDone(b.status) ? 1 : 0;
      if (aDone !== bDone) return aDone - bDone;

      const slaDiff = getSlaPriorityScore(b.sla) - getSlaPriorityScore(a.sla);
      if (slaDiff !== 0) return slaDiff;

      const jamDiff =
        parseJamToMinutes(b.last_jam ?? b.jam) -
        parseJamToMinutes(a.last_jam ?? a.jam);
      if (jamDiff !== 0) return jamDiff;

      return a.shipment.localeCompare(b.shipment);
    });
  }

  return { tickets: deduped, hiddenSampaiTujuanCount };
}

export function verifyTicketOwnership(
  ticket: {
    kode_toko: string | null;
    cabang: string | null;
    nama_ac: string | null;
    nama_am: string | null;
  },
  session: TempadSession
): boolean {
  if (session.role === "TOKO") {
    return (
      (ticket.kode_toko ?? "").trim().toUpperCase() ===
      session.kode_toko.trim().toUpperCase()
    );
  }

  const branchOk =
    session.cabang === "-" ||
    (ticket.cabang ?? "").trim().toLowerCase() ===
      session.cabang.trim().toLowerCase();

  if (!branchOk) return false;

  const targetName =
    session.role === "AC"
      ? (ticket.nama_ac ?? "").trim().toLowerCase()
      : (ticket.nama_am ?? "").trim().toLowerCase();

  return targetName === session.supervisor_name.trim().toLowerCase();
}

export interface OperationalUpdateInput {
  status: string;
  kondisi_motor?: string | null;
  jumlah_personil?: number | null;
  nama_pejabat?: string | null;
  kendala?: string | null;
  grouping?: string | null;
  status_konfirmasi_toko?: string | null;
}

function cleanOrNull(val: string | null | undefined): string | null {
  const t = val?.trim();
  return t ? t : null;
}

/**
 * Menyimpan laporan operasional ke baris tiket target + menyelaraskan seluruh tarikan jam
 * pada (tanggal, tipe, shipment) yang sama hari itu, lalu mencatat log ke tempad_submission_logs.
 */
export async function syncShipmentUpdate(
  supabase: SupabaseClient,
  session: TempadSession,
  ticket: {
    id: number;
    tanggal: string;
    tipe: string;
    shipment: string;
    kode_toko: string | null;
  },
  input: OperationalUpdateInput
): Promise<MonitoringTicket> {
  const nowIso = new Date().toISOString();
  const cleanNamaPejabat = cleanOrNull(input.nama_pejabat);
  const updatedBy = buildUpdatedBy(session, cleanNamaPejabat);

  const defaultKonfirmasi =
    session.role === "TOKO"
      ? "Sudah Chat / Telepon Toko"
      : "Sudah Follow Up AC/AM";

  const payload = {
    status: input.status.trim(),
    kondisi_motor: cleanOrNull(input.kondisi_motor),
    jumlah_personil:
      typeof input.jumlah_personil === "number" ? input.jumlah_personil : null,
    nama_pejabat: cleanNamaPejabat,
    kendala: cleanOrNull(input.kendala),
    grouping: cleanOrNull(input.grouping),
    status_konfirmasi_toko:
      cleanOrNull(input.status_konfirmasi_toko) ?? defaultKonfirmasi,
    updated_by: updatedBy,
    updated_at: nowIso,
  };

  // Update seluruh tarikan jam pada (tanggal, tipe, shipment) yang sama
  // agar tab Per Jam maupun Per Shipment di SistemSAPA langsung sinkron
  let syncQuery = supabase
    .from("monitoring_tickets")
    .update(payload)
    .eq("tanggal", ticket.tanggal)
    .eq("tipe", ticket.tipe)
    .eq("shipment", ticket.shipment);

  if (session.role === "TOKO") {
    syncQuery = syncQuery.eq("kode_toko", session.kode_toko);
  }

  const { data: updatedRows, error: updateError } = await syncQuery.select(
    TICKET_SELECT_COLUMNS
  );

  if (updateError) {
    throw new Error(updateError.message);
  }

  const rows = (updatedRows ?? []) as unknown as MonitoringTicket[];
  const targetRow =
    rows.find((r) => r.id === ticket.id) ??
    rows[rows.length - 1];

  if (!targetRow) {
    throw new Error("Tiket gagal diperbarui.");
  }

  // Catat log audit ke tempad_submission_logs (best-effort)
  const actorName =
    session.role === "TOKO"
      ? cleanNamaPejabat || session.actor_name || "Tim Toko"
      : session.supervisor_name;

  await supabase.from("tempad_submission_logs").insert({
    tanggal: ticket.tanggal,
    shipment: ticket.shipment,
    kode_toko: ticket.kode_toko ?? (session.role === "TOKO" ? session.kode_toko : "-"),
    actor_role: session.role,
    actor_name: actorName.slice(0, 120),
    actor_position:
      session.role === "TOKO" ? cleanOrNull(session.actor_position) : session.role,
    submitted_status: payload.status,
    submitted_kondisi_motor: payload.kondisi_motor,
    submitted_jumlah_personil: payload.jumlah_personil,
    submitted_grouping: payload.grouping,
    submitted_kendala: payload.kendala,
  });

  return targetRow;
}
