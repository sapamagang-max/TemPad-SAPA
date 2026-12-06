"use client";

interface SlaBadgeProps {
  sla: string | null | undefined;
}

export function SlaBadge({ sla }: SlaBadgeProps) {
  const label = sla?.trim() || "-";
  let classes = "bg-slate-100 text-slate-700 border-slate-300";

  if (label.startsWith("7.")) {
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

  return (
    <span
      className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-bold whitespace-nowrap ${classes}`}
    >
      {label}
    </span>
  );
}
