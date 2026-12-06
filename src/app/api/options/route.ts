import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";

const ALLOWED_CATEGORIES = [
  "status",
  "kondisi_motor",
  "grouping",
  "status_konfirmasi",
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

    const grouped: Record<string, Array<{ id: number; label: string; urutan: number }>> = {
      status: [],
      kondisi_motor: [],
      grouping: [],
      status_konfirmasi: [],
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

    return NextResponse.json(
      { ok: true, options: grouped },
      {
        headers: {
          "Cache-Control": "public, s-maxage=60, stale-while-revalidate=120",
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
