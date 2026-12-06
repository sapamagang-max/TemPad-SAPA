"use client";

interface SlaBadgeProps {
  sla: string | null | undefined;
}

export function SlaBadge({ sla }: SlaBadgeProps) {
  const label = sla?.trim() || "-";
  let classes = "bg-zinc-100 text-zinc-800 border-zinc-900";

  if (label.startsWith("7.")) {
    classes = "bg-[#E31E24] text-white border-zinc-900";
  } else if (label.startsWith("6.")) {
    classes = "bg-orange-500 text-white border-zinc-900";
  } else if (label.startsWith("5.")) {
    classes = "bg-amber-400 text-zinc-900 border-zinc-900";
  } else if (label.startsWith("4.")) {
    classes = "bg-[#FFD100] text-zinc-900 border-zinc-900";
  } else if (label.startsWith("3.") || label.startsWith("2.")) {
    classes = "bg-sky-100 text-sky-900 border-zinc-900";
  } else if (label.startsWith("1.")) {
    classes = "bg-emerald-100 text-emerald-900 border-zinc-900";
  }

  return (
    <span
      className={`inline-flex items-center rounded-md border-2 px-2.5 py-0.5 text-xs font-extrabold whitespace-nowrap ${classes}`}
    >
      {label}
    </span>
  );
}
