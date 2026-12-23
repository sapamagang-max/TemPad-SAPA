"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertCircle,
  ArrowLeft,
  Building2,
  CheckCircle2,
  Loader2,
  Lock,
  LogOut,
  Mail,
  ShieldCheck,
} from "lucide-react";

export interface CorpUser {
  email: string;
  name: string;
  domain: string;
  picture?: string | null;
  isDevMode?: boolean;
}

interface CorpAuthStatus {
  authenticated: boolean;
  user: CorpUser | null;
  googleClientId: string | null;
  allowedDomains: string[];
  devModeAvailable: boolean;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        id?: {
          initialize: (opts: {
            client_id: string;
            callback: (resp: { credential?: string; select_by?: string }) => void;
            hosted_domain?: string;
            auto_select?: boolean;
            cancel_on_tap_outside?: boolean;
            itp_support?: boolean;
            use_fedcm_for_prompt?: boolean;
            context?: "signin" | "signup" | "use";
          }) => void;
          prompt: (
            cb?: (notification: {
              isNotDisplayed?: () => boolean;
              isSkippedMoment?: () => boolean;
              isDismissedMoment?: () => boolean;
            }) => void
          ) => void;
          disableAutoSelect?: () => void;
          renderButton: (
            el: HTMLElement,
            opts: Record<string, unknown>
          ) => void;
        };
      };
    };
  }
}

interface CorpDomainGateProps {
  children: (ctx: { user: CorpUser; onLogout: () => Promise<void> }) => React.ReactNode;
}

