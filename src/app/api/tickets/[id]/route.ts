import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { updateTicketSchema } from "@/lib/schemas";
import { getSupabaseAdmin } from "@/lib/supabase";
import {
  syncShipmentUpdate,
  verifyTicketOwnership,
} from "@/lib/ticket-sync";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function PATCH(request: Request, context: RouteContext) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json(
        { ok: false, error: "Silakan pilih Toko atau AC/AM terlebih dahulu." },
        { status: 401 }
      );
    }

    const { id } = await context.params;
    const numericId = Number(id);
    if (!Number.isInteger(numericId) || numericId <= 0) {
      return NextResponse.json(
        { ok: false, error: "Nomor ID shipment tidak valid." },
        { status: 400 }
      );
    }

    const body = await request.json();
    const parsed = updateTicketSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          ok: false,
          error:
            parsed.error.issues[0]?.message ??
            "Periksa kembali isian laporan Anda.",
        },
        { status: 400 }
      );
    }

    const supabase = getSupabaseAdmin();
    const { data: ticket, error: fetchError } = await supabase
      .from("monitoring_tickets")
      .select(
        "id, tanggal, tipe, shipment, kode_toko, cabang, nama_ac, nama_am, kondisi_motor, jumlah_personil, nama_pejabat, grouping, kendala"
      )
      .eq("id", numericId)
      .maybeSingle();

    if (fetchError) throw new Error(fetchError.message);
    if (!ticket) {
      return NextResponse.json(
        { ok: false, error: "Data shipment tidak ditemukan." },
        { status: 404 }
      );
    }

    if (!verifyTicketOwnership(ticket, session)) {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Anda tidak memiliki akses untuk mengubah shipment milik toko lain.",
        },
        { status: 403 }
      );
    }

    const updated = await syncShipmentUpdate(
      supabase,
      session,
      ticket,
      parsed.data
    );

    return NextResponse.json({
      ok: true,
      ticket: updated,
    });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Gagal menyimpan laporan shipment.",
      },
      { status: 500 }
    );
  }
}
