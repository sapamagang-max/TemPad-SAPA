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
      <div className="max-h-[70vh] overflow-auto border-b border-slate-300 bg-white">
        <table className="w-full min-w-[860px] border-collapse text-left text-[13px]">
          <thead className="sticky top-0 z-10">
            <tr className="border-b border-slate-300 bg-[#F1F5F9] text-center text-[11px] font-semibold text-slate-500 select-none">
              <th className="w-10 border-r border-slate-300 py-1" />
              <th className="border-r border-slate-300 py-1">A</th>
              <th className="border-r border-slate-300 py-1">B</th>
              <th className="border-r border-slate-300 py-1">C</th>
              <th className="border-r border-slate-300 py-1">D</th>
              <th className="border-r border-slate-300 py-1">E</th>
              <th className="border-r border-slate-300 py-1">F</th>
              <th className="py-1">G</th>
            </tr>
            <tr className="border-b border-slate-400 bg-slate-900 text-xs font-bold uppercase text-white">
              <th className="w-10 border-r border-slate-300 bg-[#F1F5F9] p-2 text-center text-slate-500">
                1
              </th>
              <th className="border-r border-slate-700 px-3 py-2">
                Kode &amp; Nama Toko
              </th>
              <th className="w-28 border-r border-slate-700 px-3 py-2 text-center">
                Belum Diisi
              </th>
              <th className="w-28 border-r border-slate-700 px-3 py-2 text-center">
                Sudah Diisi
              </th>
              <th className="w-24 border-r border-slate-700 px-3 py-2 text-center">
                Total
              </th>
              <th className="w-40 border-r border-slate-700 px-3 py-2">
                Tertunda Terlama
              </th>
              <th className="min-w-[160px] border-r border-slate-700 px-3 py-2">
                Update Terakhir
              </th>
              <th className="w-56 px-3 py-2 text-center">Aksi</th>
            </tr>
          </thead>
          <tbody>
            {stores.map((store, idx) => {
              const waUrl = buildWaLink(store);
              return (
                <tr
                  key={store.kode_toko}
                  onClick={() => onOpenStoreOrders(store.kode_toko)}
                  className="cursor-pointer border-b border-slate-200 bg-white hover:bg-emerald-50/50"
                >
                  <td className="border-r border-slate-300 bg-[#F8FAFC] p-2 text-center text-xs font-semibold text-slate-500 select-none">
                    {idx + 2}
                  </td>
                  <td className="border-r border-slate-200 px-3 py-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono font-bold text-[#107C41]">
                        {store.kode_toko}
                      </span>
                      {store.tipe_toko && (
                        <span className="rounded border border-slate-300 bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold text-slate-700">
                          {store.tipe_toko}
                        </span>
                      )}
                      <span className="font-semibold text-slate-900">
                        {store.nama_toko}
                      </span>
                    </div>
                  </td>
                  <td className="border-r border-slate-200 px-3 py-2 text-center">
                    <span
                      className={`inline-flex min-w-[2rem] justify-center rounded-full px-2 py-0.5 text-xs font-bold ${
                        store.belum_diisi > 0
                          ? "bg-red-100 text-red-800"
                          : "bg-slate-100 text-slate-600"
                      }`}
                    >
                      {store.belum_diisi}
                    </span>
                  </td>
                  <td className="border-r border-slate-200 px-3 py-2 text-center font-bold text-[#107C41]">
                    {store.dalam_proses + store.selesai}
                  </td>
                  <td className="border-r border-slate-200 px-3 py-2 text-center font-bold text-slate-900">
                    {store.total_active}
                  </td>
                  <td className="border-r border-slate-200 px-3 py-2">
                    {store.max_sla ? <SlaBadge sla={store.max_sla} /> : "-"}
                  </td>
                  <td className="border-r border-slate-200 px-3 py-2 text-xs text-slate-600">
                    {store.last_updated_by ? (
                      <span className="font-semibold text-slate-800">
                        {store.last_updated_by}
                      </span>
                    ) : store.latest_jam ? (
                      <span>Tarikan {store.latest_jam}</span>
                    ) : (
                      "-"
                    )}
                  </td>
                  <td
                    className="p-2"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="flex items-center justify-center gap-2">
                      <button
                        type="button"
                        onClick={() => onOpenStoreOrders(store.kode_toko)}
                        className="inline-flex items-center gap-1 rounded bg-[#107C41] px-2.5 py-1 text-xs font-bold text-white hover:bg-[#0B5A30]"
                      >
                        <span>Lihat ({store.total_active})</span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </button>

                      {waUrl && (
                        <a
                          href={waUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded border border-emerald-600 bg-emerald-50 px-2.5 py-1 text-xs font-bold text-[#107C41] hover:bg-emerald-100"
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
    <div className="space-y-2.5">
      {stores.map((store) => {
        const waUrl = buildWaLink(store);
        return (
          <article
            key={store.kode_toko}
            className="rounded-lg border border-slate-300 bg-white p-4 shadow-xs"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1 rounded bg-[#107C41] px-2 py-0.5 font-mono text-xs font-bold text-white">
                    <Store className="h-3 w-3" />
                    {store.kode_toko}
                  </span>
                  {store.tipe_toko && (
                    <span className="rounded border border-slate-300 bg-slate-100 px-2 py-0.5 text-xs font-bold text-slate-700">
                      {store.tipe_toko}
                    </span>
                  )}
                </div>
                <h3 className="mt-1.5 text-base font-bold text-slate-900">
                  {store.nama_toko}
                </h3>
              </div>

              {store.max_sla && <SlaBadge sla={store.max_sla} />}
            </div>

            <div className="mt-3 grid grid-cols-3 gap-2 text-center">
              <div className="rounded border border-slate-200 bg-slate-50 p-2">
                <p className="text-[11px] font-semibold uppercase text-slate-500">
                  Belum Diisi
                </p>
                <p
                  className={`text-lg font-bold ${
                    store.belum_diisi > 0 ? "text-red-600" : "text-slate-900"
                  }`}
                >
                  {store.belum_diisi}
                </p>
              </div>
              <div className="rounded border border-slate-200 bg-slate-50 p-2">
                <p className="text-[11px] font-semibold uppercase text-slate-500">
                  Sudah Diisi
                </p>
                <p className="text-lg font-bold text-[#107C41]">
                  {store.dalam_proses + store.selesai}
                </p>
              </div>
              <div className="rounded border border-slate-200 bg-slate-50 p-2">
                <p className="text-[11px] font-semibold uppercase text-slate-500">
                  Total Order
                </p>
                <p className="text-lg font-bold text-[#1A73E8]">
                  {store.total_active}
                </p>
              </div>
            </div>

            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => onOpenStoreOrders(store.kode_toko)}
                className="flex flex-1 items-center justify-center gap-2 rounded-lg bg-[#107C41] px-4 py-2 text-sm font-bold text-white hover:bg-[#0B5A30]"
              >
                <span>Lihat &amp; Isi Order ({store.total_active})</span>
                <ArrowRight className="h-4 w-4" />
              </button>

              {waUrl && (
                <a
                  href={waUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-emerald-600 bg-emerald-50 px-4 py-2 text-sm font-bold text-[#107C41] hover:bg-emerald-100"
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
