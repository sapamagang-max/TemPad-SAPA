# Product Requirements Document (PRD) — **TemPad-SAPA**
**Portal Konfirmasi & Tindak Lanjut Pendingan SAPA (Toko, AC & AM)**  
*Terintegrasi Real-Time dengan Database Bersama **SistemSAPA (HO SAPA Monitoring)***

---

> [!IMPORTANT]
> **Prinsip Utama Dokumen Ini**  
> `TemPad-SAPA` **BUKAN** aplikasi terpisah dengan database sendiri. Website ini menggunakan **database Supabase PostgreSQL yang sama persis** dengan website pusat **`SistemSAPA`** (`c:\Users\syaif\Documents\VibeCoding\01_Web-Apps\SistemSAPA`).  
> Setiap perubahan data order yang diunggah/diperbarui PIC HO di `SistemSAPA` langsung terbaca oleh Toko/AC/AM di `TemPad-SAPA`, dan setiap form laporan yang diisi Toko/AC/AM di `TemPad-SAPA` **langsung tersimpan ke tabel `monitoring_tickets` yang sama** sehingga tim HO di `SistemSAPA` langsung melihat progres penanganannya secara otomatis.

---

## 1. Ringkasan Eksekutif & Tujuan Produk

### 1.1 Latar Belakang Masalah
Saat ini di **SistemSAPA (HO)**:
1. PIC HO mengunggah data pendingan SAPA secara berkala (per jam) ke tabel `monitoring_tickets`.
2. Untuk mengetahui kondisi lapangan (motor siap/rusak, driver ada/tidak, personil toko, kendala pengiriman, atau paket sebenarnya sudah terkirim), PIC HO harus menghubungi toko atau AC/AM satu per satu lewat WhatsApp, lalu PIC HO menginputkan jawabannya secara manual ke `SistemSAPA`.
3. Toko maupun AC/AM tidak memiliki portal mandiri untuk melihat antrean pendingan khusus toko/wilayahnya dan menginputkan status penanganan secara langsung.

### 1.2 Solusi: **TemPad-SAPA**
Membangun web app pendamping berarsitektur **Single Shared Database, Dual Portal**:
- **Portal HO (`SistemSAPA`)**: Fokus pada *ingest* CSV/TSV Pusat, pembagian kerja antar PIC cabang, monitoring nasional 28 cabang (`21.964` toko), eskalasi Pusat Bantuan/Admin Tools/GLI, serta rekap performa.
- **Portal Lapangan (`TemPad-SAPA`)**: Portal ringan, *mobile-first*, dan cepat yang diakses khusus oleh:
  1. **Anak Toko (COS / ACOS / Crew Toko)**: Melihat daftar pesanan pendingan khusus **tokonya sendiri** (`kode_toko`), lalu mengisi form kondisi lapangan & tindak lanjut.
  2. **AC (Area Coordinator) & AM (Area Manager)**: Melihat ringkasan dan detail seluruh toko pendingan **di bawah supervisinya** (`nama_ac` / `nama_am`), mengawal toko yang belum merespons, serta ikut mengisi/memperbarui tindak lanjut eskalasi.

### 1.3 Nilai Bisnis & Sinkronisasi Dua Arah
- **HO -> Lapangan**: Begitu PIC HO mengupload tarikan jam terbaru atau memberi catatan pada tiket di `SistemSAPA`, Anak Toko dan AC/AM langsung melihat tiket tersebut beserta status & catatan terakhir dari HO.
- **Lapangan -> HO**: Begitu Anak Toko atau AC/AM mengisi form di `TemPad-SAPA`, kolom operasional pada `monitoring_tickets` langsung diperbarui dengan penanda jejak audit `updated_by` berprefiks baku (`TOKO: ...`, `AC: ...`, `AM: ...`) dan `updated_at` terbaru. PIC HO di `SistemSAPA` tidak perlu bertanya ulang karena sudah langsung terlihat siapa yang memproses dan apa hasilnya.

---

## 2. Konteks Lengkap Sistem Utama (**SistemSAPA**)

Bagian ini merangkum arsitektur teknis, skema database, aturan bisnis, dan gaya visual **`SistemSAPA`** agar pembangunan **`TemPad-SAPA`** berjalan 100% selaras dan bebas konflik data.

### 2.1 Tech Stack Acuan `SistemSAPA` (Wajib Selaras)
`TemPad-SAPA` direkomendasikan memakai stack yang identik agar mudah di-maintain bersama:
- **Framework**: Next.js `16.5.0` (App Router) + React `19.3.1`
  - > **Catatan Penting Next.js 16:** Gunakan konvensi `src/proxy.ts` (pengganti `middleware.ts`), `cacheComponents` / `await connection()` untuk rute dinamis bila perlu, dan baca dokumentasi lokal di `node_modules/next/dist/docs/` sebelum menulis kode.
- **Styling**: Tailwind CSS `v4` (`4.3.3`) + desain sistem **Neo-Brutalism Alfamart × AlfaGift** (detail di Bagian 6).
- **Database Client**: `@supabase/supabase-js` (`^2.120.0`) — **WAJIB diakses hanya dari sisi Server** (Route Handlers / Server Components / Server Actions) menggunakan `SUPABASE_SERVICE_ROLE_KEY`.
- **Autentikasi & Session**: `jose` (HS256 JWT disimpan di `httpOnly` cookie dengan `AUTH_SECRET`).
  - **Penting:** Gunakan nama cookie sesi yang berbeda dari `SistemSAPA`, misalnya `tempad_sapa_session`, agar jika keduanya dibuka di browser/domain yang sama saat development (`localhost`) tidak saling menimpa sesi login.
- **Validasi Input**: `zod`
- **Ikon**: `lucide-react`

### 2.2 Environment Variables Bersama
File `.env.local` pada proyek `TemPad-SAPA` harus terhubung ke instance Supabase yang sama dengan `SistemSAPA`:

```env
# Disamakan PERSIS dengan project Supabase milik SistemSAPA
NEXT_PUBLIC_SUPABASE_URL=https://<project-ref>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<service-role-key-yang-sama>

# Secret khusus session JWT TemPad-SAPA (minimal 32 karakter acak)
AUTH_SECRET=<secret-khusus-tempad-sapa>
```

