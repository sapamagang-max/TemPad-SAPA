-- ============================================================================
-- Migrasi 015: Snapshot Per-Shipment Real-Time, Covering Indexes & Fast RPC
-- Tujuan:
-- 1. Menghilangkan 2x full-day scan + DISTINCT ON sort di monitoring_tickets
--    dengan tabel snapshot `monitoring_shipment_latest` (1 baris per shipment/hari)
--    yang otomatis tersinkron lewat trigger INSERT/UPDATE/DELETE.
-- 2. Menambahkan index fungsional LOWER(nama_ac) / LOWER(nama_am) agar query
--    TemPad-SAPA memakai Index Scan (< 5 ms), bukan Sequential Scan.
-- 3. Menyatukan 13 query Bento Home menjadi 1 RPC `get_pic_bento_summary`
--    sekaligus memperbaiki bug hitungan ganda DS/REG & SLA lintas jam.
-- 4. Menambahkan dukungan filter sumber TemPad-SAPA (p_source) langsung di SQL
--    sehingga tidak terpotong batas 5.000 baris.
-- 5. Menyertakan `tempad_submission_logs` dalam cleanup storage.
--
-- Jalankan script ini di Supabase SQL Editor (Project -> SQL Editor -> New Query).
-- Aman dijalankan ulang (idempotent).
-- ============================================================================

-- 1. Helper normalisasi jam ("8.00" / "08:00" -> "08:00") untuk pengurutan akurat
CREATE OR REPLACE FUNCTION public.normalize_jam_key(p_jam TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE
    WHEN p_jam IS NULL OR TRIM(p_jam) = '' THEN '00:00'
    WHEN TRIM(p_jam) ~ '^\d{1,2}[.:]\d{1,2}$' THEN
      LPAD(SPLIT_PART(REPLACE(TRIM(p_jam), '.', ':'), ':', 1), 2, '0')
      || ':' ||
      LPAD(SPLIT_PART(REPLACE(TRIM(p_jam), '.', ':'), ':', 2), 2, '0')
    ELSE REPLACE(TRIM(p_jam), '.', ':')
  END;
$$;

-- 2. Tabel Snapshot Terbaru Per Shipment Per Hari (10x lebih ringkas dari raw pulls)
CREATE TABLE IF NOT EXISTS public.monitoring_shipment_latest (
  tanggal DATE NOT NULL,
  tipe TEXT NOT NULL CHECK (tipe IN ('DS', 'REG')),
  shipment TEXT NOT NULL,

  latest_ticket_id BIGINT NOT NULL,
  jam TEXT NOT NULL,
  first_jam TEXT NOT NULL,
  last_jam TEXT NOT NULL,
  first_jam_sort TEXT NOT NULL,
  last_jam_sort TEXT NOT NULL,
  jam_count INTEGER NOT NULL DEFAULT 1,
  jam_history TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],

  kode_toko TEXT,
  nama_toko TEXT,
  cabang TEXT,
  region TEXT,
  nama_konsumen TEXT,
  payment TEXT,
  status_order_pusat TEXT,
  order_type TEXT,
  ship_date TEXT,
  ship_hour TEXT,
  sla TEXT,
  nama_ac TEXT,
  no_ac TEXT,
  nama_am TEXT,
  no_am TEXT,
  pod_ac TEXT,
  apv_am TEXT,
  pic TEXT,

  status TEXT NOT NULL DEFAULT 'Belum',
  kondisi_motor TEXT,
  jumlah_personil INTEGER,
  nama_pejabat TEXT,
  kendala TEXT,
  "grouping" TEXT,
  status_konfirmasi_toko TEXT,
  input_pusat_bantuan TEXT,
  kategori_pusat_bantuan TEXT,
  input_admin_tools TEXT,
  gli BOOLEAN NOT NULL DEFAULT false,

  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- Kolom precomputed untuk index cepat tanpa ekspresi berat di WHERE
  is_done BOOLEAN NOT NULL DEFAULT false,
  is_sampai_tujuan BOOLEAN NOT NULL DEFAULT false,
  update_source TEXT NOT NULL DEFAULT 'NONE',
  is_req_batal BOOLEAN NOT NULL DEFAULT false,

  PRIMARY KEY (tanggal, tipe, shipment)
);

ALTER TABLE public.monitoring_shipment_latest ENABLE ROW LEVEL SECURITY;

-- 3. Covering & Functional Indexes pada Snapshot + Raw + Logs
CREATE INDEX IF NOT EXISTS idx_msl_ticket_id
  ON public.monitoring_shipment_latest (latest_ticket_id);

CREATE INDEX IF NOT EXISTS idx_msl_date_sort
  ON public.monitoring_shipment_latest (
    tanggal DESC,
    last_jam_sort DESC,
    first_jam_sort DESC,
    nama_ac ASC,
    kode_toko ASC,
    shipment ASC
  );

CREATE INDEX IF NOT EXISTS idx_msl_date_pic_flags
  ON public.monitoring_shipment_latest (
    tanggal DESC,
    pic,
    is_sampai_tujuan,
    is_done,
    tipe,
    sla
  );

CREATE INDEX IF NOT EXISTS idx_msl_date_toko
  ON public.monitoring_shipment_latest (tanggal DESC, kode_toko);

CREATE INDEX IF NOT EXISTS idx_msl_date_ac_lower
  ON public.monitoring_shipment_latest (tanggal DESC, cabang, LOWER(nama_ac));

CREATE INDEX IF NOT EXISTS idx_msl_date_am_lower
  ON public.monitoring_shipment_latest (tanggal DESC, cabang, LOWER(nama_am));

CREATE INDEX IF NOT EXISTS idx_msl_date_source
  ON public.monitoring_shipment_latest (tanggal DESC, update_source, is_req_batal);

-- Index pendukung di tabel raw monitoring_tickets untuk multi-jam sync & carry-forward
CREATE INDEX IF NOT EXISTS idx_monitoring_ticket_sync
  ON public.monitoring_tickets (tanggal, tipe, shipment);

-- Index pendukung cleanup pada tempad_submission_logs (jika tabel sudah ada)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'tempad_submission_logs'
  ) THEN
    CREATE INDEX IF NOT EXISTS idx_tempad_logs_tanggal
      ON public.tempad_submission_logs (tanggal);
  END IF;
END;
$$;

