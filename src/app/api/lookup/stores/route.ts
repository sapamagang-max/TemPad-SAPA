import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";

interface StoreLookupItem {
  kode_toko: string;
  nama_toko: string;
  cabang: string | null;
  tipe_toko: "DS" | "REG" | null;
  nama_ac: string | null;
  nama_am: string | null;
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const rawQ = searchParams.get("q")?.trim() ?? "";
    const cabang = searchParams.get("cabang")?.trim() ?? "";

    const sanitized = rawQ.replace(/[,%()*]/g, " ").trim();
    if (sanitized.length < 2) {
      return NextResponse.json({ ok: true, stores: [] });
    }

    const supabase = getSupabaseAdmin();
    const upperQ = sanitized.toUpperCase();

    // Ambil hanya kolom aman untuk identifikasi toko (tanpa no_toko/no_ac/no_am)
    let query = supabase
      .from("master_toko")
      .select("kode_toko, nama_toko, cabang, tipe_toko, nama_ac, nama_am")
      .or(`kode_toko.ilike.%${sanitized}%,nama_toko.ilike.%${sanitized}%`);

    if (cabang) {
      query = query.eq("cabang", cabang);
    }

    const { data, error } = await query
      .order("kode_toko", { ascending: true })
      .limit(30);

    if (error) throw new Error(error.message);

    const rows = (data ?? []) as StoreLookupItem[];

    // Prioritaskan kecocokan persis kode toko, lalu awalan kode toko, lalu nama toko
    const ranked = rows
      .sort((a, b) => {
        const aCode = (a.kode_toko ?? "").toUpperCase();
        const bCode = (b.kode_toko ?? "").toUpperCase();
        const aExact = aCode === upperQ ? 0 : aCode.startsWith(upperQ) ? 1 : 2;
        const bExact = bCode === upperQ ? 0 : bCode.startsWith(upperQ) ? 1 : 2;
        if (aExact !== bExact) return aExact - bExact;
        return aCode.localeCompare(bCode);
      })
      .slice(0, 12);

    return NextResponse.json({
      ok: true,
      stores: ranked,
    });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Gagal mencari daftar toko.",
      },
      { status: 500 }
    );
  }
}