export function CorpDomainGate({ children }: CorpDomainGateProps) {
  const [status, setStatus] = useState<CorpAuthStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [autoDetecting, setAutoDetecting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [devEmail, setDevEmail] = useState("danang.a.rianto@sat.co.id");
  const googleBtnRef = useRef<HTMLDivElement>(null);

  const checkAuth = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/corp-auth/me", { cache: "no-store" });
      const data = await res.json();
      setStatus({
        authenticated: Boolean(data.authenticated && data.user),
        user: (data.user as CorpUser) ?? null,
        googleClientId: (data.googleClientId as string | null) ?? null,
        allowedDomains: Array.isArray(data.allowedDomains)
          ? (data.allowedDomains as string[])
          : ["sat.co.id"],
        devModeAvailable: Boolean(data.devModeAvailable),
      });
    } catch {
      setErrorMsg("Tidak dapat terhubung ke server verifikasi akun perusahaan.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void checkAuth();
  }, [checkAuth]);

  const submitGoogleToken = useCallback(async (idToken: string) => {
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/corp-auth/google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setErrorMsg(
          data.error ||
            "Email Google Anda tidak memiliki izin membuka portal korporat ini."
        );
        return;
      }
      setStatus((prev) => ({
        authenticated: true,
        user: data.user as CorpUser,
        googleClientId: prev?.googleClientId ?? null,
        allowedDomains: prev?.allowedDomains ?? ["sat.co.id"],
        devModeAvailable: prev?.devModeAvailable ?? false,
      }));
    } catch {
      setErrorMsg("Gagal memverifikasi akun Google. Periksa koneksi Anda.");
    } finally {
      setSubmitting(false);
    }
  }, []);

  // Load Google Identity Services + aktifkan Google One Tap Auto-Select & FedCM
  // agar profil Chrome @sat.co.id langsung terdeteksi otomatis (0-klik pada kunjungan ulang & 1-klik pertama kali)
  useEffect(() => {
    if (!status || status.authenticated || !status.googleClientId) return;
    const clientId = status.googleClientId;
    const primaryDomain = status.allowedDomains[0] || "sat.co.id";
    let cancelled = false;

    const initAndPromptGoogle = () => {
      if (cancelled || !window.google?.accounts?.id) return;
      setAutoDetecting(true);

      window.google.accounts.id.initialize({
        client_id: clientId,
        hosted_domain: primaryDomain,
        auto_select: true,
        cancel_on_tap_outside: false,
        itp_support: true,
        use_fedcm_for_prompt: true,
        context: "use",
        callback: (resp) => {
          if (resp.credential) {
            void submitGoogleToken(resp.credential);
          }
        },
      });

      if (googleBtnRef.current) {
        googleBtnRef.current.innerHTML = "";
        window.google.accounts.id.renderButton(googleBtnRef.current, {
          theme: "filled_blue",
          size: "large",
          shape: "pill",
          text: "continue_with",
          width: 320,
        });
      }

      // Langsung deteksi akun Chrome @sat.co.id lewat Google One Tap / FedCM
      try {
        window.google.accounts.id.prompt((notification) => {
          if (cancelled) return;
          if (
            notification.isNotDisplayed?.() ||
            notification.isSkippedMoment?.() ||
            notification.isDismissedMoment?.()
          ) {
            setAutoDetecting(false);
          }
        });
      } catch {
        setAutoDetecting(false);
      }

      // Safety fallback agar spinner auto-detect tidak menggantung lebih dari 3 detik
      window.setTimeout(() => {
        if (!cancelled) setAutoDetecting(false);
      }, 3000);
    };

    if (window.google?.accounts?.id) {
      initAndPromptGoogle();
      return () => {
        cancelled = true;
      };
    }

    const existing = document.querySelector<HTMLScriptElement>(
      'script[src="https://accounts.google.com/gsi/client"]'
    );
    if (existing) {
      existing.addEventListener("load", initAndPromptGoogle, { once: true });
      return () => {
        cancelled = true;
      };
    }

    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    script.defer = true;
    script.onload = initAndPromptGoogle;
    document.head.appendChild(script);

    return () => {
      cancelled = true;
    };
  }, [status, submitGoogleToken]);

  async function handleDevSubmit(emailValue: string) {
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/corp-auth/google", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ devEmail: emailValue }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setErrorMsg(
          data.error ||
            "Akses ditolak. Gunakan email perusahaan (@sat.co.id)."
        );
        return;
      }
      setStatus((prev) => ({
        authenticated: true,
        user: data.user as CorpUser,
        googleClientId: prev?.googleClientId ?? null,
        allowedDomains: prev?.allowedDomains ?? ["sat.co.id"],
        devModeAvailable: prev?.devModeAvailable ?? false,
      }));
    } catch {
      setErrorMsg("Gagal menghubungi server lokal.");
    } finally {
      setSubmitting(false);
    }
  }

  const handleLogout = useCallback(async () => {
    try {
      window.google?.accounts?.id?.disableAutoSelect?.();
    } catch {
      // ignore
    }
    await fetch("/api/corp-auth/logout", { method: "POST" }).catch(() => {});
    setStatus((prev) =>
      prev ? { ...prev, authenticated: false, user: null } : null
    );
  }, []);

  if (loading) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-slate-50 px-4">
        <div className="flex items-center gap-2.5 rounded-2xl border border-slate-200 bg-white px-5 py-4 text-sm font-bold text-slate-600 shadow-sm">
          <Loader2 className="h-4 w-4 animate-spin text-[#00529B]" />
          Memeriksa sesi akun perusahaan (@sat.co.id)...
        </div>
      </div>
    );
  }

  if (status?.authenticated && status.user) {
    return <>{children({ user: status.user, onLogout: handleLogout })}</>;
  }

  const domainText = (status?.allowedDomains ?? ["sat.co.id"])
    .map((d) => `@${d}`)
    .join(" / ");

  return (
    <div className="flex min-h-dvh flex-col bg-gradient-to-b from-slate-50 via-white to-blue-50/50">
      <div className="h-1.5 w-full bg-gradient-to-r from-[#00529B] via-[#107C41] to-[#FFD100]" />

      <div className="flex flex-1 items-center justify-center px-4 py-10">
        <div className="w-full max-w-md space-y-5">
          <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-md">
            <div className="flex items-center gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-[#00529B] text-white shadow-sm">
                <Lock className="h-5 w-5" />
              </div>
              <div>
                <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2 py-0.5 text-[10.5px] font-extrabold text-[#00529B]">
                  <Building2 className="h-3 w-3" />
                  Akses Internal Perusahaan
                </span>
                <h1 className="mt-0.5 text-base font-black text-slate-900">
                  TemPad-SAPA Nasional / Region / Cabang
                </h1>
              </div>
            </div>

            <p className="mt-3 text-xs leading-relaxed font-medium text-slate-600">
              Halaman pantauan lintas wilayah ini dilindungi khusus untuk akun Google Workspace perusahaan{" "}
              <strong className="font-black text-[#00529B]">{domainText}</strong>{" "}
              (seperti file Google Sheet internal perusahaan). Akun email pribadi seperti{" "}
              <code className="rounded bg-slate-100 px-1 py-0.5 text-[11px]">@gmail.com</code>{" "}
              otomatis ditolak oleh server.
            </p>

            {errorMsg && (
              <div className="mt-4 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs font-bold text-rose-800">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
                <span>{errorMsg}</span>
              </div>
            )}

            {/* Mode Google OAuth Resmi + Auto-Detect Chrome One Tap */}
            {status?.googleClientId ? (
              <div className="mt-5 flex flex-col items-center gap-3">
                {autoDetecting && !submitting && (
                  <div className="flex w-full items-center justify-center gap-2 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-bold text-[#00529B]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Mendeteksi akun Chrome {domainText} Anda...</span>
                  </div>
                )}
                <div ref={googleBtnRef} className="flex justify-center" />
                {submitting && (
                  <p className="flex items-center gap-1.5 text-xs font-bold text-[#00529B]">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    Memverifikasi domain akun Google Anda...
                  </p>
                )}
                <p className="text-center text-[11px] font-medium text-slate-400">
                  Cukup verifikasi 1x di profil Chrome {domainText} — kunjungan berikutnya otomatis terbuka selama 30 hari tanpa login ulang.
                </p>
              </div>
            ) : status?.devModeAvailable ? (
              /* Mode Simulasi Testing KHUSUS Localhost (mati otomatis di Railway/Produksi) */
              <div className="mt-5 space-y-3 rounded-xl border-2 border-dashed border-amber-400 bg-amber-50/70 p-4">
                <div className="flex items-center gap-1.5 text-xs font-black text-amber-950">
                  <ShieldCheck className="h-4 w-4 text-amber-700" />
                  <span>Mode Simulasi Testing Lokal (Localhost Only)</span>
                </div>
                <p className="text-[11px] font-medium text-amber-900/90">
                  Karena <code className="font-mono">GOOGLE_OAUTH_CLIENT_ID</code> belum diisi di lokal, Anda bisa menguji aturan validasi domain backend (<code className="font-mono">@sat.co.id</code> lolos vs <code className="font-mono">@gmail.com</code> ditolak 403):
                </p>

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleDevSubmit(devEmail);
                  }}
                  className="space-y-2"
                >
                  <div className="relative">
                    <Mail className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                    <input
                      type="email"
                      required
                      value={devEmail}
                      onChange={(e) => setDevEmail(e.target.value)}
                      placeholder="nama@sat.co.id"
                      className="h-10 w-full rounded-xl border border-slate-300 bg-white pl-9 pr-3 text-xs font-bold text-slate-900 focus:border-[#00529B] focus:outline-none"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={submitting}
                    className="inline-flex h-10 w-full cursor-pointer items-center justify-center gap-2 rounded-xl bg-[#00529B] px-4 text-xs font-black text-white hover:bg-[#003F7A] disabled:opacity-60"
                  >
                    {submitting ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <CheckCircle2 className="h-3.5 w-3.5" />
                    )}
                    <span>Masuk dengan Email Ini</span>
                  </button>
                </form>

                <div className="grid grid-cols-2 gap-2 pt-1">
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      setDevEmail("danang.a.rianto@sat.co.id");
                      void handleDevSubmit("danang.a.rianto@sat.co.id");
                    }}
                    className="cursor-pointer rounded-lg border border-emerald-300 bg-emerald-50 px-2 py-1.5 text-[11px] font-extrabold text-emerald-800 hover:bg-emerald-100"
                  >
                    Tes @sat.co.id (Lolos)
                  </button>
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={() => {
                      setDevEmail("sapamagang@gmail.com");
                      void handleDevSubmit("sapamagang@gmail.com");
                    }}
                    className="cursor-pointer rounded-lg border border-rose-300 bg-rose-50 px-2 py-1.5 text-[11px] font-extrabold text-rose-800 hover:bg-rose-100"
                  >
                    Tes @gmail.com (Ditolak)
                  </button>
                </div>
              </div>
            ) : (
              <div className="mt-5 rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs font-semibold text-amber-900">
                Konfigurasi <code className="font-mono font-bold">GOOGLE_OAUTH_CLIENT_ID</code> belum dipasang di server produksi. Hubungi tim IT HO untuk mengisi OAuth Client ID Google Workspace.
              </div>
            )}

            <div className="mt-5 border-t border-slate-100 pt-3 text-center">
              <Link
                href="/"
                className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-500 hover:text-[#00529B]"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                Kembali ke Portal Toko / AC / AM
              </Link>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function CorpTopHeader({
  user,
  onLogout,
  title,
  subtitle,
}: {
  user: CorpUser;
  onLogout: () => Promise<void>;
  title: string;
  subtitle: string;
}) {
  return (
    <>
      <div className="h-1 w-full bg-gradient-to-r from-[#00529B] via-[#107C41] to-[#FFD100]" />
      <header className="sticky top-0 z-20 border-b border-slate-200 bg-white/95 backdrop-blur-md">
        <div className="flex w-full flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6 lg:px-8">
          <div className="flex min-w-0 items-center gap-3">
            <Link
              href="/nasional/"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[#00529B] text-white shadow-sm"
            >
              <Building2 className="h-4.5 w-4.5" />
            </Link>
            <div className="min-w-0">
              <h1 className="truncate text-sm font-black tracking-tight text-slate-900 sm:text-base">
                {title}
              </h1>
              <p className="truncate text-[11px] font-semibold text-slate-500">
                {subtitle}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div className="hidden items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-[11px] font-extrabold text-emerald-800 sm:inline-flex">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
              <span>{user.email}</span>
              {user.isDevMode && (
                <span className="rounded bg-amber-200 px-1 text-[9.5px] font-black text-amber-950">
                  DEV
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => void onLogout()}
              className="inline-flex cursor-pointer items-center gap-1 rounded-xl border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700"
            >
              <LogOut className="h-3.5 w-3.5" />
              <span>Keluar</span>
            </button>
          </div>
        </div>
      </header>
    </>
  );
}