> [!CAUTION]
> Jangan pernah mengekspos `SUPABASE_SERVICE_ROLE_KEY` ke sisi browser (`NEXT_PUBLIC_*`). Semua query database dan mutasi wajib melewati API Route / Server Action Next.js setelah verifikasi session JWT pengguna di server.

---

## 3. Skema Database Bersama (Kontrak Data Supabase)

Semua tabel berada di schema `public` dengan Row Level Security (RLS) aktif dan diakses via `service_role` di backend. Berikut adalah seluruh tabel yang sudah ada di `SistemSAPA` beserta cara penggunaannya oleh `TemPad-SAPA`:

### 3.1 Tabel Utama: `monitoring_tickets`
Menyimpan seluruh data pesanan SAPA yang diunggah tim HO per tanggal, jam, tipe, dan shipment.

| Kelompok Kolom | Nama Kolom | Tipe / Keterangan | Hak Akses `TemPad-SAPA` |
| :--- | :--- | :--- | :--- |
| **Identitas Unik** | `id` | `uuid` / Primary Key | Read-Only |
| | `tanggal` | `date` / `text` (`YYYY-MM-DD`) | Read-Only |
| | `jam` | `text` (contoh: `'08.00'`, `'12.00'`) | Read-Only |
| | `tipe` | `'DS'` \| `'REG'` | Read-Only |
| | `shipment` | `text` (**Unique key: `(tanggal, jam, tipe, shipment)`**) | Read-Only |
| **Identitas Toko** | `kode_toko` | `text` (contoh: `'1AJX'`) — terindeks `idx_monitoring_kode_toko` | Read-Only (Kunci Filter Toko) |
| | `nama_toko` | `text` | Read-Only |
| | `cabang` | `text` | Read-Only |
| | `region` | `text` | Read-Only |
| **Data Order Pusat** | `nama_konsumen` | `text` | Read-Only |
| | `payment` | `text` (COD / Non-COD / dll) | Read-Only |
| | `status_order_pusat` | `text` (contoh: `'Sampai Tujuan'`, dll) | Read-Only |
| | `order_type` | `text` | Read-Only |
| | `ship_date`, `ship_hour` | `text` | Read-Only |
| | `sla` | `text` (7 tingkatan SLA, lihat Bagian 4.2) | Read-Only |
| | `pod_ac`, `apv_am` | `text` (data bawaan Pusat dari CSV) | Read-Only |
| **Supervisi & PIC** | `nama_ac`, `no_ac` | `text` | Read-Only (Kunci Filter AC) |
| | `nama_am`, `no_am` | `text` | Read-Only (Kunci Filter AM) |
| | `pic` | `text` (nama PIC HO yang menangani cabang) | Read-Only |
| **Operasional Lapangan** *(Titik Sinkronisasi)* | `status` | `text`, default `'Belum'` | **Read & Write** (Toko & AC/AM) |
| | `kondisi_motor` | `text` | **Read & Write** (Toko & AC/AM) |
| | `jumlah_personil` | `text` | **Read & Write** (Toko & AC/AM) |
| | `nama_pejabat` | `text` (Nama COS/ACOS/Crew pelapor) | **Read & Write** (Toko & AC/AM) |
| | `kendala` | `text` (Penjelasan situasi lapangan) | **Read & Write** (Toko & AC/AM) |
| | `grouping` | `text` (Kategori kendala utama) | **Read & Write** (Toko & AC/AM) |
| | `status_konfirmasi_toko` | `text` (Status follow-up / respons toko) | **Read & Write** (Auto/AC/AM) |
| **Eksklusif Internal HO** | `input_pusat_bantuan` | `text` | **TIDAK BOLEH DIUBAH** |
| | `kategori_pusat_bantuan` | `text` | **TIDAK BOLEH DIUBAH** |
| | `input_admin_tools` | `text` | **TIDAK BOLEH DIUBAH** |
| | `gli` | `boolean` | **TIDAK BOLEH DIUBAH** |
| **Audit Jejak** | `updated_by` | `text` | **Write Wajib dengan Prefiks** |
| | `updated_at` | `timestamptz` | **Write Wajib `NOW()`** |

### 3.2 Tabel Referensi Master & Konfigurasi (Read-Only untuk `TemPad-SAPA`)

1. **`master_toko`** (berisi `21.964` toko nasional)
   - Kolom: `kode_toko` (PK), `nama_toko`, `no_toko`, `cabang` (FK ke `master_cabang_pic.cabang`), `tipe_toko` (`'DS'`|`'REG'`), `nama_ac`, `no_ac`, `nama_am`, `no_am`, `updated_at`.
   - Fungsi di `TemPad-SAPA`: Verifikasi login Toko (`kode_toko` + `no_toko`/`cabang`) dan verifikasi login AC/AM (`nama_ac`/`nama_am` + `no_ac`/`no_am`), serta sumber daftar toko binaan untuk dashboard AC/AM.
2. **`master_cabang_pic`** (`28` cabang nasional `REGION 1`–`REGION 5`)
   - Kolom: `id`, `cabang` (UNIQUE), `region`, `koordinator`, `pic_utama`, `pic_default`.
   - Fungsi di `TemPad-SAPA`: Dropdown pilihan cabang saat login dan menampilkan siapa Koordinator / PIC Utama HO yang bertanggung jawab atas cabang toko tersebut.
