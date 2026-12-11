# Panduan Menghubungkan TemPad-SAPA & MONITORING-SAPA-Evo ke Google Workspace

Panduan ini disusun langkah demi langkah untuk menyiapkan koneksi **Google Workspace (Google Drive API + akses Super Admin)** sebagai tempat penyimpanan **foto bukti & otorisasi pengajuan `REQ BATAL`** dari menu **TemPad-SAPA AC/AM** agar bisa langsung dilihat dan diproses oleh PIC di **MONITORING-SAPA-Evo (`/pengajuan/`)**.

> **Status saat ini (Tahap 1 — UI/Frontend):**
> - Kolom **Bukti / Otorisasi** dan panel samping (**Side Drawer**) di TemPad AC/AM sudah aktif.
> - Saat ini pratinjau gambar & centang persetujuan masih tersimpan sementara di browser.
> - Ikuti panduan di bawah ini agar saat masuk ke **Tahap 2 (Integrasi Backend Rust)**, kredensial Google Workspace Anda sudah siap dipakai.

---

## Mengapa Menggunakan Akun Super Admin Google Workspace?

Jika hanya memakai Google Drive `@gmail.com` biasa, robot/server aplikasi (**Service Account**) tidak memiliki kuota penyimpanan sendiri sehingga upload file sering ditolak Google (`storageQuotaExceeded`).

Dengan **Google Workspace**, server Rust Anda dapat:
1. Mengunggah foto bukti langsung ke **Google Drive organisasi / Shared Drive** secara otomatis 24/7 tanpa perlu login ulang.
2. Menyimpan file bukti dengan rapi berdasarkan tanggal/cabang tanpa membebani penyimpanan database PostgreSQL (Supabase).
3. Menampilkan tautan/pratinjau foto bukti secara aman hanya untuk PIC di **MONITORING-SAPA-Evo**.

---

## Gambaran Alur Kerja Nanti

```text
[AC/AM di TemPad-SAPA]
   │  Upload foto bukti / centang persetujuan REQ BATAL
   ▼
[Backend Rust (Railway)]
   │  Otentikasi pakai Service Account + delegasi Google Workspace
   ├──► Upload gambar ke Google Drive Folder ("SAPA-Bukti-ReqBatal")
   │       └─ Dapat File ID & Link Preview
   └──► Simpan metadata bukti ke Supabase (monitoring_tickets / log)
           │
           ▼
[PIC di MONITORING-SAPA-Evo (/pengajuan/)]
   └─ Langsung melihat bukti foto / status persetujuan sebelum klik "Sudah Batal"
```

---

## Pilih Metode Koneksi (Disarankan Pilih Salah Satu)

Google Workspace menyediakan 2 cara agar server Rust bisa mengunggah file:

| Aspek | Cara A: Shared Drive *(Paling Simpel)* | Cara B: Domain-Wide Delegation *(Via Super Admin Console)* |
|---|---|---|
| **Butuh akses Super Admin?** | Cukup izin membuat/mengelola Shared Drive | **Ya, wajib login `admin.google.com` sebagai Super Admin** |
| **Cara kerja** | Service Account diundang menjadi anggota (*Content Manager*) di 1 Shared Drive khusus | Super Admin mengizinkan Service Account bertindak *atas nama* 1 email Google Workspace (misal `arsip-sapa@perusahaan.com`) |
| **Keamanan** | Terisolasi hanya di 1 Shared Drive tersebut | Terpusat di Admin Console, bisa simpan ke My Drive akun arsip atau Shared Drive |
| **Rekomendasi** | Cocok jika punya fitur Shared Drive (Business Standard+) | Cocok untuk semua paket Google Workspace (termasuk Business Starter) |

---

## Langkah 1 — Siapkan Folder di Google Drive