-- 4. Fungsi Trigger Sinkronisasi Otomatis INSERT/UPDATE monitoring_tickets -> snapshot
CREATE OR REPLACE FUNCTION public.sync_monitoring_shipment_latest_upsert()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_jam_sort TEXT := public.normalize_jam_key(NEW.jam);
  v_is_done BOOLEAN := LOWER(COALESCE(NEW.status, 'belum')) IN ('selesai', 'done', 'closed');
  v_is_sampai BOOLEAN := LOWER(TRIM(COALESCE(NEW.status_order_pusat, ''))) = 'sampai tujuan';
  v_upd TEXT := UPPER(TRIM(COALESCE(NEW.updated_by, '')));
  v_source TEXT := CASE
    WHEN v_upd = '' THEN 'NONE'
    WHEN v_upd LIKE 'TOKO:%' THEN 'TOKO'
    WHEN v_upd LIKE 'AC:%' THEN 'AC'
    WHEN v_upd LIKE 'AM:%' THEN 'AM'
    ELSE 'HO'
  END;
  v_is_req_batal BOOLEAN := UPPER(TRIM(COALESCE(NEW.kendala, ''))) LIKE '[REQ BATAL]%';
BEGIN
  INSERT INTO public.monitoring_shipment_latest (
    tanggal, tipe, shipment,
    latest_ticket_id, jam, first_jam, last_jam, first_jam_sort, last_jam_sort,
    jam_count, jam_history,
    kode_toko, nama_toko, cabang, region, nama_konsumen, payment,
    status_order_pusat, order_type, ship_date, ship_hour, sla,
    nama_ac, no_ac, nama_am, no_am, pod_ac, apv_am, pic,
    status, kondisi_motor, jumlah_personil, nama_pejabat, kendala, grouping,
    status_konfirmasi_toko, input_pusat_bantuan, kategori_pusat_bantuan,
    input_admin_tools, gli, updated_by, updated_at,
    is_done, is_sampai_tujuan, update_source, is_req_batal
  ) VALUES (
    NEW.tanggal, NEW.tipe, NEW.shipment,
    NEW.id, NEW.jam, NEW.jam, NEW.jam, v_jam_sort, v_jam_sort,
    1, ARRAY[NEW.jam],
    NEW.kode_toko, NEW.nama_toko, NEW.cabang, NEW.region, NEW.nama_konsumen, NEW.payment,
    NEW.status_order_pusat, NEW.order_type, NEW.ship_date, NEW.ship_hour, NEW.sla,
    NEW.nama_ac, NEW.no_ac, NEW.nama_am, NEW.no_am, NEW.pod_ac, NEW.apv_am, NEW.pic,
    COALESCE(NEW.status, 'Belum'), NEW.kondisi_motor, NEW.jumlah_personil, NEW.nama_pejabat,
    NEW.kendala, NEW.grouping, NEW.status_konfirmasi_toko, NEW.input_pusat_bantuan,
    NEW.kategori_pusat_bantuan, NEW.input_admin_tools, COALESCE(NEW.gli, false),
    NEW.updated_by, COALESCE(NEW.updated_at, now()),
    v_is_done, v_is_sampai, v_source, v_is_req_batal
  )
  ON CONFLICT (tanggal, tipe, shipment) DO UPDATE
  SET
    first_jam = CASE
      WHEN v_jam_sort < public.monitoring_shipment_latest.first_jam_sort THEN NEW.jam
      ELSE public.monitoring_shipment_latest.first_jam
    END,
    first_jam_sort = LEAST(public.monitoring_shipment_latest.first_jam_sort, v_jam_sort),
    last_jam = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN NEW.jam
      ELSE public.monitoring_shipment_latest.last_jam
    END,
    last_jam_sort = GREATEST(public.monitoring_shipment_latest.last_jam_sort, v_jam_sort),
    jam_history = CASE
      WHEN NEW.jam = ANY(public.monitoring_shipment_latest.jam_history)
        THEN public.monitoring_shipment_latest.jam_history
      ELSE (
        SELECT ARRAY_AGG(j ORDER BY public.normalize_jam_key(j))
        FROM UNNEST(array_append(public.monitoring_shipment_latest.jam_history, NEW.jam)) AS j
      )
    END,
    jam_count = CASE
      WHEN NEW.jam = ANY(public.monitoring_shipment_latest.jam_history)
        THEN public.monitoring_shipment_latest.jam_count
      ELSE public.monitoring_shipment_latest.jam_count + 1
    END,

    -- Perbarui snapshot data Pusat bila baris ini lebih baru atau adalah baris snapshot saat ini
    latest_ticket_id = CASE
      WHEN v_jam_sort > public.monitoring_shipment_latest.last_jam_sort
        OR (v_jam_sort = public.monitoring_shipment_latest.last_jam_sort AND NEW.id >= public.monitoring_shipment_latest.latest_ticket_id)
        THEN NEW.id
      ELSE public.monitoring_shipment_latest.latest_ticket_id
    END,
    jam = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN NEW.jam
      ELSE public.monitoring_shipment_latest.jam
    END,
    kode_toko = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN COALESCE(NEW.kode_toko, public.monitoring_shipment_latest.kode_toko)
      ELSE public.monitoring_shipment_latest.kode_toko
    END,
    nama_toko = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN COALESCE(NEW.nama_toko, public.monitoring_shipment_latest.nama_toko)
      ELSE public.monitoring_shipment_latest.nama_toko
    END,
    cabang = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN COALESCE(NEW.cabang, public.monitoring_shipment_latest.cabang)
      ELSE public.monitoring_shipment_latest.cabang
    END,
    region = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN COALESCE(NEW.region, public.monitoring_shipment_latest.region)
      ELSE public.monitoring_shipment_latest.region
    END,
    nama_konsumen = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN COALESCE(NEW.nama_konsumen, public.monitoring_shipment_latest.nama_konsumen)
      ELSE public.monitoring_shipment_latest.nama_konsumen
    END,
    payment = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN COALESCE(NEW.payment, public.monitoring_shipment_latest.payment)
      ELSE public.monitoring_shipment_latest.payment
    END,
    status_order_pusat = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN NEW.status_order_pusat
      ELSE public.monitoring_shipment_latest.status_order_pusat
    END,
    is_sampai_tujuan = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN v_is_sampai
      ELSE public.monitoring_shipment_latest.is_sampai_tujuan
    END,
    order_type = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN COALESCE(NEW.order_type, public.monitoring_shipment_latest.order_type)
      ELSE public.monitoring_shipment_latest.order_type
    END,
    ship_date = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN COALESCE(NEW.ship_date, public.monitoring_shipment_latest.ship_date)
      ELSE public.monitoring_shipment_latest.ship_date
    END,
    ship_hour = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN COALESCE(NEW.ship_hour, public.monitoring_shipment_latest.ship_hour)
      ELSE public.monitoring_shipment_latest.ship_hour
    END,
    sla = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN NEW.sla
      ELSE public.monitoring_shipment_latest.sla
    END,
    nama_ac = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN COALESCE(NEW.nama_ac, public.monitoring_shipment_latest.nama_ac)
      ELSE public.monitoring_shipment_latest.nama_ac
    END,
    no_ac = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN COALESCE(NEW.no_ac, public.monitoring_shipment_latest.no_ac)
      ELSE public.monitoring_shipment_latest.no_ac
    END,
    nama_am = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN COALESCE(NEW.nama_am, public.monitoring_shipment_latest.nama_am)
      ELSE public.monitoring_shipment_latest.nama_am
    END,
    no_am = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN COALESCE(NEW.no_am, public.monitoring_shipment_latest.no_am)
      ELSE public.monitoring_shipment_latest.no_am
    END,
    pod_ac = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN COALESCE(NEW.pod_ac, public.monitoring_shipment_latest.pod_ac)
      ELSE public.monitoring_shipment_latest.pod_ac
    END,
    apv_am = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort THEN COALESCE(NEW.apv_am, public.monitoring_shipment_latest.apv_am)
      ELSE public.monitoring_shipment_latest.apv_am
    END,
    pic = CASE
      WHEN NEW.pic IS NOT NULL AND TRIM(NEW.pic) <> '' THEN NEW.pic
      ELSE public.monitoring_shipment_latest.pic
    END,

    -- Kolom operasional: selalu menang jika baris ini lebih baru / updated_by terisi / merupakan baris snapshot
    status = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort
        OR COALESCE(NEW.updated_at, now()) >= public.monitoring_shipment_latest.updated_at
        THEN COALESCE(NEW.status, 'Belum')
      ELSE public.monitoring_shipment_latest.status
    END,
    kondisi_motor = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort
        OR COALESCE(NEW.updated_at, now()) >= public.monitoring_shipment_latest.updated_at
        THEN NEW.kondisi_motor
      ELSE public.monitoring_shipment_latest.kondisi_motor
    END,
    jumlah_personil = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort
        OR COALESCE(NEW.updated_at, now()) >= public.monitoring_shipment_latest.updated_at
        THEN NEW.jumlah_personil
      ELSE public.monitoring_shipment_latest.jumlah_personil
    END,
    nama_pejabat = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort
        OR COALESCE(NEW.updated_at, now()) >= public.monitoring_shipment_latest.updated_at
        THEN NEW.nama_pejabat
      ELSE public.monitoring_shipment_latest.nama_pejabat
    END,
    kendala = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort
        OR COALESCE(NEW.updated_at, now()) >= public.monitoring_shipment_latest.updated_at
        THEN NEW.kendala
      ELSE public.monitoring_shipment_latest.kendala
    END,
    grouping = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort
        OR COALESCE(NEW.updated_at, now()) >= public.monitoring_shipment_latest.updated_at
        THEN NEW.grouping
      ELSE public.monitoring_shipment_latest.grouping
    END,
    status_konfirmasi_toko = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort
        OR COALESCE(NEW.updated_at, now()) >= public.monitoring_shipment_latest.updated_at
        THEN NEW.status_konfirmasi_toko
      ELSE public.monitoring_shipment_latest.status_konfirmasi_toko
    END,
    input_pusat_bantuan = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort
        OR COALESCE(NEW.updated_at, now()) >= public.monitoring_shipment_latest.updated_at
        THEN NEW.input_pusat_bantuan
      ELSE public.monitoring_shipment_latest.input_pusat_bantuan
    END,
    kategori_pusat_bantuan = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort
        OR COALESCE(NEW.updated_at, now()) >= public.monitoring_shipment_latest.updated_at
        THEN NEW.kategori_pusat_bantuan
      ELSE public.monitoring_shipment_latest.kategori_pusat_bantuan
    END,
    input_admin_tools = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort
        OR COALESCE(NEW.updated_at, now()) >= public.monitoring_shipment_latest.updated_at
        THEN NEW.input_admin_tools
      ELSE public.monitoring_shipment_latest.input_admin_tools
    END,
    gli = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort
        OR COALESCE(NEW.updated_at, now()) >= public.monitoring_shipment_latest.updated_at
        THEN COALESCE(NEW.gli, false)
      ELSE public.monitoring_shipment_latest.gli
    END,
    updated_by = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort
        OR COALESCE(NEW.updated_at, now()) >= public.monitoring_shipment_latest.updated_at
        THEN NEW.updated_by
      ELSE public.monitoring_shipment_latest.updated_by
    END,
    updated_at = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort
        OR COALESCE(NEW.updated_at, now()) >= public.monitoring_shipment_latest.updated_at
        THEN COALESCE(NEW.updated_at, now())
      ELSE public.monitoring_shipment_latest.updated_at
    END,
    is_done = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort
        OR COALESCE(NEW.updated_at, now()) >= public.monitoring_shipment_latest.updated_at
        THEN v_is_done
      ELSE public.monitoring_shipment_latest.is_done
    END,
    update_source = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort
        OR COALESCE(NEW.updated_at, now()) >= public.monitoring_shipment_latest.updated_at
        THEN v_source
      ELSE public.monitoring_shipment_latest.update_source
    END,
    is_req_batal = CASE
      WHEN v_jam_sort >= public.monitoring_shipment_latest.last_jam_sort
        OR COALESCE(NEW.updated_at, now()) >= public.monitoring_shipment_latest.updated_at
        THEN v_is_req_batal
      ELSE public.monitoring_shipment_latest.is_req_batal
    END;

  RETURN NEW;