3. **`dropdown_options`** (Sumber opsi form terstandarisasi)
   - Kolom: `id`, `kategori`, `label`, `urutan`, `is_active` (indeks `idx_dropdown_kategori`).
   - Kategori dan opsi baku di `SistemSAPA` saat ini:
     - `'status'`: `'Belum'`, `'Proses'`, `'Menunggu Konfirmasi Toko'`, `'Eskalasi Pusat Bantuan'`, `'Selesai'`
     - `'kondisi_motor'`: `'Motor Ready'`, `'Motor Rusak / Bengkel'`, `'Tidak Ada Motor'`, `'Driver Tidak Masuk'`
     - `'grouping'`: `'Kendala Driver / Armada'`, `'Kendala Toko / Personil'`, `'Kendala Konsumen'`, `'Kendala Aplikasi / Sistem'`, `'Sudah Terkirim (Belum Update)'`
     - `'status_konfirmasi'`: `'Belum Dikonfirmasi'`, `'Sudah Chat / Telepon Toko'`, `'Toko Tidak Merespon'`, `'Sudah Follow Up AC/AM'`
     - `'input_pusat_bantuan'`, `'kategori_pusat_bantuan'`, `'input_admin_tools'` *(khusus HO)*
   - **Wajib**: `TemPad-SAPA` mengambil opsi dropdown secara dinamis dari tabel ini (`WHERE is_active = true ORDER BY urutan ASC`) sehingga jika Super Admin HO menambah opsi di `SistemSAPA`, form di `TemPad-SAPA` otomatis ikut ter-update tanpa perlu deploy ulang.
4. **`users_pic`** (Direktori PIC HO)
   - Kolom: `id`, `nama`, `pin_hash`, `role`, `is_active`, `nama_panggilan`, `no_kantor`, `jam_shift`, `catatan_pribadi`, `preferensi` (JSONB).
   - **Aturan Ketat Keamanan**: `TemPad-SAPA` hanya boleh membaca kolom publik terbatas (`nama`, `nama_panggilan`, `no_kantor`, `jam_shift`) bagi akun `is_active = true` untuk menampilkan kartu **"Kontak PIC SAPA HO Cabang Anda"**. **DILARANG KERAS** membaca atau mengirim `pin_hash`, `catatan_pribadi`, atau `role` internal ke client.
5. **`wa_templates`** *(opsional)*
   - Tersedia dari migrasi `009_wa_templates.sql`. Dapat dibaca jika AC/AM membutuhkan template pesan follow-up ke toko binaan.

### 3.3 Usulan Tabel Tambahan Khusus Audit Lapangan (`tempad_submission_logs`)
Agar tidak mengganggu struktur existing `SistemSAPA` namun tetap menyimpan riwayat lengkap setiap kali Anak Toko atau AC/AM mengisi form (misal jika dalam 1 hari toko mengisi 2 kali atau memperbarui kendala), disarankan menambah 1 tabel log ringan melalui file migrasi `012_tempad_logs.sql`:

```sql
CREATE TABLE IF NOT EXISTS public.tempad_submission_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tanggal date NOT NULL,
  shipment text NOT NULL,
  kode_toko text NOT NULL,
  actor_role text NOT NULL CHECK (actor_role IN ('TOKO', 'AC', 'AM')),
  actor_name text NOT NULL,
  actor_position text,
  submitted_status text NOT NULL,
  submitted_kondisi_motor text,
  submitted_jumlah_personil text,
  submitted_grouping text,
  submitted_kendala text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tempad_logs_lookup
  ON public.tempad_submission_logs (tanggal, kode_toko, shipment, created_at DESC);

ALTER TABLE public.tempad_submission_logs ENABLE ROW LEVEL SECURITY;
```

---

## 4. Aturan Bisnis Krusial & Kontrak Sinkronisasi (`SistemSAPA` <-> `TemPad-SAPA`)

Bagian ini adalah **jantung integrasi** antara kedua website. Pengembang wajib mematuhi aturan berikut agar tidak ada data yang bentrok, hilang, atau membingungkan tim HO.

### 4.1 Aturan Visibilitas Status Order Pusat (`Sampai Tujuan`)
Mengikuti migrasi `011_monitoring_sort_and_hide_sampai_tujuan.sql` pada `SistemSAPA`:
- Semua pesanan dengan `status_order_pusat` bernilai `'Sampai Tujuan'` (*case-insensitive*, di-trim) **disembunyikan secara default** dari daftar antrean pendingan aktif di `TemPad-SAPA`.
- Sediakan tombol *toggle* opsional `"Tampilkan Sampai Tujuan"` di filter apabila Toko/AC/AM ingin mengecek riwayat pesanan yang sudah sampai tujuan pada tanggal tersebut.

### 4.2 Urutan Prioritas SLA (7 Tingkatan) & Tampilan Pengurutan
Label `sla` di `monitoring_tickets` mengikuti 7 tingkat tetap dari `SistemSAPA`:
1. `"7. > 12 Jam"` — **Prioritas Kritis Tertinggi** (Badge Merah `#E31E24`)
2. `"6. > 6 Jam"`
3. `"5. > 2 Jam"`
4. `"4. > 1 Jam"`
5. `"3. > 45 Menit"`
6. `"2. > 30 Menit"`
7. `"1. < 30 Menit"`

Urutan tampilan default:
- Untuk **Toko**: Urutkan dari `jam` terbaru ke terlama (`DESC`), prioritaskan yang belum direspon toko (`status = 'Belum'`) & SLA paling tinggi (`7. > 12 Jam` ke bawah), lalu `shipment` `A-Z`.
- Untuk **AC/AM**: Selaras dengan aturan tampilan Per Shipment di `SistemSAPA` (`jam` terbaru di atas -> `nama_ac ASC` -> `kode_toko ASC` -> `shipment ASC`).

### 4.3 Sinkronisasi Multi-Jam (`jam` Berbeda pada `shipment` yang Sama) — **SANGAT PENTING!**
Di `SistemSAPA`, fungsi `bulk_smart_upsert_tickets` memiliki aturan:
- Unique constraint tabel adalah `(tanggal, jam, tipe, shipment)`.
- Jika HO mengunggah CSV dengan `(tanggal, jam, tipe, shipment)` yang **sama**, kolom Pusat diperbarui (`sla`, `status_order_pusat`, `pod_ac`, `apv_am`) sementara kolom operasional (`status` sampai `gli`, `updated_by`, `updated_at`) **dipertahankan (tidak ditimpa)**.
- **Namun**, ketika HO mengunggah tarikan **jam berikutnya** (misal jam `09.00` setelah jam `08.00`), shipment yang belum beres akan masuk sebagai baris baru (`jam = '09.00'`) dengan `status = 'Belum'`.

