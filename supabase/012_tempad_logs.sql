-- ============================================================================
-- TemPad-SAPA — Migrasi 012: Log Audit Lapangan & Index Supervisi AC/AM/Toko
-- Jalankan script ini di Supabase SQL Editor milik project SistemSAPA
-- ============================================================================

-- 1. Tabel log riwayat laporan dari Toko / AC / AM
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
  submitted_jumlah_personil integer,
  submitted_grouping text,
  submitted_kendala text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tempad_logs_lookup
  ON public.tempad_submission_logs (tanggal, kode_toko, shipment, created_at DESC);

ALTER TABLE public.tempad_submission_logs ENABLE ROW LEVEL SECURITY;

GRANT USAGE ON SCHEMA public TO service_role;
GRANT ALL PRIVILEGES ON TABLE public.tempad_submission_logs TO service_role;

-- 2. Index pendukung agar query portal Toko & AC/AM tetap cepat (< 100 ms)
CREATE INDEX IF NOT EXISTS idx_monitoring_toko_tanggal
  ON public.monitoring_tickets (tanggal DESC, kode_toko);

CREATE INDEX IF NOT EXISTS idx_monitoring_ac_lookup
  ON public.monitoring_tickets (tanggal DESC, cabang, nama_ac);

CREATE INDEX IF NOT EXISTS idx_monitoring_am_lookup
  ON public.monitoring_tickets (tanggal DESC, cabang, nama_am);