END;
$$;

-- Trigger DELETE agar penghapusan parsial tetap akurat
CREATE OR REPLACE FUNCTION public.sync_monitoring_shipment_latest_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_latest public.monitoring_tickets%ROWTYPE;
  v_first_jam TEXT;
  v_last_jam TEXT;
  v_jam_history TEXT[];
  v_upd TEXT;
BEGIN
  IF current_setting('sapa.skip_delete_sync', true) = 'on' THEN
    RETURN OLD;
  END IF;

  SELECT *
  INTO v_latest
  FROM public.monitoring_tickets t
  WHERE t.tanggal = OLD.tanggal
    AND t.tipe = OLD.tipe
    AND t.shipment = OLD.shipment
  ORDER BY public.normalize_jam_key(t.jam) DESC, t.id DESC
  LIMIT 1;

  IF NOT FOUND THEN
    DELETE FROM public.monitoring_shipment_latest
    WHERE tanggal = OLD.tanggal
      AND tipe = OLD.tipe
      AND shipment = OLD.shipment;
    RETURN OLD;
  END IF;

  SELECT
    MIN(t.jam),
    MAX(t.jam),
    ARRAY_AGG(DISTINCT t.jam ORDER BY public.normalize_jam_key(t.jam))
  INTO v_first_jam, v_last_jam, v_jam_history
  FROM public.monitoring_tickets t
  WHERE t.tanggal = OLD.tanggal
    AND t.tipe = OLD.tipe
    AND t.shipment = OLD.shipment;

  v_upd := UPPER(TRIM(COALESCE(v_latest.updated_by, '')));

  UPDATE public.monitoring_shipment_latest
  SET
    latest_ticket_id = v_latest.id,
    jam = v_latest.jam,
    first_jam = COALESCE(v_first_jam, v_latest.jam),
    last_jam = COALESCE(v_last_jam, v_latest.jam),
    first_jam_sort = public.normalize_jam_key(COALESCE(v_first_jam, v_latest.jam)),
    last_jam_sort = public.normalize_jam_key(COALESCE(v_last_jam, v_latest.jam)),
    jam_count = COALESCE(cardinality(v_jam_history), 1),
    jam_history = COALESCE(v_jam_history, ARRAY[v_latest.jam]),
    kode_toko = v_latest.kode_toko,
    nama_toko = v_latest.nama_toko,
    cabang = v_latest.cabang,
    region = v_latest.region,
    nama_konsumen = v_latest.nama_konsumen,
    payment = v_latest.payment,
    status_order_pusat = v_latest.status_order_pusat,
    order_type = v_latest.order_type,
    ship_date = v_latest.ship_date,
    ship_hour = v_latest.ship_hour,
    sla = v_latest.sla,
    nama_ac = v_latest.nama_ac,
    no_ac = v_latest.no_ac,
    nama_am = v_latest.nama_am,
    no_am = v_latest.no_am,
    pod_ac = v_latest.pod_ac,
    apv_am = v_latest.apv_am,
    pic = v_latest.pic,
    status = COALESCE(v_latest.status, 'Belum'),
    kondisi_motor = v_latest.kondisi_motor,
    jumlah_personil = v_latest.jumlah_personil,
    nama_pejabat = v_latest.nama_pejabat,
    kendala = v_latest.kendala,
    grouping = v_latest.grouping,
    status_konfirmasi_toko = v_latest.status_konfirmasi_toko,
    input_pusat_bantuan = v_latest.input_pusat_bantuan,
    kategori_pusat_bantuan = v_latest.kategori_pusat_bantuan,
    input_admin_tools = v_latest.input_admin_tools,
    gli = COALESCE(v_latest.gli, false),
    updated_by = v_latest.updated_by,
    updated_at = COALESCE(v_latest.updated_at, now()),
    is_done = LOWER(COALESCE(v_latest.status, 'belum')) IN ('selesai', 'done', 'closed'),
    is_sampai_tujuan = LOWER(TRIM(COALESCE(v_latest.status_order_pusat, ''))) = 'sampai tujuan',
    update_source = CASE
      WHEN v_upd = '' THEN 'NONE'
      WHEN v_upd LIKE 'TOKO:%' THEN 'TOKO'
      WHEN v_upd LIKE 'AC:%' THEN 'AC'
      WHEN v_upd LIKE 'AM:%' THEN 'AM'
      ELSE 'HO'
    END,
    is_req_batal = UPPER(TRIM(COALESCE(v_latest.kendala, ''))) LIKE '[REQ BATAL]%'
  WHERE tanggal = OLD.tanggal
    AND tipe = OLD.tipe
    AND shipment = OLD.shipment;

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_monitoring_tickets_sync_upsert ON public.monitoring_tickets;
CREATE TRIGGER trg_monitoring_tickets_sync_upsert
  AFTER INSERT OR UPDATE ON public.monitoring_tickets
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_monitoring_shipment_latest_upsert();