**Oleh karena itu, `TemPad-SAPA` wajib menerapkan 2 mekanisme sinkronisasi ini:**
1. **Deduplikasi Tampilan Per Shipment pada Hari Berjalan:**
   - Saat menampilkan daftar order kepada Anak Toko / AC / AM untuk suatu `tanggal`, kelompokkan baris berdasarkan `(tanggal, tipe, shipment)`.
   - Ambil data Pusat terbaru dari `jam` paling akhir (misal `09.00`), tetapi **periksa riwayat jam sebelumnya** pada hari & shipment yang sama: jika di jam `08.00` Anak Toko/HO sudah pernah mengisi `status != 'Belum'` atau sudah ada `updated_by` berprefiks `TOKO:` / `AC:` / `HO`, tampilkan indikator `"Sudah pernah dilaporkan pada tarikan jam 08.00"` beserta ringkasan isinya agar toko tidak bingung kenapa muncul lagi di jam `09.00`, sekaligus memudahkan toko untuk konfirmasi ulang atau memperbarui statusnya!
2. **Sinkronisasi Penulisan Ke Semua Baris Shipment Aktif Hari Ini:**
   - Ketika Anak Toko atau AC/AM menekan **"Simpan / Kirim Laporan"** untuk sebuah shipment pada `tanggal` tertentu, backend `TemPad-SAPA` harus memperbarui **baris `jam` paling akhir untuk `(tanggal, tipe, shipment)` tersebut DAN menyelaraskan seluruh baris jam lain pada `(tanggal, tipe, shipment)` yang sama pada hari itu (terutama baris yang masih `status = 'Belum'` atau belum diproses final)**.
   - Tujuannya: baik PIC HO di `SistemSAPA` melihat tab **Per Jam** (jam `08.00`, `09.00`, dst.) maupun tab **Per Shipment**, tim HO langsung melihat laporan terbaru dari Toko/AC/AM!

### 4.4 Konvensi Audit `updated_by` (Identifikasi Pengisi di `SistemSAPA`)
Kolom `updated_by` di `monitoring_tickets` menjadi penanda utama bagi tim HO di `SistemSAPA` untuk membedakan mana tiket yang dikerjakan oleh HO vs diisi langsung oleh Toko/AC/AM. **`TemPad-SAPA` WAJIB mengisi `updated_by` dengan format baku berikut:**

| Peran Pelapor | Format `updated_by` | Contoh Hasil Nyata |
| :--- | :--- | :--- |
| **Anak Toko** | `TOKO: {KODE_TOKO} - {NAMA_PEJABAT}` | `TOKO: 1AJX - Budi Santoso (COS)` |
| **AC** | `AC: {NAMA_AC}` | `AC: NOVIAN SAPUTRA` |
| **AM** | `AM: {NAMA_AM}` | `AM: HENDRA WIJAYA` |

*(Batasi panjang agar rapi di tabel `SistemSAPA`, maksimal ~80 karakter, dan selalu isi `updated_at = new Date().toISOString()`).*

### 4.5 Aturan Pemetaan Field Form -> Kolom `monitoring_tickets`
Untuk menjaga konsistensi data dengan filter di `SistemSAPA`, nilai yang dikirim `TemPad-SAPA` harus terpetakan bersih ke kolom & opsi `dropdown_options` milik `SistemSAPA`:

- **Nama Pejabat (`nama_pejabat`)**: Diisi gabungan `"Nama (Jabatan)"`, contoh `"Rina (ACOS)"`. Di sisi browser toko, nilai ini dapat disimpan di `localStorage` untuk kenyamanan pengisian form berikutnya.
- **Status (`status`)**: Mengikuti opsi dari `dropdown_options` (`kategori = 'status'`):
  - Toko melaporkan *sedang dalam proses pengantaran / pencarian driver / penanganan toko* -> `'Proses'`
  - Toko melaporkan *paket sebenarnya sudah diterima konsumen / selesai* -> `'Selesai'`
  - Toko melaporkan *kendala sistem / aplikasi / butuh bantuan Pusat/HO* -> `'Eskalasi Pusat Bantuan'`
  - AC/AM memantau menunggu respon toko -> `'Menunggu Konfirmasi Toko'` / `'Proses'` / `'Selesai'`
- **Kondisi Motor (`kondisi_motor`)**: Diambil dari `dropdown_options` (`kategori = 'kondisi_motor'`).
- **Jumlah Personil (`jumlah_personil`)**: Input angka cepat (`"1"`, `"2"`, `"3"`, `"4"`, dst.).
- **Kategori Kendala (`grouping`)**: Diambil dari `dropdown_options` (`kategori = 'grouping'`).
- **Detail Kendala (`kendala`)**:
  - Jika sebelumnya HO sudah menulis catatan di `kendala`, tampilkan catatan HO tersebut sebagai kotak info *"Catatan Terakhir"*.
  - Saat Toko/AC/AM menyimpan laporan baru, simpan uraian kendala yang jelas (misal ditambahkan tag waktu singkat seperti `[10:15 WIB - TOKO]: Driver sedang menuju lokasi konsumen` atau menimpa secara bersih sambil mencatat riwayatnya di `tempad_submission_logs`).
- **Status Konfirmasi Toko (`status_konfirmasi_toko`)**:
  - Ketika Anak Toko men-submit form sendiri, sistem `TemPad-SAPA` otomatis menandai `status_konfirmasi_toko` dengan opsi valid dari `dropdown_options` (misalnya `'Sudah Chat / Telepon Toko'` atau jika AC/AM yang mengisi maka `'Sudah Follow Up AC/AM'`), serta dapat ditambahkan opsi baru `'Sudah Konfirmasi Mandiri (Toko)'` pada tabel `dropdown_options` apabila disetujui HO.

---

## 5. Persona Pengguna, Alur Akses & Keamanan

Karena terdapat `21.964` toko di seluruh Indonesia, pembuatan username/password satu per satu untuk seluruh toko akan menyulitkan operasional. Oleh karena itu `TemPad-SAPA` menerapkan **Autentikasi Verifikasi Master Data** yang cepat namun aman.

