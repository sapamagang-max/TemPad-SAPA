-- ============================================================================
-- TemPad-SAPA — Migrasi 014: Opsi Dropdown Pembatalan (Alasan SLA >1Jam)
-- Aman dijalankan berulang (ON CONFLICT DO NOTHING)
-- ============================================================================

INSERT INTO public.dropdown_options (kategori, label, urutan, is_active) VALUES
  ('alasan_pembatalan', 'Customer tidak bisa dihubungi', 1, true),
  ('alasan_pembatalan', 'Indikasi Fiktif', 2, true),
  ('alasan_pembatalan', 'Titik alamat tidak sesuai', 3, true),
  ('alasan_pembatalan', 'Reques Konsumen', 4, true),
  ('alasan_pembatalan', 'konsumen butuh cepat', 5, true),
  ('alasan_pembatalan', 'Kendala Opasional', 6, true),
  ('alasan_pembatalan', 'Kendala Pengiriman', 7, true)
ON CONFLICT (kategori, label) DO NOTHING;
