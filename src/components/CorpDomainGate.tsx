"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  AlertCircle,
  ArrowLeft,
  Building2,
  CheckCircle2,
  Layers,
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
  children: (ctx: {
    user: CorpUser;
    onLogout: () => Promise<void>;
  }) => React.ReactNode;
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

  // Google Identity Services + One Tap Auto-Select & FedCM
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
          shape: "rectangular",
          text: "continue_with",
          width: 320,
        });
      }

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
          data.error || "Akses ditolak. Gunakan email perusahaan (@sat.co.id)."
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
      <div className="flex min-h-dvh items-center justify-center bg-[#F8FAFC] px-4">
        <div className="flex items-center gap-3 rounded-xl border border-slate-200 bg-white px-5 py-4 text-sm font-bold text-slate-700">
          <Loader2 className="h-4 w-4 animate-spin text-[#00529B]" />
          <span>Memeriksa sesi akun perusahaan (@sat.co.id)...</span>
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
    <div className="flex min-h-dvh flex-col bg-[#F8FAFC] lg:grid lg:grid-cols-12">
      {/* Desktop Left Brand Column (Matte Navy — solid corporate authority) */}
      <aside className="hidden flex-col justify-between bg-[#003A70] p-10 text-white lg:col-span-5 lg:flex">
        <div>
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-[#FFD100] text-[#003A70]">
              <Layers className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <p className="text-sm font-extrabold tracking-tight text-white">
                TemPad-SAPA Korporat
              </p>
              <p className="text-xs font-medium text-blue-200">
                Pantauan Operasional Lintas Wilayah
              </p>
            </div>
          </div>

          <h1 className="mt-10 text-3xl leading-tight font-extrabold tracking-tight text-white">
            Pantau Pendingan Nasional hingga Level Toko dalam Satu Layar
          </h1>
          <p className="mt-4 text-sm leading-relaxed text-blue-100">
            Akses khusus manajemen dan supervisi perusahaan untuk menelusuri
            beban order DS &amp; Reguler, peringatan Day SLA lintas hari, serta
            kepatuhan buka TemPad setiap Area Coordinator secara real-time.
          </p>

          <dl className="mt-8 space-y-4 border-t border-white/15 pt-6 text-xs">
            <div className="flex items-start gap-3">
              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded bg-white/15 font-mono font-bold text-[#FFD100]">
                1
              </span>
              <div>
                <dt className="font-bold text-white">Hierarki 4 Tingkat</dt>
                <dd className="text-blue-200">
                  Nasional → Region → Cabang → AC &amp; Rincian Toko (Read-Only).
                </dd>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded bg-white/15 font-mono font-bold text-[#FFD100]">
                2
              </span>
              <div>
                <dt className="font-bold text-white">Kunci Domain {domainText}</dt>
                <dd className="text-blue-200">
                  Akun email pribadi di luar domain perusahaan otomatis ditolak server.
                </dd>
              </div>
            </div>
          </dl>
        </div>

        <p className="text-xs font-medium text-blue-200/80">
          Alfamart × AlfaGift • Sistem Monitoring SAPA HO
        </p>
      </aside>

      {/* Right / Mobile Sign-In Workspace */}
      <main className="flex flex-1 flex-col items-center justify-center px-4 py-8 lg:col-span-7 lg:px-12">
        <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[#00529B] text-white">
              <Lock className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <span className="inline-flex items-center gap-1 text-[11px] font-extrabold tracking-wide uppercase text-[#00529B]">
                <Building2 className="h-3.5 w-3.5" aria-hidden="true" />
                Akses Internal {domainText}
              </span>
              <h2 className="text-lg font-extrabold tracking-tight text-slate-900">
                Verifikasi Akun Perusahaan
              </h2>
            </div>
          </div>

          <p className="mt-3 text-xs leading-relaxed text-slate-600">
            Masuk menggunakan akun Google Workspace{" "}
            <strong className="font-bold text-slate-900">{domainText}</strong>.
            Cukup 1 kali verifikasi pada browser ini, kunjungan berikutnya
            langsung terbuka otomatis selama 30 hari.
          </p>

          {errorMsg && (
            <div
              role="alert"
              className="mt-4 flex items-start gap-2.5 rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs font-semibold text-rose-800"
            >
              <AlertCircle
                className="mt-0.5 h-4 w-4 shrink-0 text-rose-700"
                aria-hidden="true"
              />
              <span>{errorMsg}</span>
            </div>
          )}

          {status?.googleClientId ? (
            <div className="mt-6 flex flex-col items-center gap-3">
              {autoDetecting && !submitting && (
                <div className="flex w-full items-center justify-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-bold text-[#00529B]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>Mendeteksi akun Chrome {domainText}...</span>
                </div>
              )}
              <div ref={googleBtnRef} className="flex min-h-[44px] justify-center" />
              {submitting && (
                <p className="flex items-center gap-1.5 text-xs font-bold text-[#00529B]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>Memverifikasi domain akun Google Anda...</span>
                </p>
              )}
            </div>
          ) : status?.devModeAvailable ? (
            <div className="mt-5 space-y-3 rounded-lg border border-amber-300 bg-amber-50/70 p-4">
              <div className="flex items-center gap-1.5 text-xs font-extrabold text-amber-950">
                <ShieldCheck className="h-4 w-4 text-amber-700" />
                <span>Simulasi Uji Domain (Localhost)</span>
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleDevSubmit(devEmail);
                }}
                className="space-y-2.5"
              >
                <div className="relative">
                  <Mail className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                  <input
                    type="email"
                    required
                    value={devEmail}
                    onChange={(e) => setDevEmail(e.target.value)}
                    placeholder="nama@sat.co.id"
                    className="h-11 w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 text-sm font-semibold text-slate-900 focus-visible:outline-2 focus-visible:outline-[#00529B]"
                  />
                </div>
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-lg bg-[#00529B] px-4 text-sm font-bold text-white hover:bg-[#003F7A] disabled:opacity-60"
                >
                  {submitting ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <CheckCircle2 className="h-4 w-4" />
                  )}
                  <span>Masuk dengan Email Ini</span>
                </button>
              </form>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => {
                    setDevEmail("danang.a.rianto@sat.co.id");
                    void handleDevSubmit("danang.a.rianto@sat.co.id");
                  }}
                  className="h-10 cursor-pointer rounded-lg border border-emerald-300 bg-emerald-50 px-2 text-xs font-bold text-emerald-900 hover:bg-emerald-100"
                >
                  Uji @sat.co.id
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => {
                    setDevEmail("sapamagang@gmail.com");
                    void handleDevSubmit("sapamagang@gmail.com");
                  }}
                  className="h-10 cursor-pointer rounded-lg border border-rose-300 bg-rose-50 px-2 text-xs font-bold text-rose-900 hover:bg-rose-100"
                >
                  Uji @gmail.com
                </button>
              </div>
            </div>
          ) : (
            <div className="mt-5 rounded-lg border border-amber-200 bg-amber-50 p-3.5 text-xs font-semibold text-amber-900">
              Konfigurasi <code className="font-mono font-bold">GOOGLE_OAUTH_CLIENT_ID</code> belum aktif di server. Hubungi tim IT HO.
            </div>
          )}

          <div className="mt-6 border-t border-slate-100 pt-4 text-center">
            <Link
              href="/"
              className="inline-flex min-h-[44px] items-center gap-1.5 px-3 text-xs font-bold text-slate-600 hover:text-[#00529B]"
            >
              <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Kembali ke Portal Toko &amp; AC/AM</span>
            </Link>
          </div>
        </div>
      </main>
    </div>
  );
}

