"use client";

import { Suspense } from "react";
import { CorpHierarchyWorkspace } from "@/components/CorpHierarchyWorkspace";

export default function NasionalPage() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-dvh items-center justify-center bg-slate-50 text-sm font-bold text-slate-500">
          Menyiapkan pantauan nasional...
        </div>
      }
    >
      <CorpHierarchyWorkspace level="nasional" />
    </Suspense>
  );
}
