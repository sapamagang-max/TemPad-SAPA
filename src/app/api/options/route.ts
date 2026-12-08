import { NextResponse } from "next/server";
import {
  DEFAULT_PEMBATALAN_CATEGORIES,
  DEFAULT_REQ_BATAL_CATEGORIES,
} from "@/lib/ac-am-status";
import { getSupabaseAdmin } from "@/lib/supabase";

const ALLOWED_CATEGORIES = [
  "status",
  "kondisi_motor",
  "grouping",
  "status_konfirmasi",
  "alasan_req_batal",
  "alasan_pembatalan",
] as const;

export async function GET() {
  try {
    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase
      .from("dropdown_options")
      .select("id, kategori, label, urutan, is_active")
      .in("kategori", [...ALLOWED_CATEGORIES])
      .eq("is_active", true)
      .order("urutan", { ascending: true });

    if (error) throw new Error(error.message);

    const grouped: Record<
      string,
      Array<{ id: number; label: string; urutan: number }>
    > = {
      status: [],
      kondisi_motor: [],
      grouping: [],
      status_konfirmasi: [],
      alasan_req_batal: [],
      alasan_pembatalan: [],
    };

    for (const row of data ?? []) {
      if (grouped[row.kategori]) {
        grouped[row.kategori].push({
          id: row.id,
          label: row.label,
          urutan: row.urutan,
        });
      }
    }

    // Jika tabel belum memiliki opsi alasan_req_batal, gunakan 8 pilihan default dari template
    if (grouped.alasan_req_batal.length === 0) {
      grouped.alasan_req_batal = DEFAULT_REQ_BATAL_CATEGORIES.map(
        (label, index) => ({
          id: -(index + 1),
          label,
          urutan: index + 1,
        })
      );
    }

    // Jika tabel belum memiliki opsi alasan_pembatalan, gunakan 7 pilihan awal Pembatalan
    if (grouped.alasan_pembatalan.length === 0) {
      grouped.alasan_pembatalan = DEFAULT_PEMBATALAN_CATEGORIES.map(
        (label, index) => ({
          id: -(100 + index + 1),
          label,
          urutan: index + 1,
        })
      );
    }

    return NextResponse.json(
      { ok: true, options: grouped },
      {
        headers: {
          "Cache-Control": "no-store",
        },
      }
    );
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Gagal memuat opsi dropdown dari SistemSAPA.",
      },
      { status: 500 }
    );
  }
}
