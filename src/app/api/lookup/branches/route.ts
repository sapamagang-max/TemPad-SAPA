import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";

export async function GET() {
  try {
    const supabase = getSupabaseAdmin();
    const { data, error } = await supabase
      .from("master_cabang_pic")
      .select("cabang, region")
      .order("cabang", { ascending: true });

    if (error) throw new Error(error.message);

    return NextResponse.json({
      ok: true,
      branches: data ?? [],
    });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Gagal memuat daftar cabang.",
      },
      { status: 500 }
    );
  }
}
