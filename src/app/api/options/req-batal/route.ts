import { NextResponse } from "next/server";
import { z } from "zod";
import { DEFAULT_REQ_BATAL_CATEGORIES } from "@/lib/ac-am-status";
import { getSession } from "@/lib/auth";
import { getSupabaseAdmin } from "@/lib/supabase";

const createReqBatalOptionSchema = z.object({
  label: z
    .string()
    .trim()
    .min(2, "Nama kategori alasan minimal 2 karakter.")
    .max(80, "Nama kategori alasan maksimal 80 karakter."),
});

export async function POST(request: Request) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json(
        { ok: false, error: "Silakan pilih peran terlebih dahulu." },
        { status: 401 }
      );
    }

    const body = await request.json();
    const parsed = createReqBatalOptionSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          ok: false,
          error:
            parsed.error.issues[0]?.message ??
            "Nama kategori alasan belum valid.",
        },
        { status: 400 }
      );
    }

    const supabase = getSupabaseAdmin();
    const newLabel = parsed.data.label;

    // Pastikan opsi default juga sudah tersimpan bila belum ada
    const { data: existingList, error: listErr } = await supabase
      .from("dropdown_options")
      .select("id, label, urutan, is_active")
      .eq("kategori", "alasan_req_batal")
      .order("urutan", { ascending: true });

    if (listErr) throw new Error(listErr.message);

    if (!existingList || existingList.length === 0) {
      await supabase.from("dropdown_options").upsert(
        DEFAULT_REQ_BATAL_CATEGORIES.map((label, idx) => ({
          kategori: "alasan_req_batal",
          label,
          urutan: idx + 1,
          is_active: true,
        })),
        { onConflict: "kategori,label" }
      );
    }

    const duplicate = (existingList ?? []).find(
      (o) => o.label.trim().toLowerCase() === newLabel.toLowerCase()
    );
    if (duplicate) {
      if (!duplicate.is_active) {
        await supabase
          .from("dropdown_options")
          .update({ is_active: true })
          .eq("id", duplicate.id);
      }
      return NextResponse.json({
        ok: true,
        option: {
          id: duplicate.id,
          label: duplicate.label,
          urutan: duplicate.urutan,
        },
      });
    }

    const maxUrutan = Math.max(
      DEFAULT_REQ_BATAL_CATEGORIES.length,
      ...(existingList ?? []).map((o) => o.urutan)
    );

    const { data: created, error: insertErr } = await supabase
      .from("dropdown_options")
      .insert({
        kategori: "alasan_req_batal",
        label: newLabel,
        urutan: maxUrutan + 1,
        is_active: true,
      })
      .select("id, label, urutan")
      .single();

    if (insertErr) throw new Error(insertErr.message);

    return NextResponse.json({
      ok: true,
      option: created,
    });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Gagal menambahkan kategori alasan baru.",
      },
      { status: 500 }
    );
  }
}
