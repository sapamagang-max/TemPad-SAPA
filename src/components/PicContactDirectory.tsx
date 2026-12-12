"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  Building2,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  ExternalLink,
  MapPin,
  MessageCircle,
  Phone,
  RefreshCw,
  Search,
  Send,
  UserCheck,
  X,
} from "lucide-react";
import { readDeviceCache, writeDeviceCache } from "@/lib/device-cache";

export interface PicBranchHandling {
  cabang: string;
  region: string | null;
  koordinator: string | null;
}

export interface PublicPicDirectoryProfile {
  id: string;
  nama: string;
  nama_panggilan: string | null;
  no_kantor: string | null;
  jam_shift: string | null;
  regions: string[];
  branches: PicBranchHandling[];
}

export interface AcAmSenderIdentity {
  role: "AC" | "AM";
  supervisorName: string;
  cabang: string;
  region: string;
}

interface BranchLite {
  cabang: string;
  region: string | null;
}

interface SupervisorLite {
  role: "AC" | "AM";
  nama: string;
  cabang: string;
}

interface PicContactDirectoryProps {
  branches?: BranchLite[];
  supervisors?: SupervisorLite[];
  selectedCabang?: string;
  inferredIdentity?: Partial<AcAmSenderIdentity> | null;
  fixedIdentity?: AcAmSenderIdentity | null;
  collapsible?: boolean;
  defaultExpanded?: boolean;
}

const PIC_DIRECTORY_CACHE_KEY = "tempad:lookup:pics_v1";
const PIC_DIRECTORY_TTL_MS = 10 * 60 * 1000;
const SENDER_STORAGE_KEY = "tempad:ac_am_wa_sender_v1";

export function formatPhoneToWaNumber(raw?: string | null): string | null {
  if (!raw) return null;
  let digits = raw.replace(/\D/g, "");
  if (!digits) return null;
  if (digits.startsWith("00")) {
    digits = digits.slice(2);
  }
  if (digits.startsWith("0")) {
    digits = `62${digits.slice(1)}`;
  } else if (digits.startsWith("8")) {
    digits = `62${digits}`;
  }
  if (digits.length < 9) return null;
  return digits;
}

function buildWaTemplateMessage(
  pic: PublicPicDirectoryProfile,
  sender: AcAmSenderIdentity
): string {
  const picLabel = (pic.nama_panggilan || pic.nama || "PIC HO").trim();
  const roleLabel = sender.role === "AM" ? "AM" : "AC";
  const senderName = sender.supervisorName.trim() || "(Nama Anda)";
  const cabangLabel =
    sender.cabang.trim() && sender.cabang.trim() !== "-"
      ? sender.cabang.trim()
      : "(Cabang Anda)";
  const regionLabel = sender.region.trim();
  const originText = regionLabel
    ? `${regionLabel} - Cabang ${cabangLabel}`
    : `Cabang ${cabangLabel}`;

  return `Halo Kak ${picLabel}, saya ${roleLabel} ${senderName} dari ${originText}. Izin koordinasi terkait kendala/order SAPA di TemPad-SAPA. Terima kasih.`;
}

function buildWhatsAppUrl(waDigits: string, message: string): string {
  return `https://wa.me/${waDigits}?text=${encodeURIComponent(message)}`;
}

function readSavedSender(): Partial<AcAmSenderIdentity> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(SENDER_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AcAmSenderIdentity>;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      role: parsed.role === "AM" ? "AM" : parsed.role === "AC" ? "AC" : undefined,
      supervisorName:
        typeof parsed.supervisorName === "string" ? parsed.supervisorName : undefined,
      cabang: typeof parsed.cabang === "string" ? parsed.cabang : undefined,
      region: typeof parsed.region === "string" ? parsed.region : undefined,
    };
  } catch {
    return null;
  }
}

function writeSavedSender(identity: AcAmSenderIdentity) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SENDER_STORAGE_KEY, JSON.stringify(identity));
  } catch {
    // Ignore storage quota errors
  }
}

