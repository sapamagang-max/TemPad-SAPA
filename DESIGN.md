# DESIGN.md — TemPad-SAPA (Portal Lapangan Toko, AC/AM & Korporat)

## 1. Identity & Personality
- **Product:** Portal pelaporan lapangan untuk Anak Toko (mobile-first), AC/AM (gaya spreadsheet cepat), dan pantauan wilayah korporat `@sat.co.id` (`/nasional/`, `/region/`, `/cabang/`).
- **Character:** Praktis seperti alat kerja lapangan + spreadsheet Excel yang responsif. Anak Toko harus bisa melapor dalam hitungan detik di HP; AC/AM harus bisa meninjau puluhan baris secara cepat tanpa lag visual.
- **Language & Tone:** Bahasa Indonesia lapangan yang langsung ke inti masalah, bebas jargon bertele-tele.

## 2. Color System
- **Canvas & Surfaces:**
  - Crisp Slate (`#F8FAFC`) untuk latar aplikasi yang bersih dan ringan di layar HP maupun laptop.
  - Pure White (`#FFFFFF`) untuk baris spreadsheet, kartu toko, dan gerbang akses.
- **Brand & Semantic Tokens:**
  - **Excel / TemPad Green (`#107C41`):** Identitas utama TemPad Sheet, status selesai/kirim, dan validasi sukses.
  - **Alfamart Blue (`#00529B`):** Identitas korporat (`@sat.co.id`), filter aktif, dan indikator Digital Store (DS).
  - **Alert Rose (`#E31E24` / `rose-600`):** `Day SLA (≥ 1 Hari)`, `REQ BATAL`, dan peringatan keterlambatan.
  - **Attention Amber (`#D97706` / `#FFD100`):** `REQ Order dari Anak Toko` (disematkan di paling atas daftar AC/AM) dan status menunggu tindak lanjut.

## 3. Structural & Mobile Ergonomics
- **Dual-Mode Density:**
  - **Mobile (`/toko` & mode HP AC/AM):** Kartu ringkas dengan target sentuh minimal `44px`, kontrol satu jempol, dan zero horizontal overflow.
  - **Desktop (`/ac-am` & `/nasional`, `/region`, `/cabang`):** Grid/tabel padat informasi dengan header lengket (*sticky*), badge status kontras tinggi, dan *breadcrumb* drill-down yang jelas.
- **No Generic AI Decor:** Hindari dekorasi mengambang, teks pemasaran yang tidak perlu, atau animasi berat yang memperlambat perangkat toko ber-RAM kecil.

## 4. Typography & Data Density
- **Tabular Monospace:** Seluruh kode toko, nomor shipment (`S-YYMMDD-...`), dan durasi sesi wajib memakai `font-mono tabular-nums`.
- **Clarity Over Cleverness:** Setiap badge (`⚠️ X Hari`, `REQ BATAL`, `Sudah Dihubungi`) harus langsung terbaca maknanya tanpa perlu hover/tooltip tersembunyi.