DROP TRIGGER IF EXISTS trg_monitoring_tickets_sync_delete ON public.monitoring_tickets;
CREATE TRIGGER trg_monitoring_tickets_sync_delete
  AFTER DELETE ON public.monitoring_tickets
  FOR EACH ROW
  EXECUTE FUNCTION public.sync_monitoring_shipment_latest_delete();

-- 5. Backfill Data Existing ke monitoring_shipment_latest (sekali jalan, idempotent)
WITH span AS (
  SELECT
    t.tanggal,
    t.tipe,
    t.shipment,
    (ARRAY_AGG(t.jam ORDER BY public.normalize_jam_key(t.jam) ASC))[1] AS first_jam,
    (ARRAY_AGG(t.jam ORDER BY public.normalize_jam_key(t.jam) DESC))[1] AS last_jam,
    ARRAY_AGG(DISTINCT t.jam ORDER BY t.jam) AS raw_jams
  FROM public.monitoring_tickets t
  GROUP BY t.tanggal, t.tipe, t.shipment
),
latest AS (
  SELECT DISTINCT ON (t.tanggal, t.tipe, t.shipment)
    t.*,
    s.first_jam,
    s.last_jam,
    (
      SELECT ARRAY_AGG(j ORDER BY public.normalize_jam_key(j))
      FROM UNNEST(s.raw_jams) AS j
    ) AS jam_history
  FROM public.monitoring_tickets t
  JOIN span s
    ON s.tanggal = t.tanggal AND s.tipe = t.tipe AND s.shipment = t.shipment
  ORDER BY
    t.tanggal,
    t.tipe,
    t.shipment,
    public.normalize_jam_key(t.jam) DESC,
    t.id DESC
)
INSERT INTO public.monitoring_shipment_latest (
  tanggal, tipe, shipment,
  latest_ticket_id, jam, first_jam, last_jam, first_jam_sort, last_jam_sort,
  jam_count, jam_history,
  kode_toko, nama_toko, cabang, region, nama_konsumen, payment,
  status_order_pusat, order_type, ship_date, ship_hour, sla,
  nama_ac, no_ac, nama_am, no_am, pod_ac, apv_am, pic,
  status, kondisi_motor, jumlah_personil, nama_pejabat, kendala, grouping,
  status_konfirmasi_toko, input_pusat_bantuan, kategori_pusat_bantuan,
  input_admin_tools, gli, updated_by, updated_at,
  is_done, is_sampai_tujuan, update_source, is_req_batal
)
SELECT
  l.tanggal, l.tipe, l.shipment,
  l.id, l.jam, l.first_jam, l.last_jam,
  public.normalize_jam_key(l.first_jam),
  public.normalize_jam_key(l.last_jam),
  COALESCE(cardinality(l.jam_history), 1),
  COALESCE(l.jam_history, ARRAY[l.jam]),
  l.kode_toko, l.nama_toko, l.cabang, l.region, l.nama_konsumen, l.payment,
  l.status_order_pusat, l.order_type, l.ship_date, l.ship_hour, l.sla,
  l.nama_ac, l.no_ac, l.nama_am, l.no_am, l.pod_ac, l.apv_am, l.pic,
  COALESCE(l.status, 'Belum'), l.kondisi_motor, l.jumlah_personil, l.nama_pejabat,
  l.kendala, l.grouping, l.status_konfirmasi_toko, l.input_pusat_bantuan,
  l.kategori_pusat_bantuan, l.input_admin_tools, COALESCE(l.gli, false),
  l.updated_by, COALESCE(l.updated_at, now()),
  LOWER(COALESCE(l.status, 'belum')) IN ('selesai', 'done', 'closed'),
  LOWER(TRIM(COALESCE(l.status_order_pusat, ''))) = 'sampai tujuan',
  CASE
    WHEN NULLIF(TRIM(COALESCE(l.updated_by, '')), '') IS NULL THEN 'NONE'
    WHEN UPPER(TRIM(l.updated_by)) LIKE 'TOKO:%' THEN 'TOKO'
    WHEN UPPER(TRIM(l.updated_by)) LIKE 'AC:%' THEN 'AC'
    WHEN UPPER(TRIM(l.updated_by)) LIKE 'AM:%' THEN 'AM'
    ELSE 'HO'
  END,
  UPPER(TRIM(COALESCE(l.kendala, ''))) LIKE '[REQ BATAL]%'