### 5.1 Alur Masuk Persona 1: **Anak Toko**
1. Pengguna memilih tab **🏬 Anak Toko**.
2. Memasukkan **Kode Toko** (4 karakter, otomatis uppercase, misal `1AJX`).
   - *(Opsional mendukung deep link `?toko=1AJX` agar dari pesan WA/link HO kode toko otomatis terisi, namun TETAP wajib melewati langkah verifikasi nomor di bawah ini).*
3. Backend mencari ke `master_toko`. Setelah ditemukan, tampilkan **Cabang** & **inisial/nama toko**.
4. **Verifikasi Identitas Ringan (Wajib):**
   - Pengguna memasukkan **4 digit terakhir Nomor HP / Telepon Toko (`no_toko`)** yang terdaftar di `master_toko`, **ATAU** jika di `master_toko` kolom `no_toko` kosong, verifikasi menggunakan **4 digit terakhir Nomor AC (`no_ac`)** + **Nama & Jabatan Pejabat Pelapor**.
   - **Normalisasi Nomor di Server:** Hapus semua karakter selain angka (`\D`), konversi awalan jika perlu, lalu bandingkan `.slice(-4)`.
5. Jika valid, server menerbitkan JWT cookie `tempad_sapa_session`:
   ```ts
   {
     role: 'TOKO',
     kode_toko: '1AJX',
     nama_toko: '...',
     cabang: '...',
     nama_ac: '...',
     nama_am: '...',
     actor_name: 'Budi',
     actor_position: 'COS'
   }
   ```
6. **Pembatasan Ketat (Scope Lock):** Semua endpoint API untuk role `'TOKO'` wajib memfilter query & mutasi berdasarkan `session.kode_toko` dari cookie JWT, **bukan** dari parameter request body/URL yang bisa dimanipulasi!

### 5.2 Alur Masuk Persona 2: **AC / AM**
1. Pengguna memilih tab **👔 AC / AM**.
2. Memilih Jabatan (**AC** atau **AM**) dan memilih **Cabang** (dari `master_cabang_pic`).
3. Memilih **Nama AC** atau **Nama AM** dari daftar dropdown terfilter (diambil unik/distinct dari `master_toko` pada cabang tersebut).
4. **Verifikasi Identitas:** Memasukkan **4–6 digit terakhir Nomor HP (`no_ac` atau `no_am`)** yang tercatat pada `master_toko` untuk nama tersebut.
5. Jika cocok, server menerbitkan JWT cookie `tempad_sapa_session` dengan `role: 'AC'` atau `'AM'`, `cabang`, dan `supervisor_name`.
6. **Pembatasan Ketat (Scope Lock):** Role `'AC'` hanya dapat mengakses dan mengedit tiket dengan `.eq('cabang', cabang).eq('nama_ac', supervisor_name)` (atau `nama_am` untuk role `'AM'`).

> [!NOTE]
> **Fallback Bila Data Nomor HP di `master_toko` Belum Terisi / Format Tidak Standar**  
> Jika saat lookup di `master_toko` kolom `no_toko` / `no_ac` / `no_am` bernilai kosong/null atau kurang dari 4 digit, gunakan mekanisme fallback aman (misal validasi pencocokan tepat nama Cabang + Region, atau minta admin HO melengkapi nomor tersebut di menu Master Toko `SistemSAPA`, dengan menampilkan pesan bantuan kontak PIC HO Cabang).

---

## 6. Spesifikasi Fitur & Tampilan Antarmuka (UI/UX)

### 6.1 Bahasa Desain: **Neo-Brutalism Alfamart × AlfaGift** (Identik dengan `SistemSAPA`)
- **Latar Utama**: Warm Cream `#FFFDF5`
- **Warna Aksen Utama**:
  - Alfamart Blue `#00529B` (aksi utama, header toko, tombol konfirmasi)
  - Alfamart Red `#E31E24` (peringatan kritis SLA > 12 Jam, badge belum direspon)
  - Alfamart Yellow `#FFD100` (sorotan penting, filter aktif, badge butuh aksi)
  - Hijau Emerald `#10B981` (status `Selesai` / sudah dilaporkan toko)
- **Gaya Komponen**:
  - Border tegas `border-2 border-zinc-900`
  - Sudut membulat sedang `rounded-xl` / `rounded-lg`
  - Bayangan solid keras `shadow-[3px_3px_0px_#18181B]` (pada kartu utama `shadow-[4px_4px_0px_#18181B]`) dengan efek tekan mikro saat diklik (`active:translate-x-[2px] active:translate-y-[2px] active:shadow-none`).
- **Pendekatan Mobile-First**: Anak Toko dan AC banyak mengakses lewat HP saat berada di area toko atau lapangan. Tata letak default menggunakan **Card List vertikal responsif** pada layar HP (`< 768px`) dan dapat melebar menjadi **Split Table + Side Drawer** di layar tablet/komputer toko (`>= 768px`).

### 6.2 Rincian Halaman & Komponen Utama

#### A. `/login` — Gerbang Masuk Toko & AC/AM
- Header branding **TemPad-SAPA** + keterangan singkat *"Portal Pelaporan Pendingan Toko & AC/AM — Terhubung ke SistemSAPA HO"*.
- Switcher Tab Peran (**Anak Toko** vs **AC / AM**).
- Form verifikasi sederhana dengan pesan error yang ramah dan jelas.
- Footer informasi kontak darurat jika mengalami kendala login (tautan atau info bahwa data toko ditarik dari `master_toko` HO).

#### B. `/` (atau `/toko`) — Workspace Utama **Anak Toko**
1. **Top Bar & Kartu Identitas Toko**:
   - Nama & Kode Toko (`[1AJX] TOKO ALFAMART ...`), Tipe (`DS`/`REG`), Cabang, Nama AC & AM.
   - **Kartu Kecil "PIC SAPA HO Cabang Anda"**: Menampilkan nama panggilan PIC HO dari `master_cabang_pic` + `users_pic` beserta `jam_shift` dan tombol WA/Info `no_kantor` jika toko butuh koordinasi langsung dengan HO.
   - Tombol ganti akun / logout & ubah nama pejabat piket.
