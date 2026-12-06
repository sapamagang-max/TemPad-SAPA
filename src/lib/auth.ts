import { cookies } from "next/headers";
import { SignJWT, jwtVerify } from "jose";
import type { TempadSession, TicketTipe } from "@/types/database";

export const SESSION_COOKIE_NAME = "tempad_sapa_session";
// Durasi 7 hari agar petugas toko / orang tua tidak perlu bolak-balik login di perangkat toko
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

export function getAuthSecretKey(): Uint8Array {
  const secret = process.env.AUTH_SECRET?.trim();
  if (!secret || secret.length < 16) {
    throw new Error(
      "AUTH_SECRET belum diatur atau terlalu pendek (minimal 16 karakter) di .env.local."
    );
  }
  return new TextEncoder().encode(secret);
}

export async function createSessionToken(session: TempadSession): Promise<string> {
  const secretKey = getAuthSecretKey();

  return new SignJWT({ ...session })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(`${SESSION_MAX_AGE_SECONDS}s`)
    .sign(secretKey);
}

export async function verifySessionToken(
  token: string
): Promise<TempadSession | null> {
  if (!token) return null;

  try {
    const secretKey = getAuthSecretKey();
    const { payload } = await jwtVerify(token, secretKey);

    if (payload.role === "TOKO") {
      if (
        typeof payload.kode_toko !== "string" ||
        typeof payload.nama_toko !== "string" ||
        typeof payload.cabang !== "string"
      ) {
        return null;
      }

      const tipeToko: TicketTipe | null =
        payload.tipe_toko === "DS" || payload.tipe_toko === "REG"
          ? payload.tipe_toko
          : null;

      return {
        role: "TOKO",
        kode_toko: payload.kode_toko,
        nama_toko: payload.nama_toko,
        cabang: payload.cabang,
        tipe_toko: tipeToko,
        nama_ac: typeof payload.nama_ac === "string" ? payload.nama_ac : null,
        nama_am: typeof payload.nama_am === "string" ? payload.nama_am : null,
        actor_name:
          typeof payload.actor_name === "string" ? payload.actor_name : "",
        actor_position:
          typeof payload.actor_position === "string"
            ? payload.actor_position
            : "",
      };
    }

    if (payload.role === "AC" || payload.role === "AM") {
      if (
        typeof payload.cabang !== "string" ||
        typeof payload.supervisor_name !== "string"
      ) {
        return null;
      }

      return {
        role: payload.role,
        cabang: payload.cabang,
        supervisor_name: payload.supervisor_name,
      };
    }

    return null;
  } catch {
    return null;
  }
}

export async function getSession(): Promise<TempadSession | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE_NAME)?.value;
  if (!token) return null;
  return verifySessionToken(token);
}

export async function requireSession(): Promise<TempadSession> {
  const session = await getSession();
  if (!session) {
    throw new Error("Sesi login tidak ditemukan atau sudah berakhir.");
  }
  return session;
}

/**
 * Format jejak audit baku untuk kolom `monitoring_tickets.updated_by` di SistemSAPA.
 */
export function buildUpdatedBy(
  session: TempadSession,
  namaPejabatOverride?: string | null
): string {
  let raw = "";
  if (session.role === "TOKO") {
    const pejabat =
      namaPejabatOverride?.trim() ||
      [session.actor_name, session.actor_position ? `(${session.actor_position})` : ""]
        .filter(Boolean)
        .join(" ")
        .trim() ||
      "Tim Toko";
    raw = `TOKO: ${session.kode_toko} - ${pejabat}`;
  } else {
    raw = `${session.role}: ${session.supervisor_name}`;
  }

  return raw.slice(0, 80);
}