FROM latest l
ON CONFLICT (tanggal, tipe, shipment) DO UPDATE
SET
  latest_ticket_id = EXCLUDED.latest_ticket_id,
  jam = EXCLUDED.jam,
  first_jam = EXCLUDED.first_jam,
  last_jam = EXCLUDED.last_jam,
  first_jam_sort = EXCLUDED.first_jam_sort,
  last_jam_sort = EXCLUDED.last_jam_sort,
  jam_count = EXCLUDED.jam_count,
  jam_history = EXCLUDED.jam_history,
  kode_toko = EXCLUDED.kode_toko,
  nama_toko = EXCLUDED.nama_toko,
  cabang = EXCLUDED.cabang,
  region = EXCLUDED.region,
  nama_konsumen = EXCLUDED.nama_konsumen,
  payment = EXCLUDED.payment,
  status_order_pusat = EXCLUDED.status_order_pusat,
  order_type = EXCLUDED.order_type,
  ship_date = EXCLUDED.ship_date,
  ship_hour = EXCLUDED.ship_hour,
  sla = EXCLUDED.sla,
  nama_ac = EXCLUDED.nama_ac,
  no_ac = EXCLUDED.no_ac,
  nama_am = EXCLUDED.nama_am,
  no_am = EXCLUDED.no_am,
  pod_ac = EXCLUDED.pod_ac,
  apv_am = EXCLUDED.apv_am,
  pic = EXCLUDED.pic,
  status = EXCLUDED.status,
  kondisi_motor = EXCLUDED.kondisi_motor,
  jumlah_personil = EXCLUDED.jumlah_personil,
  nama_pejabat = EXCLUDED.nama_pejabat,
  kendala = EXCLUDED.kendala,
  grouping = EXCLUDED.grouping,
  status_konfirmasi_toko = EXCLUDED.status_konfirmasi_toko,
  input_pusat_bantuan = EXCLUDED.input_pusat_bantuan,
  kategori_pusat_bantuan = EXCLUDED.kategori_pusat_bantuan,
  input_admin_tools = EXCLUDED.input_admin_tools,
  gli = EXCLUDED.gli,
  updated_by = EXCLUDED.updated_by,
  updated_at = EXCLUDED.updated_at,
  is_done = EXCLUDED.is_done,
  is_sampai_tujuan = EXCLUDED.is_sampai_tujuan,
  update_source = EXCLUDED.update_source,
  is_req_batal = EXCLUDED.is_req_batal;

-- 6. RPC Bento Home 1-Query (menggantikan 13 query & memperbaiki double-count DS/REG/SLA)
CREATE OR REPLACE FUNCTION public.get_pic_bento_summary(
  p_tanggal DATE,
  p_pic TEXT
)
RETURNS JSONB
LANGUAGE sql
STABLE
AS $$
  WITH my_rows AS (
    SELECT tipe, sla, is_done
    FROM public.monitoring_shipment_latest
    WHERE tanggal = p_tanggal
      AND UPPER(TRIM(COALESCE(pic, ''))) = UPPER(TRIM(COALESCE(p_pic, '')))
  ),
  nat AS (
    SELECT
      COUNT(*)::BIGINT AS total_all,
      COUNT(*) FILTER (WHERE NOT is_done)::BIGINT AS pending_all
    FROM public.monitoring_shipment_latest
    WHERE tanggal = p_tanggal
  ),
  sla_agg AS (
    SELECT sla, COUNT(*)::BIGINT AS cnt
    FROM my_rows
    WHERE NOT is_done AND sla IS NOT NULL
    GROUP BY sla
  )
  SELECT jsonb_build_object(
    'myTotalTickets', (SELECT COUNT(*)::BIGINT FROM my_rows),
    'myPendingTickets', (SELECT COUNT(*) FILTER (WHERE NOT is_done)::BIGINT FROM my_rows),
    'myDoneTickets', (SELECT COUNT(*) FILTER (WHERE is_done)::BIGINT FROM my_rows),
    'myDsTickets', (SELECT COUNT(*) FILTER (WHERE tipe = 'DS')::BIGINT FROM my_rows),
    'myRegTickets', (SELECT COUNT(*) FILTER (WHERE tipe = 'REG')::BIGINT FROM my_rows),
    'nationalTotalTickets', (SELECT total_all FROM nat),
    'nationalPendingTickets', (SELECT pending_all FROM nat),
    'slaCounts', COALESCE((SELECT jsonb_object_agg(sla, cnt) FROM sla_agg), '{}'::jsonb)
  );
$$;

