const WIB_TIMEZONE = "Asia/Jakarta";

/**
 * Mengembalikan tanggal hari ini dalam format YYYY-MM-DD zona waktu WIB (Asia/Jakarta).
 */
export function getWibTodayDate(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: WIB_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);

  const year = parts.find((p) => p.type === "year")?.value ?? "2026";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

/**
 * Mengembalikan jam saat ini dalam format "HH:mm WIB".
 */
export function getWibTimeTag(now: Date = new Date()): string {
  const formatted = new Intl.DateTimeFormat("id-ID", {
    timeZone: WIB_TIMEZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(now);
  return `${formatted.replace(".", ":")} WIB`;
}

/**
 * Mengubah string timestamp ISO menjadi tampilan ringkas "HH:mm WIB" atau "dd/MM HH:mm".
 */
export function formatWibDateTime(isoString: string | null | undefined): string {
  if (!isoString) return "-";
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return "-";

  return (
    new Intl.DateTimeFormat("id-ID", {
      timeZone: WIB_TIMEZONE,
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
      .format(date)
      .replace(".", ":") + " WIB"
  );
}

/**
 * Mengubah tanggal YYYY-MM-DD menjadi format panjang Indonesia (contoh "Selasa, 08 Desember 2026").
 */
export function formatWibLongDate(dateStr: string): string {
  const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return dateStr;
  const noonUtc = new Date(`${match[1]}-${match[2]}-${match[3]}T12:00:00Z`);
  if (Number.isNaN(noonUtc.getTime())) return dateStr;

  return new Intl.DateTimeFormat("id-ID", {
    timeZone: WIB_TIMEZONE,
    weekday: "long",
    day: "2-digit",
    month: "long",
    year: "numeric",
  }).format(noonUtc);
}

/**
 * Menggeser tanggal YYYY-MM-DD sebanyak deltaDays hari (misal -1 untuk kemarin).
 */
export function shiftWibDate(dateStr: string, deltaDays: number): string {
  const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return dateStr;
  const utcMs = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]) + deltaDays,
    12,
    0,
    0
  );
  const d = new Date(utcMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Mengubah string jam tarikan (contoh "08.00", "12:00") menjadi angka menit untuk pengurutan akurat.
 */
export function parseJamToMinutes(jam: string | null | undefined): number {
  if (!jam) return -1;
  const match = jam.trim().match(/^(\d{1,2})[.:](\d{2})/);
  if (!match) return -1;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (Number.isNaN(hours) || Number.isNaN(minutes)) return -1;
  return hours * 60 + minutes;
}
