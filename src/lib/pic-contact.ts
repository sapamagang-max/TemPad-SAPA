import { getSupabaseAdmin } from "@/lib/supabase";
import type { PublicPicContact } from "@/types/database";

export interface BranchPicInfo {
  cabang: string;
  region: string | null;
  koordinator: string | null;
  pic_name: string | null;
  pic_contact: PublicPicContact | null;
}

/**
 * Mengambil info Koordinator & kontak PIC HO publik untuk cabang terkait.
 * STRICT: Hanya membaca kolom publik (nama, nama_panggilan, no_kantor, jam_shift).
 */
export async function getBranchPicInfo(
  cabang: string | null | undefined
): Promise<BranchPicInfo | null> {
  const cleanCabang = cabang?.trim();
  if (!cleanCabang || cleanCabang === "-") return null;

  const supabase = getSupabaseAdmin();
  const { data: branchRow } = await supabase
    .from("master_cabang_pic")
    .select("cabang, region, koordinator, pic_utama, pic_default")
    .eq("cabang", cleanCabang)
    .maybeSingle();

  if (!branchRow) return null;

  const picName =
    branchRow.pic_utama?.trim() || branchRow.pic_default?.trim() || null;

  let picContact: PublicPicContact | null = null;
  if (picName) {
    const { data: userRow } = await supabase
      .from("users_pic")
      .select("nama, nama_panggilan, no_kantor, jam_shift")
      .eq("nama", picName)
      .eq("is_active", true)
      .maybeSingle();

    if (userRow) {
      picContact = {
        nama: userRow.nama,
        nama_panggilan: userRow.nama_panggilan ?? null,
        no_kantor: userRow.no_kantor ?? null,
        jam_shift: userRow.jam_shift ?? null,
      };
    }
  }

  return {
    cabang: branchRow.cabang,
    region: branchRow.region ?? null,
    koordinator: branchRow.koordinator ?? null,
    pic_name: picName,
    pic_contact: picContact,
  };
}
