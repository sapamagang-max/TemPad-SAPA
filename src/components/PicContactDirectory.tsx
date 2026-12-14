"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Building2,
  Check,
  Copy,
  Headphones,
  MapPin,
  MessageCircle,
  Phone,
  RefreshCw,
  Search,
  Send,
  Sparkles,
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

function normalizeBranchKey(raw?: string | null): string {
  return (raw ?? "").trim().replace(/\s+/g, " ").toUpperCase();
}

function branchMatches(aRaw?: string | null, bRaw?: string | null): boolean {
  const a = normalizeBranchKey(aRaw);
  const b = normalizeBranchKey(bRaw);
  if (!a || !b || a === "-" || b === "-") return false;
  if (a === b) return true;
  const aNoDc = a.replace(/^DC\s+/, "");
  const bNoDc = b.replace(/^DC\s+/, "");
  return Boolean(aNoDc && bNoDc && aNoDc === bNoDc);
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
      role:
        parsed.role === "AM" ? "AM" : parsed.role === "AC" ? "AC" : undefined,
      supervisorName:
        typeof parsed.supervisorName === "string"
          ? parsed.supervisorName
          : undefined,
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
}: PicContactDirectoryProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [dismissedBannerKey, setDismissedBannerKey] = useState<string | null>(
    null
  );

  const [pics, setPics] = useState<PublicPicDirectoryProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [quickAcQuery, setQuickAcQuery] = useState("");
  const [expandedBranchesPicIds, setExpandedBranchesPicIds] = useState<
    Record<string, boolean>
  >({});
  const [copiedPhoneId, setCopiedPhoneId] = useState<string | null>(null);

  const [savedSender, setSavedSender] =
    useState<Partial<AcAmSenderIdentity> | null>(null);
  const [draftSender, setDraftSender] = useState<Partial<AcAmSenderIdentity>>(
    {}
  );

  // Inline compact WA confirmation step inside the floating card when identity is incomplete
  const [confirmTargetPic, setConfirmTargetPic] =
    useState<PublicPicDirectoryProfile | null>(null);
  const [confirmForm, setConfirmForm] = useState<AcAmSenderIdentity>({
    role: "AC",
    supervisorName: "",
    cabang: "",
    region: "",
  });
  const [confirmMsg, setConfirmMsg] = useState("");
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const wrapperRef = useRef<HTMLDivElement | null>(null);

  // Hydrate cached sender identity cleanly
  useEffect(() => {
    const id = setTimeout(() => {
      setSavedSender(readSavedSender());
    }, 0);
    return () => clearTimeout(id);
  }, []);

  // Close popover on Escape or outside click
  useEffect(() => {
    if (!isOpen) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (confirmTargetPic) setConfirmTargetPic(null);
        else setIsOpen(false);
      }
    }
    function onMouseDown(e: MouseEvent) {
      if (
        wrapperRef.current &&
        !wrapperRef.current.contains(e.target as Node)
      ) {
        setIsOpen(false);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onMouseDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onMouseDown);
    };
  }, [isOpen, confirmTargetPic]);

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

    if (force) setRefreshing(true);
    else setLoading(true);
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

  // Combined branch -> region lookup
  const branchRegionMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of branches) {
      const key = normalizeBranchKey(b.cabang);
      const reg = b.region?.trim();
      if (key && reg && !map.has(key)) {
        map.set(key, reg);
      }
    }
    for (const pic of pics) {
      for (const b of pic.branches) {
        const key = normalizeBranchKey(b.cabang);
        const reg = b.region?.trim();
        if (key && reg && !map.has(key)) {
          map.set(key, reg);
        }
      }
    }
    return map;
  }, [branches, pics]);

  const allBranchOptions = useMemo(() => {
    const map = new Map<string, BranchLite>();
    for (const b of branches) {
      const key = normalizeBranchKey(b.cabang);
      if (key && !map.has(key)) {
        map.set(key, { cabang: b.cabang.trim(), region: b.region });
      }
    }
    for (const pic of pics) {
      for (const b of pic.branches) {
        const key = normalizeBranchKey(b.cabang);
        if (key && !map.has(key)) {
          map.set(key, { cabang: b.cabang.trim(), region: b.region });
        }
      }
    }
    return Array.from(map.values()).sort((a, b) =>
      a.cabang.localeCompare(b.cabang)
    );
  }, [branches, pics]);

  // Resolve AC/AM identity (prioritizes fixedIdentity -> quickAcQuery/draft -> live inferredIdentity -> saved)
  const effectiveSender: AcAmSenderIdentity = useMemo(() => {
    if (fixedIdentity) {
      const cleanCabang = fixedIdentity.cabang.trim();
      const resolvedRegion =
        fixedIdentity.region.trim() ||
        branchRegionMap.get(normalizeBranchKey(cleanCabang)) ||
        "";
      return {
        role: fixedIdentity.role,
        supervisorName: fixedIdentity.supervisorName.trim(),
        cabang: cleanCabang,
        region: resolvedRegion,
      };
    }

    const inferredCabang = (
      selectedCabang ||
      inferredIdentity?.cabang ||
      ""
    ).trim();
    const inferredName = (inferredIdentity?.supervisorName || "").trim();

    const role: "AC" | "AM" =
      draftSender.role ?? inferredIdentity?.role ?? savedSender?.role ?? "AC";

    const cabang = (
      draftSender.cabang !== undefined
        ? draftSender.cabang
        : inferredCabang || savedSender?.cabang || ""
    ).trim();

    const supervisorName = (
      draftSender.supervisorName !== undefined
        ? draftSender.supervisorName
        : inferredName || savedSender?.supervisorName || ""
    ).trim();

    const mappedRegion = cabang
      ? branchRegionMap.get(normalizeBranchKey(cabang)) || ""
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

  const activeCabang =
    effectiveSender.cabang && effectiveSender.cabang !== "-"
      ? effectiveSender.cabang
      : selectedCabang;

  const activeRegion =
    effectiveSender.region ||
    (activeCabang
      ? branchRegionMap.get(normalizeBranchKey(activeCabang)) || ""
      : "");

  const isIdentityReady = Boolean(
    effectiveSender.supervisorName.trim() &&
      activeCabang.trim() &&
      activeCabang.trim() !== "-"
  );

  // Smart PIC Recommendations based on active Cabang (e.g., AC ABDUL MANAP -> DC LOMBOK -> PIC ANA)
  const recommendedPics = useMemo(() => {
    if (!activeCabang || activeCabang === "-") return [];
    const exactBranch = pics.filter((pic) =>
      pic.branches.some((b) => branchMatches(b.cabang, activeCabang))
    );
    if (exactBranch.length > 0) return exactBranch;

    if (activeRegion) {
      return pics.filter((pic) =>
        pic.regions.some(
          (r) => r.trim().toUpperCase() === activeRegion.trim().toUpperCase()
        )
      );
    }
    return [];
  }, [pics, activeCabang, activeRegion]);

  const recommendedIdSet = useMemo(
    () => new Set(recommendedPics.map((p) => p.id)),
    [recommendedPics]
  );

  const primaryRecommendation = recommendedPics[0] ?? null;
  const bannerKey = primaryRecommendation
    ? `${primaryRecommendation.id}:${normalizeBranchKey(activeCabang)}:${effectiveSender.supervisorName}`
    : null;
  const showFloatingRecBubble =
    !isOpen &&
    Boolean(primaryRecommendation) &&
    Boolean(activeCabang) &&
    dismissedBannerKey !== bannerKey;

  // Filtered & sorted list of other PICs
  const filteredOtherPics = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = pics.filter((pic) => {
      if (!q && recommendedIdSet.has(pic.id)) return false;
      if (!q) return true;
      const haystack = [
        pic.nama,
        pic.nama_panggilan || "",
        pic.no_kantor || "",
        pic.jam_shift || "",
        ...pic.regions,
        ...pic.branches.map((b) => `${b.cabang} ${b.region || ""}`),
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(q);
    });

    return [...list].sort((a, b) => {
      const aRec = recommendedIdSet.has(a.id);
      const bRec = recommendedIdSet.has(b.id);
      if (aRec !== bRec) return aRec ? -1 : 1;
      return (a.nama_panggilan || a.nama).localeCompare(
        b.nama_panggilan || b.nama
      );
    });
  }, [pics, searchQuery, recommendedIdSet]);

  // Quick AC/AM lookup matches inside popover
  const quickAcMatches = useMemo(() => {
    const q = quickAcQuery.trim().toLowerCase();
    if (!q || fixedIdentity) return [];
    return supervisors
      .filter(
        (s) =>
          s.nama.toLowerCase().includes(q) ||
          s.cabang.toLowerCase().includes(q)
      )
      .slice(0, 5);
  }, [quickAcQuery, supervisors, fixedIdentity]);

  const handleCopyPhone = (picId: string, phone: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(phone);
      setCopiedPhoneId(picId);
      setTimeout(() => {
        setCopiedPhoneId((prev) => (prev === picId ? null : prev));
      }, 1500);
    }
  };

  const openConfirmForPic = (pic: PublicPicDirectoryProfile) => {
    const initial: AcAmSenderIdentity = {
      role: effectiveSender.role,
      supervisorName: effectiveSender.supervisorName,
      cabang:
        activeCabang && activeCabang !== "-"
          ? activeCabang
          : pic.branches[0]?.cabang || "",
      region:
        activeRegion ||
        (activeCabang
          ? branchRegionMap.get(normalizeBranchKey(activeCabang)) || ""
          : pic.branches[0]?.region || ""),
    };
    setConfirmTargetPic(pic);
    setConfirmForm(initial);
    setConfirmMsg(buildWaTemplateMessage(pic, initial));
    setConfirmError(null);
  };

  const handleClickWhatsApp = (
    pic: PublicPicDirectoryProfile,
    forceEdit = false
  ) => {
    const waDigits = formatPhoneToWaNumber(pic.no_kantor);
    if (!waDigits) return;

    if (!forceEdit && isIdentityReady) {
      const cleanSender: AcAmSenderIdentity = {
        role: effectiveSender.role,
        supervisorName: effectiveSender.supervisorName,
        cabang: activeCabang,
        region: activeRegion,
      };
      if (!fixedIdentity) writeSavedSender(cleanSender);
      const url = buildWhatsAppUrl(
        waDigits,
        buildWaTemplateMessage(pic, cleanSender)
      );
      window.open(url, "_blank", "noopener,noreferrer");
      return;
    }

    openConfirmForPic(pic);
  };

  const updateConfirmField = (patch: Partial<AcAmSenderIdentity>) => {
    setConfirmForm((prev) => {
      const next: AcAmSenderIdentity = { ...prev, ...patch };
      if (patch.cabang !== undefined && patch.region === undefined) {
        next.region =
          branchRegionMap.get(normalizeBranchKey(patch.cabang)) || prev.region;
      }
      if (confirmTargetPic) {
        setConfirmMsg(buildWaTemplateMessage(confirmTargetPic, next));
      }
      return next;
    });
    setConfirmError(null);
  };

  const handleSubmitConfirmWa = () => {
    if (!confirmTargetPic) return;
    const waDigits = formatPhoneToWaNumber(confirmTargetPic.no_kantor);
    if (!waDigits) {
      setConfirmError("Nomor WA PIC belum tersedia.");
      return;
    }
    const cleanName = confirmForm.supervisorName.trim();
    const cleanCabang = confirmForm.cabang.trim();
    if (!cleanName || !cleanCabang) {
      setConfirmError("Isi Nama AC/AM dan pilih Cabang dulu ya.");
      return;
    }
    const cleanSender: AcAmSenderIdentity = {
      role: confirmForm.role,
      supervisorName: cleanName.toUpperCase(),
      cabang: cleanCabang.toUpperCase(),
      region:
        confirmForm.region.trim().toUpperCase() ||
        branchRegionMap.get(normalizeBranchKey(cleanCabang)) ||
        "",
    };
    if (!fixedIdentity) {
      writeSavedSender(cleanSender);
      setSavedSender(cleanSender);
      setDraftSender(cleanSender);
    }
    const text =
      confirmMsg.trim() || buildWaTemplateMessage(confirmTargetPic, cleanSender);
    window.open(buildWhatsAppUrl(waDigits, text), "_blank", "noopener,noreferrer");
    setConfirmTargetPic(null);
  };

  const handleSelectQuickSupervisor = (sup: SupervisorLite) => {
    const reg = branchRegionMap.get(normalizeBranchKey(sup.cabang)) || "";
    const next: AcAmSenderIdentity = {
      role: sup.role,
      supervisorName: sup.nama,
      cabang: sup.cabang,
      region: reg,
    };
    setDraftSender(next);
    setSavedSender(next);
    writeSavedSender(next);
    setQuickAcQuery("");
  };

  const renderCompactPicCard = (
    pic: PublicPicDirectoryProfile,
    isRecommended: boolean
  ) => {
    const displayName = (pic.nama_panggilan || pic.nama).trim();
    const waDigits = formatPhoneToWaNumber(pic.no_kantor);
    const isExpanded = Boolean(expandedBranchesPicIds[pic.id]);
    const maxBranches = 4;
    const visibleBranches = isExpanded
      ? pic.branches
      : pic.branches.slice(0, maxBranches);
    const remainingCount = pic.branches.length - visibleBranches.length;

    return (
      <div
        key={pic.id}
        className={`rounded-xl border p-2.5 transition ${
          isRecommended
            ? "pic-rec-card border-emerald-400 bg-gradient-to-br from-emerald-50 via-white to-teal-50"
            : "border-slate-200 bg-white hover:border-emerald-300"
        }`}
      >
        {isRecommended && (
          <div className="mb-1.5 flex items-center justify-between gap-1.5">
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-600 px-2 py-0.5 text-[10px] font-extrabold text-white shadow-xs">
              <Sparkles className="h-3 w-3 text-amber-200" />
              REKOMENDASI PIC {activeCabang}
            </span>
          </div>
        )}

        {/* Row 1: Name + WA Action */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="truncate text-xs font-extrabold text-slate-900">
                {displayName}
              </p>
              {pic.regions.slice(0, 2).map((reg) => (
                <span
                  key={reg}
                  className="inline-flex items-center gap-0.5 rounded bg-sky-100 px-1.5 py-0.5 text-[10px] font-bold text-sky-900"
                >
                  <MapPin className="h-2.5 w-2.5" />
                  {reg}
                </span>
              ))}
            </div>

            {/* Row 2: Phone */}
            <div className="mt-1 flex items-center gap-1.5 text-[11px] text-slate-600">
              <Phone className="h-3 w-3 shrink-0 text-emerald-600" />
              <span className="truncate font-mono font-bold text-slate-800">
                {pic.no_kantor?.trim() || "Nomor belum diisi"}
              </span>
              {pic.no_kantor?.trim() && (
                <button
                  type="button"
                  onClick={() => handleCopyPhone(pic.id, pic.no_kantor!.trim())}
                  className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                  title="Salin nomor"
                >
                  {copiedPhoneId === pic.id ? (
                    <Check className="h-3 w-3 text-emerald-600" />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                </button>
              )}
            </div>
          </div>

          <button
            type="button"
            disabled={!waDigits}
            onClick={() => handleClickWhatsApp(pic, false)}
            className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-extrabold text-white shadow-xs transition active:scale-95 disabled:cursor-not-allowed disabled:bg-slate-200 disabled:text-slate-400 ${
              isRecommended
                ? "bg-emerald-600 hover:bg-emerald-700"
                : "bg-[#107C41] hover:bg-emerald-800"
            }`}
            title={
              waDigits
                ? `Chat WhatsApp ke ${displayName}`
                : "Nomor WA belum tersedia"
            }
          >
            <MessageCircle className="h-3.5 w-3.5" />
            <span>WA</span>
          </button>
        </div>

        {/* Row 3: Branches handled */}
        <div className="mt-2 border-t border-slate-100 pt-1.5">
          <div className="flex flex-wrap items-center gap-1">
            <Building2 className="h-3 w-3 shrink-0 text-amber-600" />
            {pic.branches.length > 0 ? (
              <>
                {visibleBranches.map((br) => {
                  const isMatch = branchMatches(br.cabang, activeCabang);
                  return (
                    <span
                      key={`${br.cabang}-${br.region || ""}`}
                      className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                        isMatch
                          ? "bg-emerald-600 text-white"
                          : "bg-slate-100 text-slate-700"
                      }`}
                    >
                      {br.cabang}
                    </span>
                  );
                })}
                {remainingCount > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedBranchesPicIds((prev) => ({
                        ...prev,
                        [pic.id]: true,
                      }))
                    }
                    className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold text-slate-500 hover:bg-slate-200"
                  >
                    +{remainingCount}
                  </button>
                )}
                {isExpanded && pic.branches.length > maxBranches && (
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedBranchesPicIds((prev) => ({
                        ...prev,
                        [pic.id]: false,
                      }))
                    }
                    className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold text-slate-500 hover:bg-slate-200"
                  >
                    Ringkas
                  </button>
                )}
              </>
            ) : (
              <span className="text-[10px] italic text-slate-400">
                Belum ada cabang terdaftar
              </span>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div
      ref={wrapperRef}
      className="fixed right-4 bottom-4 z-40 flex flex-col items-end gap-2 sm:right-5 sm:bottom-5"
    >
      {/* Compact Floating Popover Card */}
      {isOpen && (
        <div className="pic-popover-enter flex max-h-[76vh] w-[min(calc(100vw-2rem),372px)] flex-col overflow-hidden rounded-2xl border border-emerald-200 bg-white shadow-2xl shadow-emerald-950/20">
          {/* Compact Header */}
          <div className="flex shrink-0 items-center justify-between gap-2 bg-gradient-to-r from-[#107C41] to-emerald-600 px-3.5 py-2.5 text-white">
            <div className="flex items-center gap-2">
              <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-white/15">
                <Headphones className="h-4 w-4" />
              </div>
              <div>
                <h3 className="text-xs font-extrabold leading-tight">
                  Kontak PIC HO
                </h3>
                <p className="text-[10px] text-emerald-100">
                  {pics.length} PIC aktif • klik WA langsung chat
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => void fetchPics(true)}
                disabled={refreshing}
                aria-label="Muat ulang kontak PIC"
                className="rounded-lg p-1.5 text-emerald-100 hover:bg-white/15 hover:text-white disabled:opacity-50"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`}
                />
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmTargetPic(null);
                  setIsOpen(false);
                }}
                aria-label="Tutup kontak PIC"
                className="rounded-lg p-1.5 text-emerald-100 hover:bg-white/15 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Inline WA Identity Confirmation Step (only when user clicks WA without full identity) */}
          {confirmTargetPic ? (
            <div className="space-y-3 overflow-y-auto p-3.5 text-xs">
              <div className="flex items-center justify-between">
                <p className="font-extrabold text-slate-900">
                  Chat WA ke{" "}
                  {confirmTargetPic.nama_panggilan || confirmTargetPic.nama}
                </p>
                <button
                  type="button"
                  onClick={() => setConfirmTargetPic(null)}
                  className="text-[11px] font-bold text-slate-500 hover:text-slate-800"
                >
                  Kembali
                </button>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="mb-1 block text-[10px] font-bold text-slate-500">
                    Jabatan
                  </label>
                  <div className="grid grid-cols-2 rounded-lg border border-slate-200 bg-slate-50 p-0.5">
                    {(["AC", "AM"] as const).map((r) => (
                      <button
                        key={r}
                        type="button"
                        onClick={() => updateConfirmField({ role: r })}
                        className={`rounded py-1 text-[11px] font-extrabold ${
                          confirmForm.role === r
                            ? "bg-emerald-600 text-white"
                            : "text-slate-600"
                        }`}
                      >
                        {r}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="col-span-2">
                  <label className="mb-1 block text-[10px] font-bold text-slate-500">
                    Nama AC / AM
                  </label>
                  <input
                    type="text"
                    value={confirmForm.supervisorName}
                    onChange={(e) => {
                      const val = e.target.value;
                      const match = supervisors.find(
                        (s) => s.nama.toUpperCase() === val.trim().toUpperCase()
                      );
                      updateConfirmField({
                        supervisorName: val,
                        ...(match
                          ? { role: match.role, cabang: match.cabang }
                          : {}),
                      });
                    }}
                    placeholder="Contoh: ABDUL MANAP"
                    className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-semibold outline-none focus:border-emerald-500"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-[10px] font-bold text-slate-500">
                    Cabang Anda
                  </label>
                  <select
                    value={confirmForm.cabang}
                    onChange={(e) =>
                      updateConfirmField({ cabang: e.target.value })
                    }
                    className="w-full rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-semibold outline-none focus:border-emerald-500"
                  >
                    <option value="">-- Pilih Cabang --</option>
                    {allBranchOptions.map((b) => (
                      <option key={b.cabang} value={b.cabang}>
                        {b.cabang}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-[10px] font-bold text-slate-500">
                    Region
                  </label>
                  <input
                    type="text"
                    value={confirmForm.region}
                    onChange={(e) =>
                      updateConfirmField({ region: e.target.value })
                    }
                    placeholder="Otomatis"
                    className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-semibold outline-none focus:border-emerald-500"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block text-[10px] font-bold text-slate-500">
                  Template Pesan WA
                </label>
                <textarea
                  rows={3}
                  value={confirmMsg}
                  onChange={(e) => setConfirmMsg(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 bg-slate-50 p-2 text-[11px] text-slate-800 outline-none focus:border-emerald-500 focus:bg-white"
                />
              </div>

              {confirmError && (
                <p className="rounded-lg bg-rose-50 px-2.5 py-1.5 text-[11px] font-semibold text-rose-700">
                  {confirmError}
                </p>
              )}

              <button
                type="button"
                onClick={handleSubmitConfirmWa}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-emerald-600 py-2 text-xs font-extrabold text-white hover:bg-emerald-700"
              >
                <Send className="h-3.5 w-3.5" />
                <span>Buka WhatsApp Sekarang</span>
              </button>
            </div>
          ) : (
            <div className="flex flex-1 flex-col overflow-hidden">
              {/* Compact Identity / Quick AC-AM Recommendation Detector */}
              <div className="shrink-0 space-y-2 border-b border-slate-100 bg-slate-50/80 px-3 py-2.5">
                {isIdentityReady ? (
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-2.5 py-1.5 text-[11px]">
                    <div className="flex min-w-0 items-center gap-1.5 text-emerald-950">
                      <UserCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                      <span className="truncate font-bold">
                        {effectiveSender.role} {effectiveSender.supervisorName} •{" "}
                        {activeCabang}
                      </span>
                    </div>
                    {!fixedIdentity && (
                      <button
                        type="button"
                        onClick={() =>
                          setDraftSender({
                            role: "AC",
                            supervisorName: "",
                            cabang: "",
                            region: "",
                          })
                        }
                        className="shrink-0 text-[10px] font-bold text-emerald-700 underline hover:text-emerald-900"
                      >
                        Ganti
                      </button>
                    )}
                  </div>
                ) : (
                  !fixedIdentity &&
                  supervisors.length > 0 && (
                    <div className="relative">
                      <Sparkles className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-emerald-600" />
                      <input
                        type="text"
                        value={quickAcQuery}
                        onChange={(e) => setQuickAcQuery(e.target.value)}
                        placeholder="Ketik nama AC/AM Anda (cth: ABDUL MANAP)..."
                        className="w-full rounded-lg border border-emerald-200 bg-white py-1.5 pr-7 pl-8 text-[11px] font-semibold text-slate-800 placeholder:text-slate-400 focus:border-emerald-500 focus:outline-none"
                      />
                      {quickAcQuery && (
                        <button
                          type="button"
                          onClick={() => setQuickAcQuery("")}
                          className="absolute top-1/2 right-2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      )}
                      {quickAcMatches.length > 0 && (
                        <div className="mt-1 max-h-36 space-y-1 overflow-y-auto rounded-lg border border-emerald-200 bg-white p-1 shadow-md">
                          {quickAcMatches.map((sup) => (
                            <button
                              key={`${sup.role}:${sup.cabang}:${sup.nama}`}
                              type="button"
                              onClick={() => handleSelectQuickSupervisor(sup)}
                              className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1 text-left text-[11px] hover:bg-emerald-50"
                            >
                              <span className="truncate font-bold text-slate-900">
                                {sup.role} {sup.nama}
                              </span>
                              <span className="shrink-0 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800">
                                {sup.cabang}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                )}

                {/* Mini PIC Search */}
                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Cari nama PIC, nomor, region, cabang..."
                    className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pr-7 pl-8 text-[11px] font-medium text-slate-800 placeholder:text-slate-400 focus:border-emerald-500 focus:outline-none"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery("")}
                      className="absolute top-1/2 right-2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>

              {/* Scrollable Compact PIC List */}
              <div className="flex-1 space-y-2 overflow-y-auto bg-slate-50/40 p-3">
                {loading ? (
                  <div className="space-y-2">
                    {[1, 2, 3].map((i) => (
                      <div
                        key={i}
                        className="h-20 animate-pulse rounded-xl bg-slate-100"
                      />
                    ))}
                  </div>
                ) : errorMsg ? (
                  <div className="flex items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700">
                    <span className="flex items-center gap-1.5">
                      <AlertCircle className="h-4 w-4 shrink-0" />
                      {errorMsg}
                    </span>
                    <button
                      type="button"
                      onClick={() => void fetchPics(true)}
                      className="rounded-lg bg-rose-600 px-2 py-1 text-[11px] font-bold text-white"
                    >
                      Ulangi
                    </button>
                  </div>
                ) : (
                  <>
                    {/* Highlighted Smart Recommendation Section */}
                    {!searchQuery && recommendedPics.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="px-0.5 text-[10px] font-extrabold uppercase tracking-wide text-emerald-700">
                          {effectiveSender.supervisorName
                            ? `Rekomendasi untuk ${effectiveSender.role} ${effectiveSender.supervisorName} (${activeCabang})`
                            : `Rekomendasi PIC untuk Cabang ${activeCabang}`}
                        </p>
                        {recommendedPics.map((pic) =>
                          renderCompactPicCard(pic, true)
                        )}
                      </div>
                    )}

                    {/* All Other PICs */}
                    {filteredOtherPics.length > 0 && (
                      <div className="space-y-1.5">
                        {!searchQuery && recommendedPics.length > 0 && (
                          <p className="px-0.5 pt-1 text-[10px] font-extrabold uppercase tracking-wide text-slate-400">
                            PIC HO Lainnya ({filteredOtherPics.length})
                          </p>
                        )}
                        {filteredOtherPics.map((pic) =>
                          renderCompactPicCard(
                            pic,
                            recommendedIdSet.has(pic.id)
                          )
                        )}
                      </div>
                    )}

                    {recommendedPics.length === 0 &&
                      filteredOtherPics.length === 0 && (
                        <p className="py-6 text-center text-xs text-slate-400">
                          Tidak ada PIC yang cocok dengan pencarian.
                        </p>
                      )}
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Floating Smart Recommendation Mini-Bubble beside/above FAB (hanya di layar >= sm agar tidak menutupi form HP) */}
      {showFloatingRecBubble && primaryRecommendation && (
        <div className="pic-rec-pop pic-rec-card hidden max-w-[270px] items-center gap-2 rounded-2xl border border-emerald-300 bg-white px-3 py-2 text-left shadow-xl sm:flex">
          <button
            type="button"
            onClick={() => setIsOpen(true)}
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
          >
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-emerald-100 text-emerald-700">
              <Sparkles className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <p className="truncate text-[10px] font-extrabold uppercase tracking-wide text-emerald-700">
                Rekomendasi PIC {activeCabang}
              </p>
              <p className="truncate text-xs font-extrabold text-slate-900">
                Hubungi{" "}
                {primaryRecommendation.nama_panggilan ||
                  primaryRecommendation.nama}
              </p>
            </div>
          </button>
          <button
            type="button"
            onClick={() => setDismissedBannerKey(bannerKey)}
            aria-label="Tutup rekomendasi"
            className="shrink-0 rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Compact Floating Action Button (FAB) */}
      <button
        type="button"
        onClick={() => setIsOpen((v) => !v)}
        aria-expanded={isOpen}
        aria-label="Buka Kontak PIC HO"
        title={
          primaryRecommendation
            ? `Kontak PIC HO • Rekomendasi: ${primaryRecommendation.nama_panggilan || primaryRecommendation.nama}`
            : "Kontak PIC HO (WhatsApp)"
        }
        className="group relative inline-flex h-12 items-center gap-2 rounded-full bg-gradient-to-br from-[#107C41] to-emerald-600 px-3.5 text-white shadow-lg shadow-emerald-900/30 ring-2 ring-white transition hover:scale-105 hover:from-emerald-700 hover:to-emerald-600 active:scale-95"
      >
        {/* Subtle pulse ring when a smart recommendation is ready */}
        {!isOpen && primaryRecommendation && (
          <span className="pointer-events-none absolute -inset-1 rounded-full border-2 border-emerald-400 opacity-75 animate-ping" />
        )}

        <div className="relative flex items-center justify-center">
          {isOpen ? (
            <X className="h-5 w-5" />
          ) : (
            <Headphones className="h-5 w-5" />
          )}
          {!isOpen && primaryRecommendation && (
            <span className="absolute -top-1.5 -right-1.5 flex h-3 w-3 items-center justify-center rounded-full bg-amber-400 ring-2 ring-emerald-700" />
          )}
        </div>
        <span className="text-xs font-extrabold tracking-tight">
          {isOpen ? "Tutup" : "PIC"}
        </span>
      </button>
    </div>
  );
}
