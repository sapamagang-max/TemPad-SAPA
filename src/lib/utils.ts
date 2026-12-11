import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Menghapus semua karakter selain angka dari nomor HP / telepon.
 */
export function normalizePhoneDigits(value: string | null | undefined): string {
  if (!value) return "";
  return value.replace(/\D/g, "");
}

/**
 * Mengambil N digit terakhir nomor HP untuk verifikasi ringan.
 */
export function getLastPhoneDigits(
  value: string | null | undefined,
  count = 4
): string {
  const digits = normalizePhoneDigits(value);
  if (!digits) return "";
  return digits.slice(-count);
}

/**
 * Mengecek apakah status tiket tergolong sudah diselesaikan.
 */
export function isTicketDone(status: string | null | undefined): boolean {
  const s = (status ?? "").trim().toLowerCase();
  return (
    s === "selesai" ||
    s === "done" ||
    s === "closed" ||
    s === "sudah batal" ||
    s === "sudah dikirim" ||
    s === "pembatalan selesai" ||
    s === "pembatalan ditolak" ||
    s === "titik sudah disesuaikan" ||
    s === "pod ditolak" ||
    s === "status pesanan sudah selesai"
  );
}
