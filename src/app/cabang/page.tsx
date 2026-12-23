"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { CorpHierarchyWorkspace } from "@/components/CorpHierarchyWorkspace";

function CabangContent() {
  const searchParams = useSearchParams();
  const cabang = searchParams.get("c") || searchParams.get("cabang") || null;
  const region = searchParams.get("r") || searchParams.get("region") || null;
  const ac = searchParams.get("ac") || null;

  return (
    <CorpHierarchyWorkspace
      level="cabang"
      region={region}
      cabang={cabang}
      ac={ac}
    />
  );
}

export default function CabangPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-dvh items-center justify-center bg-slate-50 text-sm font-bold text-slate-500">
          Menyiapkan pantauan cabang...
        </div>
      }
    >
      <CabangContent />
    </Suspense>
  );
}
