"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { CorpHierarchyWorkspace } from "@/components/CorpHierarchyWorkspace";

function RegionContent() {
  const searchParams = useSearchParams();
  const region = searchParams.get("r") || searchParams.get("region") || null;

  return <CorpHierarchyWorkspace level="region" region={region} />;
}

export default function RegionPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-dvh items-center justify-center bg-slate-50 text-sm font-bold text-slate-500">
          Menyiapkan pantauan region...
        </div>
      }
    >
      <RegionContent />
    </Suspense>
  );
}