2. **KPI Strip (4 Kartu Ringkas)**:
   - **Perlu Direspon Toko**: Jumlah shipment hari ini yang masih `status = 'Belum'` (highlight Kuning/Merah jika > 0).
   - **SLA Kritis (> 2 Jam / > 12 Jam)**: Jumlah shipment berisiko tinggi.
   - **Sudah Dilaporkan**: Shipment yang sudah diinput hari ini (`TOKO:` / `AC:` / `HO` / `Proses` / `Selesai`).
   - **Total Aktif Hari Ini**: Total shipment aktif (tidak termasuk `'Sampai Tujuan'`).
3. **Toolbar Filter Ringkas**:
   - Date Picker `tanggal` (default: Hari ini **WIB / `Asia/Jakarta`**).
   - Filter Chip cepat: `Semua Aktif` | `Belum Dilaporkan` | `Dalam Proses` | `Selesai`.
   - Kotak pencarian: Cari No. Shipment atau Nama Konsumen.
   - Toggle opsional: `Tampilkan "Sampai Tujuan"`.
   - Tombol `🔄 Refresh Data` (beserta info *"Terakhir dimuat: HH:mm WIB"*).
4. **Daftar Shipment Pendingan (Grouped Per Shipment)**:
   - Setiap kartu menampilkan:
     - Badge **SLA** berwarna sesuai urgensi (`7. > 12 Jam` paling mencolok).
     - **No. Shipment** + tombol **Salin** sekali klik + Tipe (`DS`/`REG`).
     - **Jam Muncul Terakhir** (misal `Update Pusat: 10.00 WIB`) & riwayat jam jika muncul berulang hari ini.
     - **Nama Konsumen**, **Payment** (misal `COD`), **Status Order Pusat** (`status_order_pusat`).
     - **Indikator Sumber Update Terakhir** (*Badge Status Sinkronisasi*):
       - Belum ada penanganan (`⏳ Menunggu Respon`)
       - Sudah diisi Toko (`🏬 Dilaporkan oleh TOKO: ...`)
       - Sudah diproses HO (`🛡️ Ditangani PIC HO: ...`)
       - Sudah di-follow up AC/AM (`👔 Follow Up AC/AM: ...`)
     - Kotak kecil **Catatan Terakhir** (menampilkan isi `kendala` & `kondisi_motor` terkini bila sudah ada dari HO atau pengisian sebelumnya).
     - Tombol Aksi Utama: **`✍️ Isi Laporan Pendingan`** (atau **`✏️ Perbarui Laporan`** bila sudah pernah diisi).
5. **Mode Batch Update (Pilih Banyak Shipment Sekaligus)**:
   - Checkbox di tiap kartu pendingan + floating action bar *"Terpilih X shipment -> Isi Laporan Sekaligus"*.
   - Sangat berguna ketika seluruh pendingan di toko tersebut disebabkan 1 kondisi yang sama (misal: *"Motor Rusak / Bengkel"* atau *"Driver Tidak Masuk"*).
6. **Drawer / Bottom-Sheet Form Laporan Pendingan**:
   - Menampilkan ringkasan read-only data shipment + catatan terakhir HO.
   - Field input:
     1. **Nama & Jabatan Pelapor** (`nama_pejabat`, auto-prefill dari sesi/localStorage agar cepat).
     2. **Status Penanganan** (`status`, opsi dari `dropdown_options`).
     3. **Kondisi Motor & Driver** (`kondisi_motor`, opsi dari `dropdown_options`).
     4. **Jumlah Personil Toko Saat Ini** (`jumlah_personil`, tombol angka cepat `1`, `2`, `3`, `4`, `5+`).
     5. **Kategori Kendala (`grouping`)** (opsi dari `dropdown_options`).
     6. **Keterangan / Tindak Lanjut Lapangan (`kendala`)**: Textarea + *Quick Chips* alasan umum yang bisa diklik langsung untuk mempercepat mengetik di HP (misal: `"Driver sedang OTW antar ke konsumen"`, `"Paket sudah diterima konsumen, belum update di sistem"`, `"Konsumen tidak merespon / minta kirim ulang"`, `"Kendala motor / armada toko"`, `"Sedang antri pengiriman bertahap"`).
   - Tombol Submit tegas: **"Kirim Laporan ke SistemSAPA HO"** -> langsung menyimpan ke DB, menampilkan feedback sukses, dan memperbarui state UI tanpa reload seluruh halaman.

#### C. `/ac-am` — Workspace Khusus **AC & AM**
1. **Header Supervisi Wilayah**:
   - Menampilkan Nama AC/AM, Cabang, Total Toko Binaan yang sedang memiliki pendingan hari ini, dan PIC SAPA HO cabang terkait.
2. **Tab 1: Rekap Per Toko Binaan** *(Tampilan Unggulan untuk AC/AM)*:
   - Daftar seluruh toko binaan yang memiliki tiket pendingan pada tanggal terpilih, diurutkan otomatis dari **Toko dengan pendingan Belum Direspon terbanyak / SLA paling kritis**.
   - Setiap baris/kartu toko menampilkan: Kode & Nama Toko, Jumlah Total Pendingan, Jumlah Belum Direspon, SLA Terparah, Status Terakhir Respon Toko, dan **Tombol Aksi Cepat**:
     - **`👁️ Lihat & Proses Order Toko`** (membuka list shipment toko tersebut).
     - **`💬 Hubungi Toko via WA`** (memanfaatkan `master_toko.no_toko` dengan draft pesan otomatis: *"Halo Tim Toko {Kode} {Nama}, mohon segera cek & isi laporan pendingan SAPA ({Jumlah} order) di TemPad-SAPA..."*).
