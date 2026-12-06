import { NextResponse } from "next/server";
import {
  createSessionToken,
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_SECONDS,
} from "@/lib/auth";
import { selectSessionSchema } from "@/lib/schemas";
import { getSupabaseAdmin } from "@/lib/supabase";
import type { TempadSession, TicketTipe } from "@/types/database";

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const parsed = selectSessionSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        {
          ok: false,
          error:
            parsed.error.issues[0]?.message ??
            "Pilihan toko atau AC/AM belum lengkap.",
        },
        { status: 400 }
      );
    }

    const supabase = getSupabaseAdmin();
    let session: TempadSession;
    let redirectTo: string;

    if (parsed.data.role === "TOKO") {
      const { data: store, error } = await supabase
        .from("master_toko")
        .select("kode_toko, nama_toko, cabang, tipe_toko, nama_ac, nama_am")
        .eq("kode_toko", parsed.data.kode_toko)
        .maybeSingle();

      if (error) throw new Error(error.message);
      if (!store) {
        return NextResponse.json(
          {
            ok: false,
            error: `Kode toko "${parsed.data.kode_toko}" tidak ditemukan di master toko.`,
          },
          { status: 404 }
        );
      }

      const tipeToko: TicketTipe | null =
        store.tipe_toko === "DS" || store.tipe_toko === "REG"
          ? store.tipe_toko
          : null;

      session = {
        role: "TOKO",
        kode_toko: store.kode_toko,
        nama_toko: store.nama_toko,
        cabang: store.cabang ?? "-",
        tipe_toko: tipeToko,
        nama_ac: store.nama_ac ?? null,
        nama_am: store.nama_am ?? null,
        actor_name: parsed.data.actor_name,
        actor_position: parsed.data.actor_position,
      };
      redirectTo = "/toko";
    } else {
      const column = parsed.data.role === "AC" ? "nama_ac" : "nama_am";
      let supQuery = supabase
        .from("master_toko")
        .select("kode_toko, cabang, nama_ac, nama_am")
        .ilike(column, parsed.data.supervisor_name);

      if (parsed.data.cabang === "-") {
        supQuery = supQuery.or("cabang.is.null,cabang.eq.-");
      } else {
        supQuery = supQuery.eq("cabang", parsed.data.cabang);
      }

      const { data: matchedRows, error } = await supQuery.limit(1);

      if (error) throw new Error(error.message);
      if (!matchedRows || matchedRows.length === 0) {
        return NextResponse.json(
          {
            ok: false,
            error: `Nama ${parsed.data.role} "${parsed.data.supervisor_name}" tidak ditemukan di cabang ${parsed.data.cabang}.`,
          },
          { status: 404 }
        );
      }

      const canonicalName =
        (parsed.data.role === "AC"
          ? matchedRows[0].nama_ac
          : matchedRows[0].nama_am
        )?.trim() || parsed.data.supervisor_name;

      session = {
        role: parsed.data.role,
        cabang: matchedRows[0].cabang ?? parsed.data.cabang,
        supervisor_name: canonicalName,
      };
      redirectTo = "/ac-am";
    }

    const token = await createSessionToken(session);
    const response = NextResponse.json({
      ok: true,
      redirectTo,
      session,
    });

    const isHttps =
      request.headers.get("x-forwarded-proto") === "https" ||
      new URL(request.url).protocol === "https:";

    response.cookies.set({
      name: SESSION_COOKIE_NAME,
      value: token,
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: isHttps,
      maxAge: SESSION_MAX_AGE_SECONDS,
    });

    return response;
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Gagal membuka ruang kerja.",
      },
      { status: 500 }
    );
  }
}
