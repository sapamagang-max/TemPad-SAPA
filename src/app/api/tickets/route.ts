import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getWibTodayDate, shiftWibDate } from "@/lib/date";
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
    const includeYesterday = searchParams.get("includeYesterday") === "1";
    const yesterdayTanggal = shiftWibDate(tanggal, -1);
    const showSampaiTujuan = searchParams.get("showSampaiTujuan") === "1";
    const filterKodeToko = searchParams.get("kode_toko")?.trim().toUpperCase();

    const supabase = getSupabaseAdmin();

    let query = supabase
      .from("monitoring_tickets")
      .select(TICKET_SELECT_COLUMNS);

    if (includeYesterday) {
      query = query.in("tanggal", [tanggal, yesterdayTanggal]);
    } else {
      query = query.eq("tanggal", tanggal);
    }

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

    const { data, error } = await query.limit(4000);
    if (error) throw new Error(error.message);

    const rawRows = (data ?? []) as unknown as MonitoringTicket[];
    const todayRawRows = includeYesterday
      ? rawRows.filter((r) => r.tanggal === tanggal)
      : rawRows;
    const yesterdayRawRows = includeYesterday
      ? rawRows.filter((r) => r.tanggal === yesterdayTanggal)
      : [];

    // Jika tanggal yang dipilih (& kemarin) belum ada data sama sekali, cek tanggal terakhir yang ada data
    let latestAvailableDate: string | null = null;
    if (todayRawRows.length === 0 && yesterdayRawRows.length === 0) {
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

    const mode = session.role === "TOKO" ? "TOKO" : "AC_AM";
    const todayRes = deduplicateAndSortTickets(todayRawRows, {
      showSampaiTujuan,
      mode,
    });
    const yesterdayRes = includeYesterday
      ? deduplicateAndSortTickets(yesterdayRawRows, {
          showSampaiTujuan,
          mode,
        })
      : { tickets: [], hiddenSampaiTujuanCount: 0 };

    return NextResponse.json({
      ok: true,
      tanggal,
      yesterdayTanggal,
      latestAvailableDate,
      hiddenSampaiTujuanCount: todayRes.hiddenSampaiTujuanCount,
      yesterdayHiddenSampaiTujuanCount: yesterdayRes.hiddenSampaiTujuanCount,
      tickets: todayRes.tickets,
      yesterdayTickets: yesterdayRes.tickets,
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