1. Login ke [drive.google.com](https://drive.google.com) memakai akun Google Workspace Anda (misal akun khusus arsip SAPA atau akun admin).
2. Buat folder khusus:
   - **Jika memakai Cara A (Shared Drive):** klik **Shared drives (Drive bersama) → New**, beri nama misalnya `SAPA-Bukti-ReqBatal`.
   - **Jika memakai Cara B (My Drive biasa):** klik **+ New → New folder**, beri nama `SAPA-Bukti-ReqBatal`.
3. Buka folder tersebut lalu lihat alamat URL di browser Anda:
   ```text
   https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz123456
                                          └───────── INI FOLDER ID ─────────┘
   ```
4. **Salin dan catat `Folder ID`** tersebut (teks acak setelah `/folders/`).

---

## Langkah 2 — Buat Project & Aktifkan Google Drive API

1. Buka [Google Cloud Console](https://console.cloud.google.com/) dan pastikan Anda login dengan akun Google Workspace yang sama.
2. Di bagian atas klik **Select a project → New Project**:
   - **Project name:** `sapa-workspace-storage`
   - **Organization / Location:** biarkan sesuai organisasi Google Workspace Anda.
   - Klik **Create**.
3. Setelah project aktif, buka menu kiri **APIs & Services → Library**.
4. Ketik **`Google Drive API`** di kotak pencarian → klik hasilnya → klik tombol biru **ENABLE**.

---

## Langkah 3 — Buat Service Account & Unduh Kunci JSON

**Service Account** adalah akun mesin (robot) yang dipakai oleh backend Rust untuk mengunggah gambar secara otomatis.

1. Di Google Cloud Console, buka menu kiri **IAM & Admin → Service Accounts**.
2. Klik **+ CREATE SERVICE ACCOUNT**:
   - **Service account name:** `sapa-drive-uploader`
   - **Service account description:** `Uploader bukti REQ BATAL TemPad-SAPA ke Google Drive`
   - Klik **CREATE AND CONTINUE** → pada bagian *Grant access / Grant users access* biarkan kosong lalu klik **DONE**.
3. Klik nama Service Account `sapa-drive-uploader@...iam.gserviceaccount.com` yang baru dibuat:
   - Masuk ke tab **DETAILS**, cari dan catat **Unique ID** (berupa angka panjang ~21 digit, contoh: `108234567890123456789`). Angka ini dipakai di Langkah 4 jika memilih Cara B.
   - Masuk ke tab **KEYS → ADD KEY → Create new key**.
   - Pilih tipe **JSON**, lalu klik **CREATE**.
4. File `.json` akan terunduh otomatis ke laptop Anda.

> [!CAUTION]
> **Jaga kerahasiaan file JSON ini!**
> File JSON berisi `private_key`. **Jangan pernah** meng-upload atau melakukan `git push` file JSON ini ke GitHub. Simpan di tempat aman dan nantinya cukup masukkan lewat Railway Variables.

---

## Langkah 4 — Berikan Izin Akses di Google Workspace

Pilih **Cara A** (jika pakai Shared Drive) atau **Cara B** (jika memakai **Super Admin Domain-Wide Delegation**).

### Cara A — Menggunakan Shared Drive (Tanpa Konfigurasi Admin Console)
1. Kembali ke Google Drive dan buka **Shared Drive `SAPA-Bukti-ReqBatal`**.
2. Klik **Manage members (Kelola anggota)**.
3. Tempel alamat **`client_email`** dari file JSON (bentuknya `sapa-drive-uploader@....iam.gserviceaccount.com`).
4. Ubah perannya menjadi **Content manager (Pengelola konten)**.
5. Hilangkan centang *Notify people* lalu klik **Share / Bagikan**. Selesai!

### Cara B — Menggunakan Hak Super Admin (Domain-Wide Delegation)
Gunakan cara ini bila ingin mengunggah ke folder Google Drive biasa milik akun Workspace atau ingin kendali penuh dari panel Super Admin:

1. Login ke [Google Admin Console](https://admin.google.com) menggunakan akun **Super Admin Google Workspace**.
2. Buka menu **Security → Access and data control → API controls**.
3. Gulir ke bagian paling bawah pada kotak **Domain wide delegation**, lalu klik **MANAGE DOMAIN WIDE DELEGATION**.
4. Klik tombol **Add new**:
   - **Client ID:** Masukkan **Unique ID** (21 digit angka) yang Anda catat dari tab *Details* Service Account pada Langkah 3.
   - **OAuth Scopes (comma-delimited):** Tempel scope berikut:
     ```text
     https://www.googleapis.com/auth/drive.file
     ```
     *(Gunakan `https://www.googleapis.com/auth/drive.file` agar aplikasi hanya mengakses file & folder yang dikelolanya sendiri sehingga paling aman. Jika folder sudah ada dan milik akun delegasi tanpa dibuat oleh aplikasi, gunakan `https://www.googleapis.com/auth/drive`.)*
5. Klik **AUTHORIZE**.
6. Jika folder ada di My Drive akun lain/arsip, pastikan akun email target delegasi (misal `sapa-arsip@domainanda.com`) memiliki akses **Editor** ke folder Langkah 1.

---

## Langkah 5 — Siapkan Variabel untuk Railway & Lokal

Nantinya pada **Tahap 2 (Integrasi Backend Rust)**, Anda hanya perlu memasukkan **4 variabel berikut** ke menu **Variables** di Railway (`TemPad-SAPA` & `MONITORING-SAPA-Evo`) dan file `.env` lokal.

Agar `private_key` dari file JSON tidak bermasalah soal baris baru (`\n`) saat ditempel ke Railway, sangat disarankan mengonversi isi file `.json` menjadi satu baris **Base64**.

### Cara Mengubah File JSON Menjadi 1 Baris Base64 di Terminal (Mac/Linux):
```bash
base64 -i path/ke/file-service-account.json | tr -d '\n'
```
*(Salin seluruh teks hasil perintah di atas).*

### Daftar Variabel Environment Nanti:
```env
# 1. Isi file JSON Service Account yang sudah di-encode ke Base64
GOOGLE_SERVICE_ACCOUNT_JSON_BASE64=eyJ0eXBlIjoi...

# 2. ID Folder tujuan di Google Drive (dari Langkah 1)
GOOGLE_DRIVE_FOLDER_ID=1AbCdEfGhIjKlMnOpQrStUvWxYz123456

# 3. Email akun Google Workspace yang didelegasikan (WAJIB untuk Cara B; kosongkan jika Cara A)
GOOGLE_WORKSPACE_IMPERSONATE_EMAIL=sapa-arsip@domainanda.com

# 4. Mode otorisasi (auto / shared_drive / dwd)
GOOGLE_DRIVE_AUTH_MODE=dwd
```

---

## Langkah 6 — Checklist Siap Lanjut ke Tahap Backend

Sebelum meminta saya menyambungkan upload bukti secara penuh ke backend Rust + Google Drive + Supabase pada tahap berikutnya, pastikan 4 hal ini sudah siap:

- [ ] **Google Drive API** sudah status *Enabled* di Google Cloud Console.
- [ ] File **JSON Service Account** sudah terunduh dan aman di komputer Anda (jangan dikirim ke repo GitHub).
- [ ] **Domain-Wide Delegation** di `admin.google.com` sudah di-Authorize (Cara B) **atau** Service Account sudah jadi *Content Manager* di Shared Drive (Cara A).
- [ ] Anda sudah memegang **4 informasi ini**:
  1. `GOOGLE_DRIVE_FOLDER_ID`
  2. `GOOGLE_WORKSPACE_IMPERSONATE_EMAIL` *(jika Cara B)*
  3. Status pilihan cara: **Shared Drive (Cara A)** atau **Domain-Wide Delegation (Cara B)**
  4. Nilai Base64 / JSON saat siap dipasang ke Railway Variables

Setelah keempat poin di atas siap, backend Rust (`backend-rust/`) tinggal ditambahkan modul penukar token JWT OAuth2 Google (`RS256` -> `access_token`) + upload multipart ke `https://www.googleapis.com/upload/drive/v3/files`, lalu menyimpan tautan bukti ke Supabase agar tampil otomatis di menu **Pengajuan AC/AM (`/pengajuan/`)** pada `MONITORING-SAPA-Evo`.
