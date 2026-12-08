import { NextResponse } from "next/server";
import { z } from "zod";
import { getSession } from "@/lib/auth";
import { updateTicketSchema } from "@/lib/schemas";
import { getSupabaseAdmin } from "@/lib/supabase";
import {
  syncShipmentUpdate,
  verifyTicketOwnership,
} from "@/lib/ticket-sync";

const batchUpdateSchema = z.object({
  ticketIds: z
    .array(z.number().int().positive())
    .min(1, "Pilih minimal 1 shipment.")
    .max(100, "Maksimal 100 shipment sekaligus."),
  report: updateTicketSchema,
});

export async function POST(request: Request) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json(
        { ok: false, error: "Silakan pilih Toko atau AC/AM terlebih dahulu." },
        { status: 401 }
      );
    }

    const body = await request.json();
    const parsed = batchUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          ok: false,
          error:
            parsed.error.issues[0]?.message ??
            "Pilihan shipment atau isi laporan belum valid.",
        },
        { status: 400 }
      );
    }

    const supabase = getSupabaseAdmin();
    const { data: tickets, error: fetchError } = await supabase
      .from("monitoring_tickets")
      .select(
        "id, tanggal, tipe, shipment, kode_toko, cabang, nama_ac, nama_am, kondisi_motor, jumlah_personil, nama_pejabat, grouping, kendala"
      )
      .in("id", parsed.data.ticketIds);

    if (fetchError) throw new Error(fetchError.message);
    if (!tickets || tickets.length === 0) {
      return NextResponse.json(
        { ok: false, error: "Shipment yang dipilih tidak ditemukan." },
        { status: 404 }
      );
    }

    for (const ticket of tickets) {
      if (!verifyTicketOwnership(ticket, session)) {
        return NextResponse.json(
          {
            ok: false,
            error:
              "Terdapat shipment di luar wilayah toko/supervisi Anda. Perubahan dibatalkan.",
          },
          { status: 403 }
        );
      }
    }

    const updatedTickets = [];
    for (const ticket of tickets) {
      const updated = await syncShipmentUpdate(
        supabase,
        session,
        ticket,
        parsed.data.report
      );
      updatedTickets.push(updated);
    }

    return NextResponse.json({
      ok: true,
      updatedCount: updatedTickets.length,
      tickets: updatedTickets,
    });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Gagal menyimpan laporan massal.",
      },
      { status: 500 }
    );
  }
}
