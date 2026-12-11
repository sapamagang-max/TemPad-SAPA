export interface RecentSelection {
  type: "TOKO" | "AC" | "AM";
  label: string;
  sublabel: string;
  kode_toko?: string;
  cabang?: string;
  supervisor_name?: string;
  directPath: string;
}

export const RECENT_STORAGE_KEY = "tempad_sapa_recent_entries";

export function normalizeAlnumUpper(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
}

export function buildTokoDirectPath(kodeToko: string): string {
  const code = normalizeAlnumUpper(kodeToko);
  return code ? `/toko/${code}` : "/toko/";
}

export function buildSupervisorDirectPath(
  role: "AC" | "AM",
  supervisorName: string
): string {
  const cleanName = normalizeAlnumUpper(supervisorName);
  if (!cleanName) return "/ac-am/";
  const prefix = role === "AM" ? "am" : "ac";
  return `/ac-am/${prefix}${cleanName}`;
}

export function buildFullDirectUrl(path: string): string {
  if (typeof window === "undefined") return path;
  return `${window.location.origin}${path}`;
}

function normalizeLegacyRecentItem(raw: unknown): RecentSelection | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const rawType = String(obj.type ?? obj.role ?? "").toUpperCase();

  if (rawType === "TOKO") {
    const kode = String(obj.kode_toko ?? obj.kodeToko ?? "")
      .trim()
      .toUpperCase();
    if (kode.length < 2) return null;
    const label = String(obj.label ?? `[${kode}]`).trim() || `[${kode}]`;
    const sublabel = String(obj.sublabel ?? "Anak Toko").trim() || "Anak Toko";
    return {
      type: "TOKO",
      label,
      sublabel,
      kode_toko: kode,
      directPath: buildTokoDirectPath(kode),
    };
  }

  if (rawType === "AC" || rawType === "AM") {
    const supName = String(
      obj.supervisor_name ?? obj.supervisorName ?? obj.nama ?? ""
    ).trim();
    if (supName.length < 2) return null;
    const cabang = String(obj.cabang ?? "-").trim() || "-";
    const label =
      String(obj.label ?? `${rawType} • ${supName}`).trim() ||
      `${rawType} • ${supName}`;
    const sublabel =
      String(obj.sublabel ?? `Cabang ${cabang}`).trim() || `Cabang ${cabang}`;
    return {
      type: rawType,
      label,
      sublabel,
      cabang,
      supervisor_name: supName,
      directPath: buildSupervisorDirectPath(rawType, supName),
    };
  }

  return null;
}

export function readRecentSelections(): RecentSelection[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const cleaned: RecentSelection[] = [];
    for (const entry of parsed) {
      const norm = normalizeLegacyRecentItem(entry);
      if (!norm) continue;
      const dup = cleaned.some(
        (x) =>
          x.type === norm.type &&
          x.kode_toko === norm.kode_toko &&
          x.supervisor_name === norm.supervisor_name
      );
      if (!dup) cleaned.push(norm);
    }
    return cleaned.slice(0, 6);
  } catch {
    return [];
  }
}

export function saveRecentSelection(
  item: Omit<RecentSelection, "directPath"> & { directPath?: string }
): RecentSelection[] {
  if (typeof window === "undefined") return [];
  const normalized = normalizeLegacyRecentItem(item);
  if (!normalized) return readRecentSelections();
  try {
    const existing = readRecentSelections().filter(
      (x) =>
        !(
          x.type === normalized.type &&
          x.kode_toko === normalized.kode_toko &&
          x.supervisor_name === normalized.supervisor_name
        )
    );
    const next = [normalized, ...existing].slice(0, 6);
    window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
    return next;
  } catch {
    return readRecentSelections();
  }
}

export function removeRecentSelection(target: RecentSelection): RecentSelection[] {
  if (typeof window === "undefined") return [];
  try {
    const next = readRecentSelections().filter(
      (x) =>
        !(
          x.type === target.type &&
          x.kode_toko === target.kode_toko &&
          x.supervisor_name === target.supervisor_name
        )
    );
    window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
    return next;
  } catch {
    return [];
  }
}

export function clearRecentSelections(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(RECENT_STORAGE_KEY);
  } catch {
    // Abaikan
  }
}
