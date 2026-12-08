import { Suspense } from "react";
import { ClipboardCheck } from "lucide-react";
import { RoleEntrySelector } from "@/components/RoleEntrySelector";

export default function LoginPage() {
  return (
    <div className="flex min-h-screen flex-col bg-[#F1F5F9] text-slate-900">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex w-full max-w-2xl items-center gap-3 px-4 py-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[#00529B] text-white shadow-xs">
            <ClipboardCheck className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <h1 className="text-base font-extrabold tracking-tight text-slate-900 sm:text-lg">
              TemPad-SAPA
            </h1>
            <p className="truncate text-xs text-slate-500">
              Pilih Toko atau Nama AC/AM untuk Mulai Melapor
            </p>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-2xl flex-1 px-3.5 py-4 sm:px-4 sm:py-6">
        <Suspense
          fallback={
            <div className="rounded-2xl border border-slate-200 bg-white p-6 text-center text-sm font-semibold text-slate-600">
              Menyiapkan halaman...
            </div>
          }
        >
          <RoleEntrySelector />
        </Suspense>
      </main>
    </div>
  );
}