3. **Tab 2: Daftar Semua Shipment Binaan**:
   - Menampilkan seluruh shipment di wilayah AC/AM tersebut (urut `jam DESC -> nama_ac ASC -> kode_toko ASC -> shipment ASC`, menyembunyikan `'Sampai Tujuan'` secara default).
   - Filter per Toko, per Status (`Belum`, `Proses`, `Eskalasi Pusat Bantuan`, `Selesai`), per Status Respon (`Belum Ada Respon Toko`, `Sudah Diisi Toko`, `Sudah Ditangani HO`), dan Pencarian Shipment.
   - AC/AM dapat mengklik shipment mana pun untuk mengisi atau mengeskalasi status penanganan (`updated_by = 'AC: ...'` / `'AM: ...'`, `status_konfirmasi_toko = 'Sudah Follow Up AC/AM'`).

---

## 7. Arsitektur API & Struktur Folder Proyek

### 7.1 Daftar Route API (`TemPad-SAPA`)

| Method & Endpoint | Fungsi | Validasi & Keamanan Server |
| :--- | :--- | :--- |
| `POST /api/auth/login` | Verifikasi Toko (`kode_toko` + 4 digit `no_toko`) atau AC/AM (`cabang` + `nama_ac`/`nama_am` + 4 digit HP) & set cookie JWT `tempad_sapa_session` | Validasi Zod, normalisasi digit HP di server, query `master_toko`, tidak pernah membocorkan no HP asli ke error message |
| `POST /api/auth/logout` | Hapus cookie sesi | Clear cookie `tempad_sapa_session` |
| `GET /api/auth/me` | Ambil profil sesi aktif + info PIC HO cabang terkait | Verifikasi cookie JWT |
| `GET /api/options` | Ambil `dropdown_options` aktif (`status`, `kondisi_motor`, `grouping`, `status_konfirmasi`) | Cache ringan, hanya kategori operasional yang dibutuhkan |
| `GET /api/tickets` | Ambil tiket pendingan pada `tanggal` (dedup per shipment + riwayat jam hari itu) | **Wajib** filter berdasarkan `session.kode_toko` (jika TOKO) atau `session.cabang` + `session.supervisor_name` (jika AC/AM) |
| `PATCH /api/tickets/[id]` | Submit/update laporan 1 shipment (+ sync semua jam shipment yang sama hari ini + tulis `tempad_submission_logs`) | Cek kepemilikan tiket (`kode_toko` / `nama_ac` / `nama_am`) di server sebelum update; hanya izinkan whitelist kolom operasional! |
| `POST /api/tickets/batch-update` | Batch submit laporan untuk beberapa shipment sekaligus milik toko/wilayah yang sama | Validasi seluruh ID milik toko/AC/AM sesi tersebut sebelum update massal; tulis audit `updated_by` baku |
| `GET /api/ac-am/summary` | Ambil agregasi pendingan per toko binaan untuk role `AC` / `AM` (+ `no_toko` dari `master_toko` untuk tombol WA) | Khusus role `AC` / `AM` terautentikasi |

### 7.2 Usulan Struktur Folder (`C:\Users\syaif\Documents\VibeCoding\01_Web-Apps\TemPad-SAPA`)

```text
TemPad-SAPA/
├── PRD.md
├── package.json
├── next.config.ts
├── .env.local                     # URL & Service Role Key Supabase bersama SistemSAPA
├── supabase/
│   └── 012_tempad_logs.sql        # Migrasi opsional tabel audit log laporan toko/AC/AM
└── src/
    ├── proxy.ts                   # Next.js 16 route guard (cek cookie tempad_sapa_session)
    ├── types/
    │   └── database.ts            # Disamakan dengan SistemSAPA/src/types/database.ts
    ├── lib/
    │   ├── supabase.ts            # Server-only Supabase client (SERVICE_ROLE_KEY)
    │   ├── auth.ts                # Sign & verify JWT cookie tempad_sapa_session (jose)
    │   ├── date.ts                # Helper tanggal & jam WIB (Asia/Jakarta)
    │   ├── ticket-sync.ts         # Logika deduplikasi multi-jam & sinkronisasi antar jam
    │   └── schemas.ts             # Skema Zod login & form update tiket (whitelist kolom)
    ├── app/
    │   ├── layout.tsx             # Font, tema Neo-Brutalism #FFFDF5, metadata & favicon
    │   ├── globals.css
    │   ├── page.tsx               # Redirect cerdas ke /toko atau /ac-am sesuai role sesi
    │   ├── login/
    │   │   └── page.tsx           # Halaman Login Anak Toko & AC/AM
    │   ├── toko/
    │   │   └── page.tsx           # Workspace & Form Pelaporan Anak Toko
    │   ├── ac-am/
    │   │   └── page.tsx           # Workspace Supervisi AC / AM
    │   └── api/
    │       ├── auth/
    │       │   ├── login/route.ts
    │       │   ├── logout/route.ts
    │       │   └── me/route.ts
    │       ├── options/route.ts
    │       ├── tickets/
    │       │   ├── route.ts
    │       │   ├── batch-update/route.ts
    │       │   └── [id]/route.ts
    │       └── ac-am/
    │           ├── summary/route.ts
    │           └── masters/route.ts  # Lookup cabang & nama AC/AM untuk form login
    └── components/
        ├── AppShell.tsx           # Navbar Neo-Brutalism + Info PIC HO Cabang + Refresh
        ├── KpiCards.tsx           # Kartu statistik ringkas mobile-first
        ├── SlaBadge.tsx           # Badge warna 7 tingkat SLA identik SistemSAPA
        ├── SyncSourceBadge.tsx    # Badge siapa terakhir update (TOKO / AC / AM / HO)
        ├── TicketCard.tsx         # Kartu order pendingan (mobile) & row tabel (desktop)
        ├── ReportDrawer.tsx       # Form modal/bottom-sheet input tindak lanjut
        └── AcStoreSummaryList.tsx # Daftar rekap toko binaan + tombol WA cepat untuk AC/AM
```

---

## 8. Batasan Performa & Supabase Free Tier Guardrails

