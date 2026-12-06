import { Suspense } from "react";
import { ClipboardList } from "lucide-react";
import { RoleEntrySelector } from "@/components/RoleEntrySelector";

export default function HomePage() {
  return (
    <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-6 px-4 py-8 sm:py-12">
      <header className="rounded-xl border-2 border-zinc-900 bg-[#00529B] p-6 text-white nb-shadow-lg">
        <div className="flex items-center gap-4">
          <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-xl border-2 border-zinc-900 bg-[#FFD100] text-zinc-900">
            <ClipboardList className="h-8 w-8" />
          </div>
          <div>
            <h1 className="text-2xl font-extrabold tracking-tight sm:text-3xl">
              TemPad-SAPA
            </h1>
            <p className="mt-0.5 text-sm text-blue-100 sm:text-base">
              Portal Cepat Laporan Pendingan SAPA • Terhubung Langsung ke
              SistemSAPA HO
            </p>
          </div>
        </div>
      </header>

      <Suspense
        fallback={
          <div className="rounded-xl border-2 border-zinc-900 bg-white p-6 text-base font-bold text-zinc-700 nb-shadow">
            Menyiapkan pilihan peran...
          </div>
        }
      >
        <RoleEntrySelector />
      </Suspense>

      <footer className="rounded-xl border-2 border-zinc-900 bg-white px-5 py-4 text-sm text-zinc-600 nb-shadow-sm">
        Data toko, AC/AM, dan pilihan alasan kendala diambil otomatis dari{" "}
        <strong className="text-zinc-900">SistemSAPA Pusat</strong>. Jika nama
        toko atau AC/AM belum muncul, hubungi PIC SAPA HO cabang Anda.
      </footer>
    </main>
  );
}
