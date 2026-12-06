"use client";

import { ArrowRight, MessageCircle, Store } from "lucide-react";
import type { AcStoreSummaryItem } from "@/app/api/ac-am/summary/route";
import { SlaBadge } from "@/components/SlaBadge";
import { normalizePhoneDigits } from "@/lib/utils";

interface AcStoreSummaryListProps {
  stores: AcStoreSummaryItem[];
  viewMode: "TABLE" | "CARD";
  onOpenStoreOrders: (kodeToko: string) => void;
}

function buildWaLink(store: AcStoreSummaryItem): string | null {
  let digits = normalizePhoneDigits(store.no_toko);
  if (!digits || digits.length < 8) return null;
  if (digits.startsWith("0")) {
    digits = `62${digits.slice(1)}`;
  } else if (digits.startsWith("8")) {
    digits = `62${digits}`;
  }
  const countText =
    store.belum_diisi > 0
      ? `${store.belum_diisi} order belum diisi`
      : `${store.total_active} order pending`;
  const text = `Halo Tim Toko ${store.kode_toko} ${store.nama_toko}, mohon bantu cek & isi alasan pendingan SAPA (${countText}) di TemPad-SAPA ya. Terima kasih.`;
  return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
}

export function AcStoreSummaryList({
  stores,
  viewMode,
  onOpenStoreOrders,
}: AcStoreSummaryListProps) {
  if (viewMode === "TABLE") {
    return (
      <div className="max-h-[70vh] overflow-auto rounded-xl border-2 border-zinc-900 bg-white nb-shadow">
        <table className="w-full min-w-[860px] border-collapse text-left text-sm">
          <thead className="sticky top-0 z-10">
            <tr className="border-b-2 border-zinc-900 bg-[#00529B] text-white">
              <th className="w-12 border-r border-blue-800 p-3 text-center font-extrabold">
                No
              </th>
              <th className="border-r border-blue-800 p-3 font-extrabold">
                Kode &amp; Nama Toko
              </th>
              <th className="w-28 border-r border-blue-800 p-3 text-center font-extrabold">
                Belum Diisi
              </th>
              <th className="w-28 border-r border-blue-800 p-3 text-center font-extrabold">
                Sudah Diisi
              </th>
              <th className="w-24 border-r border-blue-800 p-3 text-center font-extrabold">
                Total
              </th>
              <th className="w-40 border-r border-blue-800 p-3 font-extrabold">
                Tertunda Terlama
              </th>
              <th className="min-w-[160px] border-r border-blue-800 p-3 font-extrabold">
                Update Terakhir
              </th>
              <th className="w-60 p-3 text-center font-extrabold">Aksi</th>
            </tr>
          </thead>
          <tbody>
            {stores.map((store, idx) => {
              const waUrl = buildWaLink(store);
              return (
                <tr
                  key={store.kode_toko}
                  onClick={() => onOpenStoreOrders(store.kode_toko)}
                  className={`cursor-pointer border-b border-zinc-300 ${
                    store.belum_diisi > 0
                      ? "bg-amber-50/60"
                      : idx % 2 === 0
                        ? "bg-white"
                        : "bg-[#FFFDF5]"
                  } hover:bg-blue-50/70`}
                >
                  <td className="border-r border-zinc-300 p-3 text-center font-bold text-zinc-600">
                    {idx + 1}
                  </td>
                  <td className="border-r border-zinc-300 p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded border-2 border-zinc-900 bg-[#00529B] px-2 py-0.5 text-xs font-extrabold text-white">
                        {store.kode_toko}
                      </span>
                      {store.tipe_toko && (
                        <span className="rounded border border-zinc-900 bg-[#FFD100] px-1.5 py-0.5 text-[11px] font-extrabold text-zinc-900">
                          {store.tipe_toko}
                        </span>
                      )}
                      <span className="font-extrabold text-zinc-900">
                        {store.nama_toko}
                      </span>
                    </div>
                  </td>
                  <td className="border-r border-zinc-300 p-3 text-center">
                    <span
                      className={`inline-flex min-w-[2.2rem] justify-center rounded-lg border-2 border-zinc-900 px-2 py-0.5 text-sm font-black ${
                        store.belum_diisi > 0
                          ? "bg-[#E31E24] text-white"
                          : "bg-zinc-100 text-zinc-700"
                      }`}
                    >
                      {store.belum_diisi}
                    </span>
                  </td>
                  <td className="border-r border-zinc-300 p-3 text-center font-extrabold text-[#10B981]">
                    {store.dalam_proses + store.selesai}
                  </td>
                  <td className="border-r border-zinc-300 p-3 text-center font-extrabold text-zinc-900">
                    {store.total_active}
                  </td>
                  <td className="border-r border-zinc-300 p-3">
                    {store.max_sla ? <SlaBadge sla={store.max_sla} /> : "-"}
                  </td>
                  <td className="border-r border-zinc-300 p-3 text-xs text-zinc-700">
                    {store.last_updated_by ? (
                      <span className="font-bold text-zinc-900">
                        {store.last_updated_by}
                      </span>
                    ) : store.latest_jam ? (
                      <span>Tarikan {store.latest_jam}</span>
                    ) : (
                      "-"
                    )}
                  </td>
                  <td
                    className="p-2.5"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="flex items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={() => onOpenStoreOrders(store.kode_toko)}
                        className="inline-flex items-center gap-1.5 rounded-lg border-2 border-zinc-900 bg-[#00529B] px-3 py-1.5 text-xs font-extrabold text-white hover:bg-blue-800"
                      >
                        <span>Lihat Order ({store.total_active})</span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </button>

                      {waUrl && (
                        <a
                          href={waUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded-lg border-2 border-zinc-900 bg-[#10B981] px-2.5 py-1.5 text-xs font-extrabold text-white hover:bg-emerald-600"
                        >
                          <MessageCircle className="h-3.5 w-3.5" />
                          <span>WA</span>
                        </a>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {stores.map((store) => {
        const waUrl = buildWaLink(store);
        return (
          <article
            key={store.kode_toko}
            className={`rounded-xl border-2 border-zinc-900 p-4 nb-shadow-sm ${
              store.belum_diisi > 0 ? "bg-amber-50/70" : "bg-white"
            }`}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1 rounded-md border-2 border-zinc-900 bg-[#00529B] px-2.5 py-0.5 text-xs font-extrabold text-white">
                    <Store className="h-3.5 w-3.5" />
                    {store.kode_toko}
                  </span>
                  {store.tipe_toko && (
                    <span className="rounded border border-zinc-900 bg-[#FFD100] px-2 py-0.5 text-xs font-extrabold text-zinc-900">
                      {store.tipe_toko}
                    </span>
                  )}
                </div>
                <h3 className="mt-1.5 text-base font-black text-zinc-900">
                  {store.nama_toko}
                </h3>
              </div>

              {store.max_sla && <SlaBadge sla={store.max_sla} />}
            </div>

            <div className="mt-3 grid grid-cols-3 gap-2 text-center">
              <div className="rounded-lg border border-zinc-900 bg-white p-2">
                <p className="text-[11px] font-bold uppercase text-zinc-500">
                  Belum Diisi
                </p>
                <p
                  className={`text-xl font-black ${
                    store.belum_diisi > 0 ? "text-[#E31E24]" : "text-zinc-900"
                  }`}
                >
                  {store.belum_diisi}
                </p>
              </div>
              <div className="rounded-lg border border-zinc-900 bg-white p-2">
                <p className="text-[11px] font-bold uppercase text-zinc-500">
                  Sudah Diisi
                </p>
                <p className="text-xl font-black text-[#10B981]">
                  {store.dalam_proses + store.selesai}
                </p>
              </div>
              <div className="rounded-lg border border-zinc-900 bg-white p-2">
                <p className="text-[11px] font-bold uppercase text-zinc-500">
                  Total Order
                </p>
                <p className="text-xl font-black text-[#00529B]">
                  {store.total_active}
                </p>
              </div>
            </div>

            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => onOpenStoreOrders(store.kode_toko)}
                className="flex flex-1 items-center justify-center gap-2 rounded-xl border-2 border-zinc-900 bg-[#00529B] px-4 py-2.5 text-sm font-extrabold text-white hover:bg-blue-800"
              >
                <span>Lihat &amp; Isi Order ({store.total_active})</span>
                <ArrowRight className="h-4 w-4" />
              </button>

              {waUrl && (
                <a
                  href={waUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl border-2 border-zinc-900 bg-[#10B981] px-4 py-2.5 text-sm font-extrabold text-white hover:bg-emerald-600"
                >
                  <MessageCircle className="h-4 w-4" />
                  <span>WA Toko</span>
                </a>
              )}
            </div>
          </article>
        );
      })}
    </div>
  );
}
