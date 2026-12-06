import { NextResponse } from "next/server";
import { getSupabaseAdmin, getSupabaseConfigStatus } from "@/lib/supabase";

export async function GET() {
  const envStatus = getSupabaseConfigStatus();
  if (!envStatus.configured) {
    return NextResponse.json(
      {
        ok: false,
        configured: false,
        missingVars: envStatus.missingVars,
      },
      { status: 500 }
    );
  }

  try {
    const supabase = getSupabaseAdmin();

    const [cabangRes, dropdownRes, logsRes] = await Promise.all([
      supabase
        .from("master_cabang_pic")
        .select("id", { count: "exact", head: true }),
      supabase
        .from("dropdown_options")
        .select("id", { count: "exact", head: true })
        .eq("is_active", true),
      supabase
        .from("tempad_submission_logs")
        .select("id", { count: "exact", head: true }),
    ]);

    if (cabangRes.error) {
      throw new Error(`master_cabang_pic: ${cabangRes.error.message}`);
    }
    if (dropdownRes.error) {
      throw new Error(`dropdown_options: ${dropdownRes.error.message}`);
    }

    return NextResponse.json({
      ok: true,
      configured: true,
      sharedDatabaseConnected: true,
      counts: {
        cabang: cabangRes.count ?? 0,
        activeDropdownOptions: dropdownRes.count ?? 0,
      },
      migration012Ready: !logsRes.error,
      migration012Note: logsRes.error
        ? "Tabel tempad_submission_logs belum dibuat (jalankan supabase/012_tempad_logs.sql di Supabase SQL Editor)."
        : "Tabel tempad_submission_logs siap digunakan.",
    });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        configured: true,
        sharedDatabaseConnected: false,
        error: error instanceof Error ? error.message : "Gagal terhubung ke Supabase.",
      },
      { status: 500 }
    );
  }
}