-- 7. Percepat RPC Monitoring dengan membaca langsung dari monitoring_shipment_latest
DROP FUNCTION IF EXISTS public.get_pic_recap(DATE, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.get_pic_recap(DATE, TEXT, TEXT, BOOLEAN);

CREATE OR REPLACE FUNCTION public.get_pic_recap(
  p_tanggal DATE,
  p_tipe TEXT DEFAULT NULL,
  p_jam TEXT DEFAULT NULL,
  p_hide_sampai_tujuan BOOLEAN DEFAULT true
)
RETURNS TABLE (
  pic TEXT,
  total_tiket BIGINT,
  pending_tiket BIGINT,
  selesai_tiket BIGINT
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    COALESCE(NULLIF(TRIM(m.pic), ''), 'Belum Dipetakan') AS pic,
    COUNT(*)::BIGINT AS total_tiket,
    COUNT(*) FILTER (WHERE NOT m.is_done)::BIGINT AS pending_tiket,
    COUNT(*) FILTER (WHERE m.is_done)::BIGINT AS selesai_tiket
  FROM public.monitoring_shipment_latest m
  WHERE m.tanggal = p_tanggal
    AND (p_tipe IS NULL OR p_tipe = '' OR p_tipe = 'ALL' OR m.tipe = p_tipe)
    AND (p_jam IS NULL OR p_jam = '' OR p_jam = 'ALL' OR p_jam = ANY(m.jam_history))
    AND (NOT p_hide_sampai_tujuan OR NOT m.is_sampai_tujuan)
  GROUP BY COALESCE(NULLIF(TRIM(m.pic), ''), 'Belum Dipetakan')
  ORDER BY pending_tiket DESC, total_tiket DESC, pic ASC;
$$;

CREATE OR REPLACE FUNCTION public.get_branch_store_stats(p_tanggal DATE)
RETURNS TABLE (
  cabang TEXT,
  total_toko BIGINT,
  ds_toko BIGINT,
  reg_toko BIGINT,
  total_tiket BIGINT,
  pending_tiket BIGINT
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    UPPER(TRIM(m.cabang)) AS cabang,
    COUNT(DISTINCT NULLIF(TRIM(m.kode_toko), ''))::BIGINT AS total_toko,
    COUNT(DISTINCT NULLIF(TRIM(m.kode_toko), '')) FILTER (WHERE m.tipe = 'DS')::BIGINT AS ds_toko,
    COUNT(DISTINCT NULLIF(TRIM(m.kode_toko), '')) FILTER (WHERE m.tipe = 'REG')::BIGINT AS reg_toko,
    COUNT(*)::BIGINT AS total_tiket,
    COUNT(*) FILTER (WHERE NOT m.is_done)::BIGINT AS pending_tiket
  FROM public.monitoring_shipment_latest m
  WHERE m.tanggal = p_tanggal
    AND m.cabang IS NOT NULL
    AND TRIM(m.cabang) <> ''
  GROUP BY UPPER(TRIM(m.cabang))
  ORDER BY cabang ASC;
$$;

DROP FUNCTION IF EXISTS public.get_monitoring_ac_recap(DATE, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER);
DROP FUNCTION IF EXISTS public.get_monitoring_ac_recap(DATE, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, BOOLEAN);

CREATE OR REPLACE FUNCTION public.get_monitoring_ac_recap(
  p_tanggal DATE,
  p_tipe TEXT DEFAULT NULL,
  p_jam TEXT DEFAULT NULL,
  p_sla TEXT DEFAULT NULL,
  p_status TEXT DEFAULT NULL,
  p_pic TEXT DEFAULT NULL,
  p_q TEXT DEFAULT NULL,
  p_limit INTEGER DEFAULT 25,
  p_offset INTEGER DEFAULT 0,
  p_hide_sampai_tujuan BOOLEAN DEFAULT true
)
RETURNS TABLE (
  nama_ac TEXT,
  no_ac TEXT,
  cabang TEXT,
  pic TEXT,
  total_toko BIGINT,
  total_shipment BIGINT,
  pending_shipment BIGINT,
  selesai_shipment BIGINT,
  ds_shipment BIGINT,
  reg_shipment BIGINT,
  max_sla TEXT,
  first_jam TEXT,
  last_jam TEXT,
  total_groups BIGINT
)
LANGUAGE sql
STABLE
AS $$
  WITH grouped AS (
    SELECT
      COALESCE(NULLIF(TRIM(f.nama_ac), ''), 'Tanpa Nama AC') AS nama_ac,
      MAX(NULLIF(TRIM(f.no_ac), '')) AS no_ac,
      COALESCE(NULLIF(TRIM(f.cabang), ''), '-') AS cabang,
      COALESCE(MAX(NULLIF(TRIM(f.pic), '')), 'Belum Dipetakan') AS pic,
      COUNT(DISTINCT NULLIF(TRIM(f.kode_toko), ''))::BIGINT AS total_toko,
      COUNT(*)::BIGINT AS total_shipment,
      COUNT(*) FILTER (WHERE NOT f.is_done)::BIGINT AS pending_shipment,
      COUNT(*) FILTER (WHERE f.is_done)::BIGINT AS selesai_shipment,
      COUNT(*) FILTER (WHERE f.tipe = 'DS')::BIGINT AS ds_shipment,
      COUNT(*) FILTER (WHERE f.tipe = 'REG')::BIGINT AS reg_shipment,
      MAX(NULLIF(TRIM(f.sla), '')) AS max_sla,
      MIN(f.first_jam) AS first_jam,
      MAX(f.last_jam) AS last_jam
    FROM public.monitoring_shipment_latest f
    WHERE f.tanggal = p_tanggal
      AND (NOT p_hide_sampai_tujuan OR NOT f.is_sampai_tujuan)
      AND (p_tipe IS NULL OR p_tipe = '' OR p_tipe = 'ALL' OR f.tipe = p_tipe)
      AND (p_jam IS NULL OR p_jam = '' OR p_jam = 'ALL' OR p_jam = ANY(f.jam_history))
      AND (p_sla IS NULL OR p_sla = '' OR p_sla = 'ALL' OR f.sla = p_sla)
      AND (p_status IS NULL OR p_status = '' OR p_status = 'ALL' OR f.status = p_status)
      AND (
        p_pic IS NULL OR p_pic = '' OR p_pic = 'ALL'
        OR (p_pic = 'Belum Dipetakan' AND (f.pic IS NULL OR TRIM(f.pic) = ''))
        OR f.pic = p_pic
      )
      AND (
        p_q IS NULL OR TRIM(p_q) = ''
        OR f.nama_ac ILIKE '%' || TRIM(p_q) || '%'
        OR f.cabang ILIKE '%' || TRIM(p_q) || '%'
        OR f.kode_toko ILIKE '%' || TRIM(p_q) || '%'
        OR f.nama_toko ILIKE '%' || TRIM(p_q) || '%'
        OR f.shipment ILIKE '%' || TRIM(p_q) || '%'
      )
    GROUP BY
      COALESCE(NULLIF(TRIM(f.nama_ac), ''), 'Tanpa Nama AC'),
      COALESCE(NULLIF(TRIM(f.cabang), ''), '-')
  )
  SELECT
    g.*,
    COUNT(*) OVER()::BIGINT AS total_groups
  FROM grouped g
  ORDER BY g.pending_shipment DESC, g.total_shipment DESC, g.nama_ac ASC
  LIMIT GREATEST(1, LEAST(p_limit, 100))
  OFFSET GREATEST(0, p_offset);
$$;

DROP FUNCTION IF EXISTS public.get_monitoring_store_recap(DATE, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER);
DROP FUNCTION IF EXISTS public.get_monitoring_store_recap(DATE, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, BOOLEAN);

CREATE OR REPLACE FUNCTION public.get_monitoring_store_recap(
  p_tanggal DATE,
  p_tipe TEXT DEFAULT NULL,
  p_jam TEXT DEFAULT NULL,
  p_sla TEXT DEFAULT NULL,
  p_status TEXT DEFAULT NULL,
  p_pic TEXT DEFAULT NULL,
  p_q TEXT DEFAULT NULL,
  p_limit INTEGER DEFAULT 25,
  p_offset INTEGER DEFAULT 0,
  p_hide_sampai_tujuan BOOLEAN DEFAULT true
)
RETURNS TABLE (
  kode_toko TEXT,
  nama_toko TEXT,
  cabang TEXT,
  nama_ac TEXT,
  no_ac TEXT,
  nama_am TEXT,
  no_am TEXT,
  pic TEXT,
  total_shipment BIGINT,
  pending_shipment BIGINT,
  selesai_shipment BIGINT,
  ds_shipment BIGINT,
  reg_shipment BIGINT,
  max_sla TEXT,
  first_jam TEXT,
  last_jam TEXT,
  total_groups BIGINT
)
LANGUAGE sql
STABLE
AS $$
  WITH grouped AS (
    SELECT
      COALESCE(NULLIF(TRIM(f.kode_toko), ''), '-') AS kode_toko,
      COALESCE(MAX(NULLIF(TRIM(f.nama_toko), '')), '-') AS nama_toko,
      COALESCE(NULLIF(TRIM(f.cabang), ''), '-') AS cabang,
      COALESCE(MAX(NULLIF(TRIM(f.nama_ac), '')), '-') AS nama_ac,
      MAX(NULLIF(TRIM(f.no_ac), '')) AS no_ac,
      COALESCE(MAX(NULLIF(TRIM(f.nama_am), '')), '-') AS nama_am,
      MAX(NULLIF(TRIM(f.no_am), '')) AS no_am,
      COALESCE(MAX(NULLIF(TRIM(f.pic), '')), 'Belum Dipetakan') AS pic,
      COUNT(*)::BIGINT AS total_shipment,
      COUNT(*) FILTER (WHERE NOT f.is_done)::BIGINT AS pending_shipment,
      COUNT(*) FILTER (WHERE f.is_done)::BIGINT AS selesai_shipment,
      COUNT(*) FILTER (WHERE f.tipe = 'DS')::BIGINT AS ds_shipment,
      COUNT(*) FILTER (WHERE f.tipe = 'REG')::BIGINT AS reg_shipment,
      MAX(NULLIF(TRIM(f.sla), '')) AS max_sla,
      MIN(f.first_jam) AS first_jam,
      MAX(f.last_jam) AS last_jam
    FROM public.monitoring_shipment_latest f
    WHERE f.tanggal = p_tanggal
      AND (NOT p_hide_sampai_tujuan OR NOT f.is_sampai_tujuan)
      AND (p_tipe IS NULL OR p_tipe = '' OR p_tipe = 'ALL' OR f.tipe = p_tipe)
      AND (p_jam IS NULL OR p_jam = '' OR p_jam = 'ALL' OR p_jam = ANY(f.jam_history))
      AND (p_sla IS NULL OR p_sla = '' OR p_sla = 'ALL' OR f.sla = p_sla)
      AND (p_status IS NULL OR p_status = '' OR p_status = 'ALL' OR f.status = p_status)
      AND (
        p_pic IS NULL OR p_pic = '' OR p_pic = 'ALL'
        OR (p_pic = 'Belum Dipetakan' AND (f.pic IS NULL OR TRIM(f.pic) = ''))
        OR f.pic = p_pic
      )
      AND (
        p_q IS NULL OR TRIM(p_q) = ''
        OR f.kode_toko ILIKE '%' || TRIM(p_q) || '%'
        OR f.nama_toko ILIKE '%' || TRIM(p_q) || '%'
        OR f.nama_ac ILIKE '%' || TRIM(p_q) || '%'
        OR f.cabang ILIKE '%' || TRIM(p_q) || '%'
        OR f.shipment ILIKE '%' || TRIM(p_q) || '%'
      )
    GROUP BY
      COALESCE(NULLIF(TRIM(f.kode_toko), ''), '-'),
      COALESCE(NULLIF(TRIM(f.cabang), ''), '-')
  )
  SELECT
    g.*,
    COUNT(*) OVER()::BIGINT AS total_groups
  FROM grouped g
  ORDER BY g.pending_shipment DESC, g.total_shipment DESC, g.kode_toko ASC
  LIMIT GREATEST(1, LEAST(p_limit, 100))
  OFFSET GREATEST(0, p_offset);
$$;

-- 8. Per Shipment dengan dukungan penuh p_source di SQL (hilangkan limit 5.000)
DROP FUNCTION IF EXISTS public.get_monitoring_tickets_page(DATE, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, BOOLEAN);
DROP FUNCTION IF EXISTS public.get_monitoring_tickets_page(DATE, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, BOOLEAN, TEXT);

CREATE OR REPLACE FUNCTION public.get_monitoring_tickets_page(
  p_tanggal DATE,
  p_tipe TEXT DEFAULT NULL,
  p_jam TEXT DEFAULT NULL,
  p_sla TEXT DEFAULT NULL,
  p_status TEXT DEFAULT NULL,
  p_pic TEXT DEFAULT NULL,
  p_q TEXT DEFAULT NULL,
  p_limit INTEGER DEFAULT 25,
  p_offset INTEGER DEFAULT 0,
  p_hide_sampai_tujuan BOOLEAN DEFAULT true,
  p_source TEXT DEFAULT 'ALL'
)
RETURNS TABLE (
  id BIGINT,
  tanggal DATE,
  jam TEXT,
  tipe TEXT,
  shipment TEXT,
  kode_toko TEXT,
  nama_toko TEXT,
  cabang TEXT,
  region TEXT,
  nama_konsumen TEXT,
  payment TEXT,
  status_order_pusat TEXT,
  order_type TEXT,
  ship_date TEXT,
  ship_hour TEXT,
  sla TEXT,
  nama_ac TEXT,
  no_ac TEXT,
  nama_am TEXT,
  no_am TEXT,
  pod_ac TEXT,
  apv_am TEXT,
  pic TEXT,
  status TEXT,
  kondisi_motor TEXT,
  jumlah_personil INTEGER,
  nama_pejabat TEXT,
  kendala TEXT,
  "grouping" TEXT,
  status_konfirmasi_toko TEXT,
  input_pusat_bantuan TEXT,
  kategori_pusat_bantuan TEXT,
  input_admin_tools TEXT,
  gli BOOLEAN,
  updated_by TEXT,
  updated_at TIMESTAMPTZ,
  first_jam TEXT,
  last_jam TEXT,
  jam_count INTEGER,
  jam_history TEXT[],
  latest_pull_jam TEXT,
  total_count BIGINT
)
LANGUAGE sql
STABLE
AS $$
  WITH latest_pull AS (
    SELECT MAX(m.last_jam) AS latest_jam
    FROM public.monitoring_shipment_latest m
    WHERE m.tanggal = p_tanggal
  )
  SELECT
    d.latest_ticket_id AS id,
    d.tanggal,
    d.jam,
    d.tipe,
    d.shipment,
    d.kode_toko,
    d.nama_toko,
    d.cabang,
    d.region,
    d.nama_konsumen,
    d.payment,
    d.status_order_pusat,
    d.order_type,
    d.ship_date,
    d.ship_hour,
    d.sla,
    d.nama_ac,
    d.no_ac,
    d.nama_am,
    d.no_am,
    d.pod_ac,
    d.apv_am,
    d.pic,
    d.status,
    d.kondisi_motor,
    d.jumlah_personil,
    d.nama_pejabat,
    d.kendala,
    d.grouping,
    d.status_konfirmasi_toko,
    d.input_pusat_bantuan,
    d.kategori_pusat_bantuan,
    d.input_admin_tools,
    d.gli,
    d.updated_by,
    d.updated_at,
    d.first_jam,
    d.last_jam,
    d.jam_count,
    d.jam_history,
    lp.latest_jam AS latest_pull_jam,
    COUNT(*) OVER()::BIGINT AS total_count
  FROM public.monitoring_shipment_latest d
  CROSS JOIN latest_pull lp
  WHERE d.tanggal = p_tanggal
    AND (NOT p_hide_sampai_tujuan OR NOT d.is_sampai_tujuan)
    AND (p_tipe IS NULL OR p_tipe = '' OR p_tipe = 'ALL' OR d.tipe = p_tipe)
    AND (p_jam IS NULL OR p_jam = '' OR p_jam = 'ALL' OR p_jam = ANY(d.jam_history))
    AND (p_sla IS NULL OR p_sla = '' OR p_sla = 'ALL' OR d.sla = p_sla)
    AND (p_status IS NULL OR p_status = '' OR p_status = 'ALL' OR d.status = p_status)
    AND (
      p_pic IS NULL OR p_pic = '' OR p_pic = 'ALL'
      OR (p_pic = 'Belum Dipetakan' AND (d.pic IS NULL OR TRIM(d.pic) = ''))
      OR d.pic = p_pic
    )
    AND (
      p_source IS NULL OR p_source = '' OR p_source = 'ALL'
      OR (p_source = 'TOKO' AND d.update_source = 'TOKO')
      OR (p_source = 'AC_AM' AND d.update_source IN ('AC', 'AM'))
      OR (p_source = 'TEMPAD' AND d.update_source IN ('TOKO', 'AC', 'AM'))
      OR (p_source = 'HO' AND d.update_source = 'HO')
      OR (p_source = 'REQ_BATAL' AND d.is_req_batal)
      OR (p_source = 'BELUM_LAPOR' AND d.update_source = 'NONE' AND LOWER(COALESCE(d.status, 'belum')) = 'belum')
    )
    AND (
      p_q IS NULL OR TRIM(p_q) = ''
      OR d.shipment ILIKE '%' || TRIM(p_q) || '%'
      OR d.kode_toko ILIKE '%' || TRIM(p_q) || '%'
      OR d.nama_toko ILIKE '%' || TRIM(p_q) || '%'
      OR d.nama_ac ILIKE '%' || TRIM(p_q) || '%'
    )
  ORDER BY
    d.last_jam_sort DESC,
    d.first_jam_sort DESC,
    NULLIF(TRIM(d.nama_ac), '') ASC NULLS LAST,
    NULLIF(TRIM(d.kode_toko), '') ASC NULLS LAST,
    d.shipment ASC,
    d.latest_ticket_id ASC
  LIMIT GREATEST(1, LEAST(p_limit, 100))
  OFFSET GREATEST(0, p_offset);
$$;

-- 9. RPC Cleanup Massal Cepat (termasuk monitoring_shipment_latest & tempad_submission_logs)
CREATE OR REPLACE FUNCTION public.cleanup_monitoring_before(p_before_date DATE)
RETURNS TABLE (
  deleted_tickets BIGINT,
  deleted_snapshots BIGINT,
  deleted_logs BIGINT
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_tickets BIGINT := 0;
  v_snapshots BIGINT := 0;
  v_logs BIGINT := 0;
BEGIN
  PERFORM set_config('sapa.skip_delete_sync', 'on', true);

  DELETE FROM public.monitoring_shipment_latest
  WHERE tanggal < p_before_date;
  GET DIAGNOSTICS v_snapshots = ROW_COUNT;

  DELETE FROM public.monitoring_tickets
  WHERE tanggal < p_before_date;
  GET DIAGNOSTICS v_tickets = ROW_COUNT;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'tempad_submission_logs'
  ) THEN
    DELETE FROM public.tempad_submission_logs
    WHERE tanggal < p_before_date;
    GET DIAGNOSTICS v_logs = ROW_COUNT;
  END IF;

  RETURN QUERY SELECT v_tickets, v_snapshots, v_logs;
END;
$$;

-- 10. Izin akses service_role
GRANT ALL PRIVILEGES ON TABLE public.monitoring_shipment_latest TO service_role;
GRANT EXECUTE ON FUNCTION public.normalize_jam_key(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_pic_bento_summary(DATE, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_pic_recap(DATE, TEXT, TEXT, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_branch_store_stats(DATE) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_monitoring_ac_recap(DATE, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_monitoring_store_recap(DATE, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_monitoring_tickets_page(DATE, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, BOOLEAN, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.cleanup_monitoring_before(DATE) TO service_role;