export function PicContactDirectory({
  branches = [],
  supervisors = [],
  selectedCabang = "",
  inferredIdentity = null,
  fixedIdentity = null,
  collapsible = false,
  defaultExpanded = true,
}: PicContactDirectoryProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [pics, setPics] = useState<PublicPicDirectoryProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [regionFilter, setRegionFilter] = useState("ALL");
  const [expandedBranchesPicIds, setExpandedBranchesPicIds] = useState<
    Record<string, boolean>
  >({});
  const [copiedPhoneId, setCopiedPhoneId] = useState<string | null>(null);

  const [savedSender, setSavedSender] = useState<Partial<AcAmSenderIdentity> | null>(
    null
  );
  const [draftSender, setDraftSender] = useState<Partial<AcAmSenderIdentity>>({});
  const [showSenderEditor, setShowSenderEditor] = useState(false);

  // Modal state when identity is incomplete or user clicks "Edit Pesan"
  const [modalTargetPic, setModalTargetPic] =
    useState<PublicPicDirectoryProfile | null>(null);
  const [modalForm, setModalForm] = useState<AcAmSenderIdentity>({
    role: "AC",
    supervisorName: "",
    cabang: "",
    region: "",
  });
  const [modalCustomMessage, setModalCustomMessage] = useState("");
  const [modalError, setModalError] = useState<string | null>(null);

  // Hydrate cached sender identity once cleanly on client
  useEffect(() => {
    const id = setTimeout(() => {
      setSavedSender(readSavedSender());
    }, 0);
    return () => clearTimeout(id);
  }, []);

  const fetchPics = useCallback(async (force = false) => {
    if (!force) {
      const cached = readDeviceCache<PublicPicDirectoryProfile[]>(
        PIC_DIRECTORY_CACHE_KEY,
        PIC_DIRECTORY_TTL_MS
      );
      if (cached && cached.length > 0) {
        setPics(cached);
        setLoading(false);
        setErrorMsg(null);
        return;
      }
    }

    if (force) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }
    setErrorMsg(null);

    try {
      const res = await fetch("/api/lookup/pics", { cache: "no-cache" });
      const data = await res.json();
      if (!res.ok || !data?.ok || !Array.isArray(data.pics)) {
        throw new Error(data?.error || "Gagal memuat daftar kontak PIC");
      }
      const list = data.pics as PublicPicDirectoryProfile[];
      setPics(list);
      writeDeviceCache(PIC_DIRECTORY_CACHE_KEY, list);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "Gagal memuat profil kontak PIC"
      );
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    const id = setTimeout(() => {
      void fetchPics(false);
    }, 0);
    return () => clearTimeout(id);
  }, [fetchPics]);

  // Combine branch->region map from prop branches AND fetched PIC branch assignments
  const branchRegionMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of branches) {
      const cab = b.cabang.trim().toUpperCase();
      const reg = b.region?.trim();
      if (cab && reg && !map.has(cab)) {
        map.set(cab, reg);
      }
    }
    for (const pic of pics) {
      for (const b of pic.branches) {
        const cab = b.cabang.trim().toUpperCase();
        const reg = b.region?.trim();
        if (cab && reg && !map.has(cab)) {
          map.set(cab, reg);
        }
      }
    }
    return map;
  }, [branches, pics]);

  // All branch options sorted alphabetically for dropdowns
  const allBranchOptions = useMemo(() => {
    const map = new Map<string, BranchLite>();
    for (const b of branches) {
      const key = b.cabang.trim().toUpperCase();
      if (key && !map.has(key)) {
        map.set(key, { cabang: b.cabang.trim(), region: b.region });
      }
    }
    for (const pic of pics) {
      for (const b of pic.branches) {
        const key = b.cabang.trim().toUpperCase();
        if (key && !map.has(key)) {
          map.set(key, { cabang: b.cabang.trim(), region: b.region });
        }
      }
    }
    return Array.from(map.values()).sort((a, b) =>
      a.cabang.localeCompare(b.cabang)
    );
  }, [branches, pics]);

  const effectiveSender: AcAmSenderIdentity = useMemo(() => {
    if (fixedIdentity) {
      const cleanCabang = fixedIdentity.cabang.trim();
      const resolvedRegion =
        fixedIdentity.region.trim() ||
        branchRegionMap.get(cleanCabang.toUpperCase()) ||
        "";
      return {
        role: fixedIdentity.role,
        supervisorName: fixedIdentity.supervisorName.trim(),
        cabang: cleanCabang,
        region: resolvedRegion,
      };
    }

    const role: "AC" | "AM" =
      draftSender.role ??
      inferredIdentity?.role ??
      savedSender?.role ??
      "AC";

    const cabang =
      (draftSender.cabang !== undefined
        ? draftSender.cabang
        : selectedCabang || inferredIdentity?.cabang || savedSender?.cabang || ""
      ).trim();

    const supervisorName = (
      draftSender.supervisorName !== undefined
        ? draftSender.supervisorName
        : inferredIdentity?.supervisorName || savedSender?.supervisorName || ""
    ).trim();

    const mappedRegion = cabang
      ? branchRegionMap.get(cabang.toUpperCase()) || ""
      : "";

    const region = (
      draftSender.region !== undefined
        ? draftSender.region
        : mappedRegion || inferredIdentity?.region || savedSender?.region || ""
    ).trim();

    return { role, supervisorName, cabang, region };
  }, [
    fixedIdentity,
    draftSender,
    inferredIdentity,
    savedSender,
    selectedCabang,
    branchRegionMap,
  ]);

  const isIdentityReady = Boolean(
    effectiveSender.supervisorName.trim() &&
      effectiveSender.cabang.trim() &&
      effectiveSender.cabang.trim() !== "-"
  );

  const regionOptions = useMemo(() => {
    const set = new Set<string>();
    for (const pic of pics) {
      for (const r of pic.regions) {
        const clean = r.trim();
        if (clean) set.add(clean);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [pics]);

  const activeCabangUpper = useMemo(() => {
    const cab = (effectiveSender.cabang || selectedCabang || "").trim().toUpperCase();
    return cab && cab !== "-" ? cab : "";
  }, [effectiveSender.cabang, selectedCabang]);

  const activeRegionUpper = useMemo(() => {
    const reg =
      effectiveSender.region.trim() ||
      (activeCabangUpper ? branchRegionMap.get(activeCabangUpper) || "" : "");
    return reg.toUpperCase();
  }, [effectiveSender.region, activeCabangUpper, branchRegionMap]);

  const filteredPics = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();

    const list = pics.filter((pic) => {
      if (regionFilter !== "ALL") {
        const hasRegion = pic.regions.some(
          (r) => r.trim().toUpperCase() === regionFilter.toUpperCase()
        );
        if (!hasRegion) return false;
      }

      if (!q) return true;
      const haystack = [
        pic.nama,
        pic.nama_panggilan || "",
        pic.no_kantor || "",
        pic.jam_shift || "",
        ...pic.regions,
        ...pic.branches.map((b) => `${b.cabang} ${b.region || ""} ${b.koordinator || ""}`),
      ]
        .join(" ")
        .toLowerCase();

      return haystack.includes(q);
    });

    // Prioritize PIC handling active cabang/region first, then alphabetical
    return [...list].sort((a, b) => {
      const aBranchMatch = activeCabangUpper
        ? a.branches.some((br) => br.cabang.trim().toUpperCase() === activeCabangUpper)
        : false;
      const bBranchMatch = activeCabangUpper
        ? b.branches.some((br) => br.cabang.trim().toUpperCase() === activeCabangUpper)
        : false;
      if (aBranchMatch !== bBranchMatch) return aBranchMatch ? -1 : 1;

      const aRegionMatch = activeRegionUpper
        ? a.regions.some((r) => r.trim().toUpperCase() === activeRegionUpper)
        : false;
      const bRegionMatch = activeRegionUpper
        ? b.regions.some((r) => r.trim().toUpperCase() === activeRegionUpper)
        : false;
      if (aRegionMatch !== bRegionMatch) return aRegionMatch ? -1 : 1;

      const aHasWa = Boolean(formatPhoneToWaNumber(a.no_kantor));
      const bHasWa = Boolean(formatPhoneToWaNumber(b.no_kantor));
      if (aHasWa !== bHasWa) return aHasWa ? -1 : 1;

      return (a.nama_panggilan || a.nama).localeCompare(
        b.nama_panggilan || b.nama
      );
    });
  }, [pics, regionFilter, searchQuery, activeCabangUpper, activeRegionUpper]);

  const supervisorSuggestions = useMemo(() => {
    const cabangTarget = (modalTargetPic ? modalForm.cabang : effectiveSender.cabang)
      .trim()
      .toUpperCase();
    const filtered = cabangTarget
      ? supervisors.filter(
          (s) => s.cabang.trim().toUpperCase() === cabangTarget
        )
      : supervisors;

    // Deduplicate by role+nama
    const seen = new Set<string>();
    const out: SupervisorLite[] = [];
    for (const s of filtered) {
      const key = `${s.role}:${s.nama.toUpperCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(s);
      }
    }
    return out.slice(0, 60);
  }, [supervisors, modalTargetPic, modalForm.cabang, effectiveSender.cabang]);

  const handleCopyPhone = (picId: string, phone: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(phone);
      setCopiedPhoneId(picId);
      setTimeout(() => {
        setCopiedPhoneId((prev) => (prev === picId ? null : prev));
      }, 1600);
    }
  };

  const openModalForPic = (pic: PublicPicDirectoryProfile) => {
    const initial: AcAmSenderIdentity = {
      role: effectiveSender.role,
      supervisorName: effectiveSender.supervisorName,
      cabang:
        effectiveSender.cabang && effectiveSender.cabang !== "-"
          ? effectiveSender.cabang
          : pic.branches[0]?.cabang || "",
      region:
        effectiveSender.region ||
        (effectiveSender.cabang
          ? branchRegionMap.get(effectiveSender.cabang.toUpperCase()) || ""
          : pic.branches[0]?.region || ""),
    };
    setModalTargetPic(pic);
    setModalForm(initial);
    setModalCustomMessage(buildWaTemplateMessage(pic, initial));
    setModalError(null);
  };

  const handleClickWhatsApp = (
    pic: PublicPicDirectoryProfile,
    forceOpenModal = false
  ) => {
    const waDigits = formatPhoneToWaNumber(pic.no_kantor);
    if (!waDigits) return;

    if (!forceOpenModal && isIdentityReady) {
      if (!fixedIdentity) {
        writeSavedSender(effectiveSender);
      }
      const message = buildWaTemplateMessage(pic, effectiveSender);
      const url = buildWhatsAppUrl(waDigits, message);
      window.open(url, "_blank", "noopener,noreferrer");
      return;
    }

    openModalForPic(pic);
  };

  const updateModalFormField = (patch: Partial<AcAmSenderIdentity>) => {
    setModalForm((prev) => {
      const next: AcAmSenderIdentity = { ...prev, ...patch };
      if (patch.cabang !== undefined && patch.region === undefined) {
        next.region =
          branchRegionMap.get(patch.cabang.trim().toUpperCase()) || prev.region;
      }
      if (modalTargetPic) {
        setModalCustomMessage(buildWaTemplateMessage(modalTargetPic, next));
      }
      return next;
    });
    setModalError(null);
  };

  const handleConfirmModalWhatsApp = () => {
    if (!modalTargetPic) return;
    const waDigits = formatPhoneToWaNumber(modalTargetPic.no_kantor);
    if (!waDigits) {
      setModalError("Nomor WhatsApp PIC belum tersedia.");
      return;
    }

    const cleanName = modalForm.supervisorName.trim();
    const cleanCabang = modalForm.cabang.trim();
    if (!cleanName || !cleanCabang) {
      setModalError("Mohon isi Nama AC/AM dan pilih Cabang Anda terlebih dahulu.");
      return;
    }

    const cleanSender: AcAmSenderIdentity = {
      role: modalForm.role,
      supervisorName: cleanName.toUpperCase(),
      cabang: cleanCabang.toUpperCase(),
      region:
        modalForm.region.trim().toUpperCase() ||
        branchRegionMap.get(cleanCabang.toUpperCase()) ||
        "",
    };

    if (!fixedIdentity) {
      writeSavedSender(cleanSender);
      setSavedSender(cleanSender);
      setDraftSender(cleanSender);
    }

    const text =
      modalCustomMessage.trim() ||
      buildWaTemplateMessage(modalTargetPic, cleanSender);
    const url = buildWhatsAppUrl(waDigits, text);
    window.open(url, "_blank", "noopener,noreferrer");
    setModalTargetPic(null);
  };

  const toggleExpandBranches = (picId: string) => {
    setExpandedBranchesPicIds((prev) => ({
      ...prev,
      [picId]: !prev[picId],
    }));
  };

  return (
    <section
      id="pic-contact-directory"
      className="rounded-2xl border border-emerald-200/90 bg-white shadow-sm overflow-hidden"
    >
      {/* Header Section */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-emerald-100 bg-gradient-to-r from-emerald-50/90 via-teal-50/70 to-white px-4 py-3.5 sm:px-5">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-600 text-white shadow-sm">
            <MessageCircle className="h-5 w-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-bold text-slate-900 sm:text-base">
                Kontak PIC HO (WhatsApp Langsung)
              </h2>
              <span className="rounded-full border border-emerald-200 bg-emerald-100/80 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
                {pics.length} PIC Aktif
              </span>
            </div>
            <p className="mt-0.5 text-xs text-slate-600">
              Informasi Nomor PIC, Region, dan daftar Cabang yang dipegang agar
              AC/AM mudah menghubungi PIC via WhatsApp dengan format chat otomatis.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void fetchPics(true)}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50"
            title="Muat ulang profil kontak PIC terbaru"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`}
            />
            <span className="hidden sm:inline">Refresh</span>
          </button>

          {collapsible && (
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="inline-flex items-center gap-1 rounded-xl border border-emerald-200 bg-white px-3 py-1.5 text-xs font-semibold text-emerald-700 hover:bg-emerald-50"
            >
              {expanded ? (
                <>
                  Tutup <ChevronUp className="h-3.5 w-3.5" />
                </>
              ) : (
                <>
                  Lihat Kontak PIC <ChevronDown className="h-3.5 w-3.5" />
                </>
              )}
            </button>
          )}
        </div>
      </div>

      {(!collapsible || expanded) && (
        <div className="space-y-4 p-4 sm:p-5">
          {/* Sender Identity Strip for WA Template */}
          <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs text-slate-700">
                <UserCheck className="h-4 w-4 shrink-0 text-emerald-600" />
                {isIdentityReady ? (
                  <span>
                    Template WA sebagai:{" "}
                    <strong className="text-slate-900">
                      {effectiveSender.role} {effectiveSender.supervisorName}
                    </strong>{" "}
                    •{" "}
                    <span className="font-semibold text-emerald-700">
                      {effectiveSender.region
                        ? `${effectiveSender.region} — `
                        : ""}
                      Cabang {effectiveSender.cabang}
                    </span>
                  </span>
                ) : (
                  <span className="text-slate-600">
                    Isi identitas Anda (<strong>Role AC/AM, Nama, Cabang</strong>)
                    atau klik langsung <strong>Chat WhatsApp</strong> untuk mengisi
                    sebelum chat terkirim.
                  </span>
                )}
              </div>

              {!fixedIdentity && (
                <button
                  type="button"
                  onClick={() => setShowSenderEditor((v) => !v)}
                  className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-100"
                >
                  {showSenderEditor
                    ? "Sembunyikan Identitas"
                    : isIdentityReady
                    ? "Ubah Pengirim"
                    : "Atur Identitas Saya"}
                </button>
              )}
            </div>

            {!fixedIdentity && showSenderEditor && (
              <div className="mt-3 grid grid-cols-1 gap-2 border-t border-slate-200 pt-3 sm:grid-cols-12">
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                    Jabatan
                  </label>
                  <div className="grid grid-cols-2 rounded-lg border border-slate-200 bg-white p-0.5">
                    {(["AC", "AM"] as const).map((r) => (
                      <button
                        key={r}
                        type="button"
                        onClick={() =>
                          setDraftSender((p) => ({ ...p, role: r }))
                        }
                        className={`rounded-md py-1 text-xs font-bold transition ${
                          effectiveSender.role === r
                            ? "bg-emerald-600 text-white"
                            : "text-slate-600 hover:bg-slate-100"
                        }`}
                      >
                        {r}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="sm:col-span-4">
                  <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                    Cabang Anda
                  </label>
                  <select
                    value={effectiveSender.cabang}
                    onChange={(e) => {
                      const val = e.target.value;
                      setDraftSender((p) => ({
                        ...p,
                        cabang: val,
                        region: val
                          ? branchRegionMap.get(val.toUpperCase()) || ""
                          : "",
                      }));
                    }}
                    className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 outline-none focus:border-emerald-500"
                  >
                    <option value="">-- Pilih Cabang --</option>
                    {allBranchOptions.map((b) => (
                      <option key={b.cabang} value={b.cabang}>
                        {b.cabang}
                        {b.region ? ` (${b.region})` : ""}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="sm:col-span-4">
                  <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                    Nama AC / AM Anda
                  </label>
                  <input
                    type="text"
                    list="pic-dir-supervisor-suggestions"
                    value={effectiveSender.supervisorName}
                    onChange={(e) => {
                      const val = e.target.value;
                      const matched = supervisors.find(
                        (s) => s.nama.toUpperCase() === val.trim().toUpperCase()
                      );
                      setDraftSender((p) => ({
                        ...p,
                        supervisorName: val,
                        ...(matched
                          ? {
                              role: matched.role,
                              cabang: matched.cabang,
                              region:
                                branchRegionMap.get(
                                  matched.cabang.toUpperCase()
                                ) || "",
                            }
                          : {}),
                      }));
                    }}
                    placeholder="Ketik / pilih nama Anda..."
                    className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 outline-none focus:border-emerald-500"
                  />
                  <datalist id="pic-dir-supervisor-suggestions">
                    {supervisorSuggestions.map((s) => (
                      <option
                        key={`${s.role}-${s.cabang}-${s.nama}`}
                        value={s.nama}
                      >
                        {s.role} • {s.cabang}
                      </option>
                    ))}
                  </datalist>
                </div>

                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                    Region
                  </label>
                  <input
                    type="text"
                    value={effectiveSender.region}
                    onChange={(e) =>
                      setDraftSender((p) => ({ ...p, region: e.target.value }))
                    }
                    placeholder="Otomatis"
                    className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 outline-none focus:border-emerald-500"
                  />
                </div>
              </div>
            )}
          </div>

          {/* Search & Region Filter */}
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Cari nama PIC, nomor WA, region, atau nama cabang (contoh: MEDAN / REGION 5)..."
                className="w-full rounded-xl border border-slate-200 bg-slate-50/70 py-2 pl-9 pr-8 text-xs font-medium text-slate-800 placeholder:text-slate-400 focus:border-emerald-500 focus:bg-white focus:outline-none sm:text-sm"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                >
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>

            {regionOptions.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setRegionFilter("ALL")}
                  className={`rounded-lg px-2.5 py-1.5 text-[11px] font-semibold transition ${
                    regionFilter === "ALL"
                      ? "bg-slate-900 text-white"
                      : "border border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                  }`}
                >
                  Semua Region
                </button>
                {regionOptions.map((reg) => (
                  <button
                    key={reg}
                    type="button"
                    onClick={() => setRegionFilter(reg)}
                    className={`rounded-lg px-2.5 py-1.5 text-[11px] font-semibold transition ${
                      regionFilter === reg
                        ? "bg-emerald-600 text-white"
                        : "border border-slate-200 bg-white text-slate-600 hover:bg-emerald-50 hover:text-emerald-700"
                    }`}
                  >
                    {reg}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Content States */}
          {loading ? (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {[1, 2, 3, 4].map((n) => (
                <div
                  key={n}
                  className="h-44 animate-pulse rounded-2xl border border-slate-100 bg-slate-100/70 p-4"
                />
              ))}
            </div>
          ) : errorMsg ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">
              <div className="flex items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>{errorMsg}</span>
              </div>
              <button
                type="button"
                onClick={() => void fetchPics(true)}
                className="rounded-lg bg-rose-600 px-3 py-1 font-semibold text-white hover:bg-rose-700"
              >
                Coba Lagi
              </button>
            </div>
          ) : filteredPics.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50 px-4 py-8 text-center text-xs text-slate-500">
              Tidak ada profil PIC yang cocok dengan pencarian{" "}
              {searchQuery ? (
                <strong className="text-slate-700">&ldquo;{searchQuery}&rdquo;</strong>
              ) : (
                "filter region tersebut"
              )}
              .
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {filteredPics.map((pic) => {
                const displayName = (pic.nama_panggilan || pic.nama).trim();
                const fullName = pic.nama.trim();
                const showSubFullName =
                  pic.nama_panggilan &&
                  pic.nama_panggilan.trim().toUpperCase() !==
                    fullName.toUpperCase();

                const waDigits = formatPhoneToWaNumber(pic.no_kantor);
                const isBranchMatch = activeCabangUpper
                  ? pic.branches.some(
                      (b) => b.cabang.trim().toUpperCase() === activeCabangUpper
                    )
                  : false;
                const isRegionMatch =
                  !isBranchMatch && activeRegionUpper
                    ? pic.regions.some(
                        (r) => r.trim().toUpperCase() === activeRegionUpper
                      )
                    : false;

                const isBranchesExpanded = Boolean(expandedBranchesPicIds[pic.id]);
                const maxVisibleBranches = 6;
                const visibleBranches = isBranchesExpanded
                  ? pic.branches
                  : pic.branches.slice(0, maxVisibleBranches);
                const hiddenBranchCount =
                  pic.branches.length - visibleBranches.length;

                return (
                  <article
                    key={pic.id}
                    className={`flex flex-col justify-between rounded-2xl border p-4 transition ${
                      isBranchMatch
                        ? "border-emerald-300 bg-emerald-50/40 ring-1 ring-emerald-200"
                        : isRegionMatch
                        ? "border-sky-200 bg-sky-50/25"
                        : "border-slate-200 bg-white hover:border-emerald-200"
                    }`}
                  >
                    <div className="space-y-3">
                      {/* Top Row: Avatar + Name + Shift */}
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-start gap-3">
                          <div
                            className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-sm font-extrabold ${
                              isBranchMatch
                                ? "bg-emerald-600 text-white"
                                : "bg-slate-800 text-white"
                            }`}
                          >
                            {displayName.slice(0, 2).toUpperCase()}
                          </div>
                          <div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <h3 className="text-sm font-bold text-slate-900">
                                {displayName}
                              </h3>
                              {isBranchMatch && (
                                <span className="rounded-full bg-emerald-600 px-2 py-0.5 text-[10px] font-bold text-white">
                                  PIC Cabang Anda
                                </span>
                              )}
                              {isRegionMatch && (
                                <span className="rounded-full bg-sky-600 px-2 py-0.5 text-[10px] font-bold text-white">
                                  1 Region
                                </span>
                              )}
                            </div>
                            {showSubFullName && (
                              <p className="text-[11px] font-medium text-slate-500">
                                {fullName}
                              </p>
                            )}
                            {pic.jam_shift && (
                              <p className="mt-0.5 inline-flex items-center gap-1 text-[11px] font-medium text-slate-600">
                                <Clock className="h-3 w-3 text-slate-400" />
                                Shift: {pic.jam_shift}
                              </p>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Phone Box */}
                      <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-200/80 bg-slate-50 px-3 py-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <Phone className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                          <div className="min-w-0">
                            <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                              Nomor PIC / WhatsApp Kantor
                            </p>
                            <p className="truncate font-mono text-xs font-bold text-slate-800">
                              {pic.no_kantor?.trim() || "Belum diisi di Profil PIC"}
                            </p>
                          </div>
                        </div>
                        {pic.no_kantor?.trim() && (
                          <button
                            type="button"
                            onClick={() =>
                              handleCopyPhone(pic.id, pic.no_kantor!.trim())
                            }
                            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-100"
                            title="Salin nomor telepon PIC"
                          >
                            {copiedPhoneId === pic.id ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-600" />
                                Disalin
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                Salin
                              </>
                            )}
                          </button>
                        )}
                      </div>

                      {/* Region & Branch Handling */}
                      <div className="space-y-2 text-xs">
                        <div>
                          <div className="mb-1 flex items-center gap-1 text-[11px] font-semibold text-slate-500">
                            <MapPin className="h-3.5 w-3.5 text-sky-600" />
                            <span>Region yang Dipegang:</span>
                          </div>
                          {pic.regions.length > 0 ? (
                            <div className="flex flex-wrap gap-1.5">
                              {pic.regions.map((reg) => (
                                <span
                                  key={reg}
                                  className={`rounded-md border px-2 py-0.5 text-[11px] font-bold ${
                                    activeRegionUpper &&
                                    reg.trim().toUpperCase() === activeRegionUpper
                                      ? "border-sky-300 bg-sky-100 text-sky-900"
                                      : "border-slate-200 bg-slate-100 text-slate-700"
                                  }`}
                                >
                                  {reg}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <p className="text-[11px] italic text-slate-400">
                              Belum ter-mapping ke region khusus
                            </p>
                          )}
                        </div>

                        <div>
                          <div className="mb-1 flex items-center gap-1 text-[11px] font-semibold text-slate-500">
                            <Building2 className="h-3.5 w-3.5 text-amber-600" />
                            <span>
                              Cabang Penanganan ({pic.branches.length}):
                            </span>
                          </div>
                          {pic.branches.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {visibleBranches.map((br) => {
                                const isCurrentBranch =
                                  activeCabangUpper &&
                                  br.cabang.trim().toUpperCase() ===
                                    activeCabangUpper;
                                return (
                                  <span
                                    key={`${br.cabang}-${br.region || ""}`}
                                    title={
                                      [
                                        br.region ? `Region: ${br.region}` : null,
                                        br.koordinator
                                          ? `Korwil: ${br.koordinator}`
                                          : null,
                                      ]
                                        .filter(Boolean)
                                        .join(" • ") || undefined
                                    }
                                    className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold ${
                                      isCurrentBranch
                                        ? "border-emerald-300 bg-emerald-100 text-emerald-900"
                                        : "border-amber-200/80 bg-amber-50/70 text-amber-900"
                                    }`}
                                  >
                                    {br.cabang}
                                  </span>
                                );
                              })}
                              {hiddenBranchCount > 0 && (
                                <button
                                  type="button"
                                  onClick={() => toggleExpandBranches(pic.id)}
                                  className="rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-600 hover:bg-slate-100"
                                >
                                  +{hiddenBranchCount} cabang lainnya
                                </button>
                              )}
                              {isBranchesExpanded &&
                                pic.branches.length > maxVisibleBranches && (
                                  <button
                                    type="button"
                                    onClick={() => toggleExpandBranches(pic.id)}
                                    className="rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-semibold text-slate-600 hover:bg-slate-100"
                                  >
                                    Ringkas
                                  </button>
                                )}
                            </div>
                          ) : (
                            <p className="text-[11px] italic text-slate-400">
                              Belum ada cabang terdaftar di Master Cabang
                            </p>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Action Bar */}
                    <div className="mt-4 flex items-center gap-2 border-t border-slate-100 pt-3">
                      <button
                        type="button"
                        disabled={!waDigits}
                        onClick={() => handleClickWhatsApp(pic, false)}
                        className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-emerald-600 px-3 py-2 text-xs font-bold text-white shadow-sm transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400"
                      >
                        <MessageCircle className="h-4 w-4" />
                        {waDigits ? "Chat WhatsApp PIC" : "Nomor WA Belum Ada"}
                        {waDigits && <ExternalLink className="h-3.5 w-3.5 opacity-80" />}
                      </button>

                      {waDigits && (
                        <button
                          type="button"
                          onClick={() => handleClickWhatsApp(pic, true)}
                          className="rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-[11px] font-semibold text-slate-600 hover:bg-slate-50"
                          title="Lihat atau edit template pesan WhatsApp sebelum membuka WA"
                        >
                          Template
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Modal Identitas & Preview Template Chat WhatsApp */}
      {modalTargetPic && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-xs"
          onClick={() => setModalTargetPic(null)}
        >
          <div
            className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white shadow-2xl overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-100 bg-emerald-600 px-5 py-3.5 text-white">
              <div className="flex items-center gap-2.5">
                <MessageCircle className="h-5 w-5" />
                <div>
                  <h3 className="text-sm font-bold">
                    Chat WhatsApp ke{" "}
                    {modalTargetPic.nama_panggilan || modalTargetPic.nama}
                  </h3>
                  <p className="text-[11px] text-emerald-100">
                    {modalTargetPic.no_kantor} •{" "}
                    {modalTargetPic.regions.join(", ") || "PIC HO"}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setModalTargetPic(null)}
                className="rounded-lg p-1 text-emerald-100 hover:bg-emerald-700 hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="space-y-3.5 p-5 text-xs">
              <p className="rounded-lg bg-emerald-50 px-3 py-2 text-emerald-800">
                Lengkapi identitas singkat Anda di bawah agar pesan WhatsApp
                otomatis memperkenalkan{" "}
                <strong>AC/AM siapa, Region, dan Cabang mana</strong>.
              </p>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block font-semibold text-slate-700">
                    Jabatan Anda
                  </label>
                  <div className="grid grid-cols-2 rounded-xl border border-slate-200 bg-slate-50 p-1">
                    {(["AC", "AM"] as const).map((r) => (
                      <button
                        key={r}
                        type="button"
                        onClick={() => updateModalFormField({ role: r })}
                        className={`rounded-lg py-1.5 text-xs font-bold transition ${
                          modalForm.role === r
                            ? "bg-emerald-600 text-white shadow-xs"
                            : "text-slate-600 hover:bg-white"
                        }`}
                      >
                        {r}
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <label className="mb-1 block font-semibold text-slate-700">
                    Cabang Anda
                  </label>
                  <select
                    value={modalForm.cabang}
                    onChange={(e) =>
                      updateModalFormField({ cabang: e.target.value })
                    }
                    className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800 outline-none focus:border-emerald-500"
                  >
                    <option value="">-- Pilih Cabang --</option>
                    {allBranchOptions.map((b) => (
                      <option key={b.cabang} value={b.cabang}>
                        {b.cabang}
                        {b.region ? ` (${b.region})` : ""}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="mb-1 block font-semibold text-slate-700">
                    Nama AC / AM
                  </label>
                  <input
                    type="text"
                    list="pic-modal-supervisor-suggestions"
                    value={modalForm.supervisorName}
                    onChange={(e) => {
                      const val = e.target.value;
                      const matched = supervisors.find(
                        (s) => s.nama.toUpperCase() === val.trim().toUpperCase()
                      );
                      updateModalFormField({
                        supervisorName: val,
                        ...(matched
                          ? { role: matched.role, cabang: matched.cabang }
                          : {}),
                      });
                    }}
                    placeholder="Contoh: BUDI SANTOSO"
                    className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800 outline-none focus:border-emerald-500"
                  />
                  <datalist id="pic-modal-supervisor-suggestions">
                    {supervisorSuggestions.map((s) => (
                      <option
                        key={`${s.role}-${s.cabang}-${s.nama}`}
                        value={s.nama}
                      >
                        {s.role} • {s.cabang}
                      </option>
                    ))}
                  </datalist>
                </div>

                <div>
                  <label className="mb-1 block font-semibold text-slate-700">
                    Region
                  </label>
                  <input
                    type="text"
                    value={modalForm.region}
                    onChange={(e) =>
                      updateModalFormField({ region: e.target.value })
                    }
                    placeholder="Contoh: REGION 5"
                    className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-800 outline-none focus:border-emerald-500"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block font-semibold text-slate-700">
                  Template Pesan WhatsApp (bisa diedit)
                </label>
                <textarea
                  rows={3}
                  value={modalCustomMessage}
                  onChange={(e) => setModalCustomMessage(e.target.value)}
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-800 outline-none focus:border-emerald-500 focus:bg-white"
                />
              </div>

              {modalError && (
                <p className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700">
                  {modalError}
                </p>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-slate-100 bg-slate-50 px-5 py-3">
              <button
                type="button"
                onClick={() => setModalTargetPic(null)}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={handleConfirmModalWhatsApp}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white shadow-sm hover:bg-emerald-700"
              >
                <Send className="h-3.5 w-3.5" />
                Buka WhatsApp Sekarang
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
