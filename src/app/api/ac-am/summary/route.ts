import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getWibTodayDate } from "@/lib/date";
import { getSupabaseAdmin } from "@/lib/supabase";
import {
  deduplicateAndSortTickets,
  getSlaPriorityScore,
  isTicketDone,
  isTicketUnresponded,
  TICKET_SELECT_COLUMNS,
} from "@/lib/ticket-sync";
import type { MonitoringTicket } from "@/types/database";

export interface AcStoreSummaryItem {
  kode_toko: string;
  nama_toko: string;
  tipe_toko: "DS" | "REG" | null;
  no_toko: string | null;
  total_active: number;
  belum_diisi: number;
  dalam_proses: number;
  selesai: number;
  max_sla: string | null;
  latest_jam: string | null;
  last_updated_by: string | null;
}

export async function GET(request: Request) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json(
        { ok: false, error: "Silakan pilih Toko atau AC/AM terlebih dahulu." },
        { status: 401 }
      );
    }

    if (session.role !== "AC" && session.role !== "AM") {
      return NextResponse.json(
        { ok: false, error: "Halaman ini khusus untuk peran AC atau AM." },
        { status: 403 }
      );
    }

    const { searchParams } = new URL(request.url);
    const tanggalParam = searchParams.get("tanggal")?.trim();
    const tanggal =
      tanggalParam && /^\d{4}-\d{2}-\d{2}$/.test(tanggalParam)
        ? tanggalParam
        : getWibTodayDate();
    const showSampaiTujuan = searchParams.get("showSampaiTujuan") !== "0";

    const supabase = getSupabaseAdmin();
    const supCol = session.role === "AC" ? "nama_ac" : "nama_am";

    let storesQuery = supabase
      .from("master_toko")
      .select("kode_toko, nama_toko, tipe_toko, no_toko")
      .ilike(supCol, session.supervisor_name);

    let ticketsQuery = supabase
      .from("monitoring_tickets")
      .select(TICKET_SELECT_COLUMNS)
      .eq("tanggal", tanggal)
      .ilike(supCol, session.supervisor_name);

    if (session.cabang !== "-") {
      storesQuery = storesQuery.eq("cabang", session.cabang);
      ticketsQuery = ticketsQuery.eq("cabang", session.cabang);
    }

    const [storesRes, ticketsRes] = await Promise.all([
      storesQuery.order("kode_toko", { ascending: true }).limit(500),
      ticketsQuery.limit(4000),
    ]);

    if (storesRes.error) throw new Error(storesRes.error.message);
    if (ticketsRes.error) throw new Error(ticketsRes.error.message);

    const rawRows = (ticketsRes.data ?? []) as unknown as MonitoringTicket[];

    let latestAvailableDate: string | null = null;
    if (rawRows.length === 0) {
      let latestQuery = supabase
        .from("monitoring_tickets")
        .select("tanggal")
        .ilike(supCol, session.supervisor_name)
        .order("tanggal", { ascending: false })
        .limit(1);

      if (session.cabang !== "-") {
        latestQuery = latestQuery.eq("cabang", session.cabang);
      }

      const { data: latestRow } = await latestQuery.maybeSingle();
      latestAvailableDate = latestRow?.tanggal ?? null;
    }

    const { tickets, hiddenSampaiTujuanCount } = deduplicateAndSortTickets(
      rawRows,
      {
        showSampaiTujuan,
        mode: "AC_AM",
      }
    );

    const storeMap = new Map<string, AcStoreSummaryItem>();

    // Inisialisasi dari master_toko agar semua toko binaan (termasuk 0 pending & no_toko WA) tersedia
    for (const st of storesRes.data ?? []) {
      const code = st.kode_toko.trim().toUpperCase();
      storeMap.set(code, {
        kode_toko: code,
        nama_toko: st.nama_toko?.trim() || "-",
        tipe_toko:
          st.tipe_toko === "DS" || st.tipe_toko === "REG" ? st.tipe_toko : null,
        no_toko: st.no_toko?.trim() || null,
        total_active: 0,
        belum_diisi: 0,
        dalam_proses: 0,
        selesai: 0,
        max_sla: null,
        latest_jam: null,
        last_updated_by: null,
      });
    }

    // Agregasikan tiket yang sudah dideduplikasi ke per toko
    for (const t of tickets) {
      const code = (t.kode_toko ?? "-").trim().toUpperCase();
      let entry = storeMap.get(code);
      if (!entry) {
        entry = {
          kode_toko: code,
          nama_toko: t.nama_toko?.trim() || "-",
          tipe_toko: t.tipe ?? null,
          no_toko: null,
          total_active: 0,
          belum_diisi: 0,
          dalam_proses: 0,
          selesai: 0,
          max_sla: null,
          latest_jam: null,
          last_updated_by: null,
        };
        storeMap.set(code, entry);
      }

      entry.total_active += 1;
      if (isTicketUnresponded(t)) {
        entry.belum_diisi += 1;
      } else if (isTicketDone(t.status)) {
        entry.selesai += 1;
      } else {
        entry.dalam_proses += 1;
      }

      if (
        getSlaPriorityScore(t.sla) > getSlaPriorityScore(entry.max_sla)
      ) {
        entry.max_sla = t.sla;
      }

      const jamVal = t.last_jam ?? t.jam;
      if (!entry.latest_jam || jamVal > entry.latest_jam) {
        entry.latest_jam = jamVal;
      }

      if (t.updated_by?.trim()) {
        entry.last_updated_by = t.updated_by.trim();
      }
    }

    const stores = Array.from(storeMap.values()).sort((a, b) => {
      if (b.belum_diisi !== a.belum_diisi) return b.belum_diisi - a.belum_diisi;
      const slaDiff =
        getSlaPriorityScore(b.max_sla) - getSlaPriorityScore(a.max_sla);
      if (slaDiff !== 0) return slaDiff;
      if (b.total_active !== a.total_active) {
        return b.total_active - a.total_active;
      }
      return a.kode_toko.localeCompare(b.kode_toko);
    });

    return NextResponse.json({
      ok: true,
      tanggal,
      latestAvailableDate,
      hiddenSampaiTujuanCount,
      totalSupervisedStores: storesRes.data?.length ?? stores.length,
      stores,
      tickets,
    });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Gagal memuat rekap toko binaan AC/AM.",
      },
      { status: 500 }
    );
  }
}
