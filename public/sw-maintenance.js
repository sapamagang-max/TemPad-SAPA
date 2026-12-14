// Service Worker khusus fallback navigasi saat server Railway TemPad-SAPA sedang restart / pembaruan sistem.
// TIDAK menyimpan cache API, aset JS/CSS, atau data form agar selalu fresh & aman.

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function buildMaintenanceHtml() {
  return `<!doctype html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Website Sedang Dalam Pembaruan | TemPad-SAPA</title>
  <style>
    @property --arc-start { syntax: "<angle>"; inherits: false; initial-value: 0deg; }
    @property --arc-end { syntax: "<angle>"; inherits: false; initial-value: 0deg; }
    @property --maint-dash { syntax: "*"; inherits: false; initial-value: , maint-dash 2.4s ease-in-out infinite; }

    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      color: #0F172A;
      background-color: #F8FAFC;
      background-image:
        radial-gradient(640px 360px at 15% 10%, rgba(16, 124, 65, 0.10), transparent 65%),
        radial-gradient(560px 340px at 88% 90%, rgba(0, 82, 155, 0.08), transparent 65%),
        radial-gradient(480px 300px at 80% 15%, rgba(255, 209, 0, 0.10), transparent 65%);
      font-family: "Inter", "Segoe UI", system-ui, -apple-system, BlinkMacSystemFont, Roboto, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .card {
      width: 100%;
      max-width: 440px;
      background: rgba(255, 255, 255, 0.96);
      border: 1px solid #E2E8F0;
      border-radius: 24px;
      box-shadow: 0 24px 60px -15px rgba(15, 23, 42, 0.14), 0 4px 16px -4px rgba(15, 23, 42, 0.06);
      overflow: hidden;
      animation: card-enter 420ms cubic-bezier(0.16, 1, 0.3, 1);
    }
    .accent-bar {
      height: 4px;
      width: 100%;
      background: linear-gradient(90deg, #107C41 0%, #00529B 55%, #FFD100 100%);
    }
    .content {
      padding: 32px 26px 26px;
      text-align: center;
    }
    .orb-wrap {
      position: relative;
      width: 84px;
      height: 84px;
      margin: 0 auto 20px;
      display: grid;
      place-items: center;
    }
    .orb-aura {
      position: absolute;
      inset: 4px;
      border-radius: 999px;
      background: radial-gradient(circle, rgba(16, 124, 65, 0.18) 0%, rgba(16, 124, 65, 0) 70%);
      animation: aura-breathe 2.8s ease-in-out infinite;
    }
    .orb-core {
      position: relative;
      width: 56px;
      height: 56px;
      border-radius: 999px;
      background: #FFFFFF;
      border: 1px solid #E2E8F0;
      box-shadow: 0 8px 20px -6px rgba(16, 124, 65, 0.25);
      display: grid;
      place-items: center;
      z-index: 2;
    }
    .orb-core svg {
      width: 24px;
      height: 24px;
      color: #107C41;
      animation: gentle-float 3s ease-in-out infinite;
    }
    progress.maint-ring:indeterminate {
      position: absolute;
      inset: 0;
      width: 84px;
      height: 84px;
      border-radius: 50%;
      appearance: none;
      --_from: calc(90deg + var(--arc-start, 0deg));
      --_to: calc(90deg + var(--arc-end, 158deg));
      --thickness: 4px;
      background: conic-gradient(from var(--_from), #107C41 calc(var(--_to) - var(--_from)), transparent 0) #E2E8F0;
      animation: ring-spin 1.4s linear infinite var(--maint-dash, );
    }
    @supports (background-clip: border-area) {
      progress.maint-ring:indeterminate {
        background-clip: border-area;
        border: var(--thickness) solid transparent;
        background-origin: border-box;
      }
    }
    @supports not (background-clip: border-area) {
      progress.maint-ring:indeterminate {
        mask-image: radial-gradient(farthest-side, transparent calc(100% - var(--thickness)), #000 calc(100% - var(--thickness)));
        border: 0;
      }
    }
    progress.maint-ring:indeterminate::-webkit-progress-bar,
    progress.maint-ring:indeterminate::-webkit-progress-value,
    progress.maint-ring:indeterminate::-moz-progress-bar {
      display: none;
      background: none;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 5px 12px;
      border-radius: 999px;
      background: #ECFDF5;
      border: 1px solid #A7F3D0;
      color: #0B5A30;
      font-size: 11.5px;
      font-weight: 700;
      letter-spacing: 0.02em;
    }
    .pill-dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: #107C41;
      animation: dot-pulse 1.8s ease-in-out infinite;
    }
    h1 {
      margin: 14px 0 8px;
      font-size: 20px;
      font-weight: 800;
      letter-spacing: -0.02em;
      line-height: 1.3;
      color: #0F172A;
    }
    .subtitle {
      margin: 0 auto 18px;
      max-width: 34ch;
      font-size: 13.5px;
      line-height: 1.6;
      color: #475569;
    }
    .progress-track {
      position: relative;
      height: 4px;
      width: 100%;
      border-radius: 999px;
      background: #F1F5F9;
      overflow: hidden;
      margin-bottom: 10px;
    }
    .progress-sweep {
      position: absolute;
      inset: 0 auto 0 0;
      width: 42%;
      border-radius: 999px;
      background: linear-gradient(90deg, #107C41, #34D399, #107C41);
      animation: sweep-slide 1.7s cubic-bezier(0.45, 0, 0.55, 1) infinite;
    }
    .poll-text {
      margin: 0 0 20px;
      font-size: 12px;
      font-weight: 600;
      color: #64748B;
    }
    .feedback-box {
      border-radius: 14px;
      border: 1px solid #E2E8F0;
      background: #F8FAFC;
      padding: 12px 14px;
      margin-bottom: 18px;
      font-size: 12.5px;
      line-height: 1.5;
      color: #334155;
    }
    .feedback-box strong {
      color: #0F172A;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 13px;
    }
    .actions {
      display: grid;
      grid-template-columns: 1fr;
      gap: 9px;
    }
    @media (min-width: 420px) {
      .actions { grid-template-columns: 1fr 1fr; }
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 7px;
      height: 44px;
      padding: 0 14px;
      border-radius: 12px;
      border: 1px solid transparent;
      font-size: 12.5px;
      font-weight: 700;
      text-decoration: none;
      cursor: pointer;
      transition: background-color 150ms ease, transform 150ms ease;
    }
    .btn:active { transform: scale(0.98); }
    .btn-primary {
      background: #00529B;
      color: #FFFFFF;
    }
    .btn-primary:hover { background: #003F7A; }
    .btn-wa {
      background: #128C7E;
      color: #FFFFFF;
    }
    .btn-wa:hover { background: #0D7064; }

    @keyframes card-enter {
      from { opacity: 0; transform: translateY(10px) scale(0.985); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    @keyframes aura-breathe {
      0%, 100% { transform: scale(0.95); opacity: 0.7; }
      50% { transform: scale(1.12); opacity: 1; }
    }
    @keyframes gentle-float {
      0%, 100% { transform: translateY(0); }
      50% { transform: translateY(-2.5px); }
    }
    @keyframes dot-pulse {
      0%, 100% { transform: scale(0.9); opacity: 0.55; }
      50% { transform: scale(1.25); opacity: 1; }
    }
    @keyframes sweep-slide {
      0% { transform: translateX(-110%); }
      100% { transform: translateX(260%); }
    }
    @keyframes ring-spin {
      to { rotate: 1turn; }
    }
    @keyframes maint-dash {
      from { --arc-start: 0deg; --arc-end: 8deg; }
      50% { --arc-start: 100deg; --arc-end: 345deg; }
      to { --arc-start: 360deg; --arc-end: 368deg; }
    }
    @media (prefers-reduced-motion: reduce) {
      .card, .orb-aura, .orb-core svg, .pill-dot, .progress-sweep { animation: none; }
      progress.maint-ring:indeterminate {
        animation-duration: 6s;
        --maint-dash: ;
        --arc-end: 158deg;
      }
    }
  </style>
</head>
<body>
  <main class="card">
    <div class="accent-bar"></div>
    <div class="content">
      <div class="orb-wrap">
        <div class="orb-aura"></div>
        <progress aria-label="Menghubungkan ulang ke server" class="maint-ring"></progress>
        <div class="orb-core" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
            <path d="M3 3v5h5" />
            <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
            <path d="M16 16h5v5" />
          </svg>
        </div>
      </div>

      <span class="pill">
        <span class="pill-dot" aria-hidden="true"></span>
        <span>Pembaruan Sistem Berjalan</span>
      </span>

      <h1>Website Sedang Dalam Pembaruan</h1>
      <p class="subtitle">
        Mohon tunggu sebentar, kami sedang menyiapkan pembaruan sistem untuk kenyamanan Anda. Halaman ini akan terhubung kembali secara otomatis.
      </p>

      <div class="progress-track" aria-hidden="true">
        <div class="progress-sweep"></div>
      </div>
      <p class="poll-text" id="poll-status">Menghubungkan kembali secara otomatis...</p>

      <div class="feedback-box">
        Ada saran untuk perbaikan website atau kendala? Hubungi tim HO melalui WhatsApp <strong>+62 821-3021-9577</strong>
      </div>

      <div class="actions">
        <button type="button" class="btn btn-primary" onclick="checkNow(true)">Cek &amp; Muat Ulang</button>
        <a
          class="btn btn-wa"
          href="https://wa.me/6282130219577?text=Halo%20Tim%20HO%20SAPA%2C%20saya%20ingin%20menyampaikan%20saran%2Fkendala%20perbaikan%20website%20TemPad-SAPA%3A%20"
          target="_blank"
          rel="noopener noreferrer"
        >Chat HO (+62 821-3021-9577)</a>
      </div>
    </div>
  </main>
  <script>
    var statusEl = document.getElementById("poll-status");
    function checkNow(manual) {
      if (manual && statusEl) {
        statusEl.textContent = "Memeriksa koneksi ke server...";
      }
      fetch("/api/health?_t=" + Date.now(), { cache: "no-store" })
        .then(function (r) {
          if (r && r.ok) {
            if (statusEl) statusEl.textContent = "Terhubung kembali! Membuka halaman...";
            window.location.reload();
          } else if (statusEl) {
            statusEl.textContent = "Pembaruan masih berlangsung, mohon tunggu sebentar...";
          }
        })
        .catch(function () {
          if (statusEl) {
            statusEl.textContent = "Pembaruan masih berlangsung, mohon tunggu sebentar...";
          }
        });
    }
    setInterval(function () { checkNow(false); }, 3500);
  </script>
</body>
</html>`;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || req.mode !== "navigate") {
    return;
  }

  event.respondWith(
    (async () => {
      try {
        const res = await fetch(req);
        if (
          res &&
          res.type !== "opaqueredirect" &&
          (res.status === 502 || res.status === 503 || res.status === 504)
        ) {
          return new Response(buildMaintenanceHtml(), {
            status: 503,
            statusText: "Service Updating",
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
              "Retry-After": "10",
            },
          });
        }
        return res;
      } catch {
        return new Response(buildMaintenanceHtml(), {
          status: 503,
          statusText: "Service Updating",
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "Retry-After": "10",
          },
        });
      }
    })()
  );
});
