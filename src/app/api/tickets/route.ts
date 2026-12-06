import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getWibTodayDate } from "@/lib/date";
import { getSupabaseAdmin } from "@/lib/supabase";
import {
  deduplicateAndSortTickets,
  TICKET_SELECT_COLUMNS,
} from "@/lib/ticket-sync";
import type { MonitoringTicket } from "@/types/database";

export async function GET(request: Request) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json(
        { ok: false, error: "Silakan pilih Toko atau AC/AM terlebih dahulu." },
        { status: 401 }
      );
    }

    const { searchParams } = new URL(request.url);
    const tanggalParam = searchParams.get("tanggal")?.trim();
    const tanggal =
      tanggalParam && /^\d{4}-\d{2}-\d{2}$/.test(tanggalParam)
        ? tanggalParam
        : getWibTodayDate();
    const showSampaiTujuan = searchParams.get("showSampaiTujuan") === "1";
    const filterKodeToko = searchParams.get("kode_toko")?.trim().toUpperCase();

    const supabase = getSupabaseAdmin();

    let query = supabase
      .from("monitoring_tickets")
      .select(TICKET_SELECT_COLUMNS)
      .eq("tanggal", tanggal);

    if (session.role === "TOKO") {
      query = query.eq("kode_toko", session.kode_toko);
    } else {
      if (session.cabang !== "-") {
        query = query.eq("cabang", session.cabang);
      }
      if (session.role === "AC") {
        query = query.ilike("nama_ac", session.supervisor_name);
      } else {
        query = query.ilike("nama_am", session.supervisor_name);
      }
      if (filterKodeToko) {
        query = query.eq("kode_toko", filterKodeToko);
      }
    }

    const { data, error } = await query.limit(3000);
    if (error) throw new Error(error.message);

    const rawRows = (data ?? []) as unknown as MonitoringTicket[];

    // Jika tanggal yang dipilih belum ada data sama sekali, cek tanggal terakhir yang ada data
    let latestAvailableDate: string | null = null;
    if (rawRows.length === 0) {
      let latestQuery = supabase
        .from("monitoring_tickets")
        .select("tanggal")
        .order("tanggal", { ascending: false })
        .limit(1);

      if (session.role === "TOKO") {
        latestQuery = latestQuery.eq("kode_toko", session.kode_toko);
      } else {
        if (session.cabang !== "-") {
          latestQuery = latestQuery.eq("cabang", session.cabang);
        }
        if (session.role === "AC") {
          latestQuery = latestQuery.ilike("nama_ac", session.supervisor_name);
        } else {
          latestQuery = latestQuery.ilike("nama_am", session.supervisor_name);
        }
      }

      const { data: latestRow } = await latestQuery.maybeSingle();
      latestAvailableDate = latestRow?.tanggal ?? null;
    }

    const { tickets, hiddenSampaiTujuanCount } = deduplicateAndSortTickets(
      rawRows,
      {
        showSampaiTujuan,
        mode: session.role === "TOKO" ? "TOKO" : "AC_AM",
      }
    );

    return NextResponse.json({
      ok: true,
      tanggal,
      latestAvailableDate,
      hiddenSampaiTujuanCount,
      tickets,
    });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Gagal memuat daftar shipment.",
      },
      { status: 500 }
    );
  }
}