Karena berbagi 1 proyek Supabase Free Tier (**500 MB database**, **5 GB egress/bulan**) yang diakses berpotensi oleh ribuan toko sekaligus:
1. **Wajib Selective Column Fetching**: Setiap query `.from('monitoring_tickets').select('...')` hanya mengambil kolom yang benar-benar dirender di layar (hindari `select('*')` pada endpoint daftar).
2. **Jangan Menggunakan Supabase Realtime WebSocket**: Jangan membuka channel `.channel().on('postgres_changes', ...)` di browser toko karena `21.964` toko akan langsung meledakkan batas *concurrent connections*. Gunakan **tombol Refresh manual + auto-refresh santai saat tab difokuskan kembali dengan cooldown minimal 45–60 detik**.
3. **Query Wajib Terfilter Tanggal + Toko/AC/AM**: Pastikan semua query ke `monitoring_tickets` selalu menyertakan `.eq('tanggal', tanggal)` dan `.eq('kode_toko', ...)` / `.eq('cabang', ...)` agar memanfaatkan index B-Tree yang sudah ada (`idx_monitoring_kode_toko`, `idx_monitoring_filter`).
4. **Usulan Indeks Pendukung (Opsional di `012_tempad_logs.sql`)**:
   - Tambahkan index pada `monitoring_tickets (tanggal, cabang, nama_ac)` dan `monitoring_tickets (tanggal, cabang, nama_am)` agar dashboard AC/AM tetap super cepat (< 100 ms) saat data harian membesar.

---

## 9. Roadmap Penyelarasan dengan `SistemSAPA` (Sisi Website HO)

Agar pengalaman kolaborasi antara `TemPad-SAPA` dan `SistemSAPA` terasa mulus 100% dari kedua sisi, berikut daftar penyesuaian ringan di repo `SistemSAPA` yang direkomendasikan setelah `TemPad-SAPA` berjalan:

1. **Visual Badge Sumber Update di `SistemSAPA`**:
   - Pada tabel monitoring & drawer `SistemSAPA`, deteksi prefiks `updated_by`:
     - Jika diawali `TOKO:` -> tampilkan badge hijau/biru *"Update Toko"* sehingga PIC HO langsung fokus pada tiket yang baru dibalas toko.
     - Jika diawali `AC:` / `AM:` -> tampilkan badge ungu *"Update AC/AM"*.
2. **Filter Baru di `SistemSAPA`**:
   - Menambahkan filter cepat *"Sudah Diisi Toko / AC"* agar tim HO di pagi/siang hari bisa langsung memverifikasi dan menutup tiket-tiket yang sudah dikonfirmasi toko.
3. **Carry-Forward Status Antar-Jam pada `bulk_smart_upsert_tickets` (Opsional Lanjutan)**:
   - Menambahkan logika opsional di fungsi RPC `SistemSAPA` agar ketika HO mengunggah tarikan jam baru (misal `10.00`), jika pada hari yang sama di jam sebelumnya (`09.00`) shipment yang identik sudah memiliki status/catatan dari `TOKO:` atau `HO`, maka status dan catatan tersebut otomatis terbawa ke row jam baru sebagai status awal.
4. **Tombol Salin Link Toko untuk Dikirim via WA**:
   - Di drawer WhatsApp `SistemSAPA`, PIC HO bisa menyertakan tautan `https://<domain-tempad-sapa>/login?toko={kode_toko}` agar Anak Toko tinggal klik link, verifikasi 4 digit nomor toko, dan langsung mengisi form pendingan!

---

## 10. Tahapan Eksekusi Pembangunan `TemPad-SAPA`

1. **Fase 1 — Inisialisasi Proyek & Koneksi Database Bersama**
   - Init Next.js 16 + Tailwind CSS v4 + TypeScript + dependensi (`@supabase/supabase-js`, `jose`, `zod`, `lucide-react`).
   - Setup `.env.local` mengarah ke Supabase `SistemSAPA` & cek `node_modules/next/dist/docs/`.
   - Buat helper `supabase.ts`, `auth.ts`, `date.ts`, serta jenis TypeScript `database.ts` yang identik.
   - Jalankan migrasi opsional `012_tempad_logs.sql` (+ index AC/AM) di Supabase SQL Editor.
2. **Fase 2 — Sistem Autentikasi Toko & AC/AM**
   - Buat `/api/ac-am/masters` (daftar cabang & AC/AM per cabang) & `/api/auth/login`, `/logout`, `/me`.
   - Bangun halaman `/login` dengan tab Toko (`kode_toko` + 4 digit `no_toko`) & tab AC/AM (`cabang` + `nama_ac`/`nama_am` + 4 digit HP), serta lookup info PIC HO cabang terkait.
   - Pasang `src/proxy.ts` sebagai guard route.
3. **Fase 3 — Workspace & Form Laporan Anak Toko (`/toko`)**
   - Implementasi `/api/options`, `/api/tickets` (dengan deduplikasi multi-jam + hide `'Sampai Tujuan'` default), `/api/tickets/[id]`, dan `/api/tickets/batch-update`.
   - Bangun UI Neo-Brutalism mobile-first: KPI Strip, Filter, `TicketCard`, `ReportDrawer` + Quick Chips alasan + remember `nama_pejabat` + Batch Update.
   - Uji end-to-end: isi form di `TemPad-SAPA` -> cek data langsung berubah di dashboard `SistemSAPA` dengan `updated_by = 'TOKO: ...'`.
4. **Fase 4 — Workspace Supervisi AC / AM (`/ac-am`)**
   - Implementasi `/api/ac-am/summary` untuk agregasi pendingan per toko binaan.
   - Bangun UI Rekap Per Toko (urut toko paling kritis / belum merespons), tombol WA toko cepat, dan modal follow-up AC/AM (`updated_by = 'AC: ...' / 'AM: ...'`).
5. **Fase 5 — Uji Keamanan, Performa & Deployment**
   - Audit scope isolation (pastikan Toko A tidak bisa mem-PATCH ID tiket milik Toko B melalui DevTools/Postman).
   - Verifikasi seluruh query menggunakan index & tidak ada field rahasia (`pin_hash`, `SERVICE_ROLE_KEY`, `no_hp` mentah) yang bocor ke payload browser.
   - Jalankan `tsc --noEmit`, `eslint`, `npm run build` bebas error, lalu deploy ke Vercel terhubung ke environment variables produksi yang sama dengan `SistemSAPA`.
