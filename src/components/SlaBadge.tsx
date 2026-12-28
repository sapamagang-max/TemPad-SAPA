"use client";

export function parseShipmentOrderDate(
  shipment: string | null | undefined
): string | null {
  const raw = (shipment ?? "").trim();
  const match = raw.match(/^[^-]+-(\d{2})(\d{2})(\d{2})(?:-|$)/);
  if (!match) return null;
  const year = 2000 + Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() + 1 !== month ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function computeTempadDaySla(
  tanggal: string | null | undefined,
  shipment: string | null | undefined,
  shipDate?: string | null,
  orderType?: string | null
): number | null {
  const tMatch = (tanggal ?? "").trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!tMatch) return null;
  const ordStr =
    parseShipmentOrderDate(shipment) ??
    (shipDate ? shipDate.trim().slice(0, 10) : null);
  const oMatch = (ordStr ?? "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!oMatch) return null;
  const refMs = Date.UTC(Number(tMatch[1]), Number(tMatch[2]) - 1, Number(tMatch[3]));
  const ordMs = Date.UTC(Number(oMatch[1]), Number(oMatch[2]) - 1, Number(oMatch[3]));
  const rawDiff = Math.round((refMs - ordMs) / 86_400_000);
  const isTagi = (orderType ?? "")
    .replace(/[\s_-]+/g, "")
    .toUpperCase()
    .includes("TAGI");
  const adjusted = isTagi ? rawDiff - 3 : rawDiff;
  return adjusted >= 1 ? adjusted : null;
}

interface SlaBadgeProps {
  sla: string | null | undefined;
  daySla?: number | null;
  tanggal?: string | null;
  shipment?: string | null;
  shipDate?: string | null;
  orderType?: string | null;
  muted?: boolean;
}

export function SlaBadge({
  sla,
  daySla,
  tanggal,
  shipment,
  shipDate,
  orderType,
  muted = false,
}: SlaBadgeProps) {
  const resolvedDays =
    typeof daySla === "number" && daySla >= 1
      ? daySla
      : computeTempadDaySla(tanggal, shipment, shipDate, orderType);

  const rawLabel = sla?.trim() || "";
  if (muted) {
    const orderDate = parseShipmentOrderDate(shipment);
    const origInfo =
      resolvedDays !== null && resolvedDays >= 1
        ? `SLA awal ${resolvedDays} Hari${orderDate ? ` (Order ${orderDate})` : ""}`
        : rawLabel
          ? `SLA awal: ${rawLabel}`
          : "Sudah dikonfirmasi";
    return (
      <span
        title={`Sudah dikonfirmasi — ${origInfo}`}
        className="inline-flex items-center rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[10.5px] font-bold text-emerald-800 whitespace-nowrap"
      >
        ✓ Terkonfirmasi
      </span>
    );
  }
  const isDaySla =
    (resolvedDays !== null && resolvedDays >= 1) ||
    rawLabel.startsWith("⚠️") ||
    rawLabel.toLowerCase().includes("hari");

  const label =
    resolvedDays !== null && resolvedDays >= 1
      ? `⚠️ ${resolvedDays} Hari`
      : rawLabel || "-";

  let classes = "bg-slate-100 text-slate-700 border-slate-300";

  if (isDaySla) {
    classes = "bg-[#E31E24] text-white border-red-900 font-extrabold";
  } else if (label.startsWith("7.")) {
    classes = "bg-red-100 text-red-800 border-red-300";
  } else if (label.startsWith("6.")) {
    classes = "bg-orange-100 text-orange-800 border-orange-300";
  } else if (label.startsWith("5.")) {
    classes = "bg-amber-100 text-amber-800 border-amber-300";
  } else if (label.startsWith("4.")) {
    classes = "bg-yellow-100 text-yellow-800 border-yellow-300";
  } else if (label.startsWith("3.") || label.startsWith("2.")) {
    classes = "bg-sky-100 text-sky-800 border-sky-300";
  } else if (label.startsWith("1.")) {
    classes = "bg-emerald-100 text-emerald-800 border-emerald-300";
  }

  const orderDate = parseShipmentOrderDate(shipment);
  const title =
    resolvedDays !== null && resolvedDays >= 1
      ? `${orderDate ? `Order tgl ${orderDate} • ` : ""}Mengendap ${resolvedDays} Hari${rawLabel ? ` (SLA Pusat: ${rawLabel})` : ""}`
      : rawLabel || undefined;

  return (
    <span
      title={title}
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-bold whitespace-nowrap ${classes}`}
    >
      {label}
    </span>
  );
}
