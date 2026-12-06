import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";

export interface SupervisorSuggestion {
  role: "AC" | "AM";
  nama: string;
  cabang: string;
  store_count: number;
}

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const rawQ = searchParams.get("q")?.trim() ?? "";
    const cabang = searchParams.get("cabang")?.trim() ?? "";
    const roleFilter = (searchParams.get("role")?.trim().toUpperCase() ?? "ALL") as
      | "ALL"
      | "AC"
      | "AM";

    const sanitized = rawQ.replace(/[,%()*]/g, " ").trim();
    if (!cabang && sanitized.length < 2) {
      return NextResponse.json({ ok: true, supervisors: [] });
    }

    const supabase = getSupabaseAdmin();

    let query = supabase
      .from("master_toko")
      .select("cabang, nama_ac, nama_am");

    if (cabang) {
      query = query.eq("cabang", cabang);
    }

    if (sanitized) {
      if (roleFilter === "AC") {
        query = query.ilike("nama_ac", `%${sanitized}%`);
      } else if (roleFilter === "AM") {
        query = query.ilike("nama_am", `%${sanitized}%`);
      } else {
        query = query.or(
          `nama_ac.ilike.%${sanitized}%,nama_am.ilike.%${sanitized}%`
        );
      }
    }

    const { data, error } = await query.limit(1500);
    if (error) throw new Error(error.message);

    const needle = sanitized.toLowerCase();
    const map = new Map<string, SupervisorSuggestion>();

    for (const row of data ?? []) {
      const rowCabang = row.cabang?.trim() || "-";

      if (roleFilter === "ALL" || roleFilter === "AC") {
        const namaAc = row.nama_ac?.trim();
        if (
          namaAc &&
          (!needle || namaAc.toLowerCase().includes(needle))
        ) {
          const key = `AC::${rowCabang}::${namaAc.toUpperCase()}`;
          const existing = map.get(key);
          if (existing) {
            existing.store_count += 1;
          } else {
            map.set(key, {
              role: "AC",
              nama: namaAc,
              cabang: rowCabang,
              store_count: 1,
            });
          }
        }
      }

      if (roleFilter === "ALL" || roleFilter === "AM") {
        const namaAm = row.nama_am?.trim();
        if (
          namaAm &&
          (!needle || namaAm.toLowerCase().includes(needle))
        ) {
          const key = `AM::${rowCabang}::${namaAm.toUpperCase()}`;
          const existing = map.get(key);
          if (existing) {
            existing.store_count += 1;
          } else {
            map.set(key, {
              role: "AM",
              nama: namaAm,
              cabang: rowCabang,
              store_count: 1,
            });
          }
        }
      }
    }

    const supervisors = Array.from(map.values())
      .sort((a, b) => {
        if (needle) {
          const aStarts = a.nama.toLowerCase().startsWith(needle) ? 0 : 1;
          const bStarts = b.nama.toLowerCase().startsWith(needle) ? 0 : 1;
          if (aStarts !== bStarts) return aStarts - bStarts;
        }
        if (a.role !== b.role) return a.role === "AC" ? -1 : 1;
        return a.nama.localeCompare(b.nama);
      })
      .slice(0, 20);

    return NextResponse.json({
      ok: true,
      supervisors,
    });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Gagal mencari daftar AC / AM.",
      },
      { status: 500 }
    );
  }
}