export function CorpUserBadge({
  user,
  onLogout,
  compact = false,
}: {
  user: CorpUser;
  onLogout: () => Promise<void>;
  compact?: boolean;
}) {
  if (compact) {
    return (
      <button
        type="button"
        onClick={() => void onLogout()}
        title={`Keluar (${user.email})`}
        className="inline-flex h-10 cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-bold text-slate-700 hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700"
      >
        <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
        <span>Keluar</span>
      </button>
    );
  }

  return (
    <div className="space-y-2.5 rounded-lg border border-slate-200 bg-slate-50 p-3">
      <div className="flex items-center gap-2">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-[#00529B] text-xs font-extrabold text-white">
          {(user.name || user.email).slice(0, 2).toUpperCase()}
        </div>
        <div className="min-w-0">
          <p className="truncate text-xs font-bold text-slate-900">
            {user.name}
          </p>
          <p className="truncate text-[11px] font-medium text-slate-600">
            {user.email}
          </p>
        </div>
      </div>
      <button
        type="button"
        onClick={() => void onLogout()}
        className="flex h-9 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-slate-300 bg-white text-xs font-bold text-slate-700 transition hover:border-rose-300 hover:bg-rose-50 hover:text-rose-700"
      >
        <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
        <span>Keluar Sesi Korporat</span>
      </button>
    </div>
  );
}
