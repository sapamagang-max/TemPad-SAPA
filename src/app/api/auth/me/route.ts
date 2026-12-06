import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getBranchPicInfo } from "@/lib/pic-contact";

export async function GET() {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json(
        { ok: false, error: "Belum ada toko atau AC/AM yang dipilih." },
        { status: 401 }
      );
    }

    const branchInfo = await getBranchPicInfo(session.cabang);

    return NextResponse.json({
      ok: true,
      session,
      branchInfo,
    });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Gagal mengambil profil aktif.",
      },
      { status: 500 }
    );
  }
}
