-- ============================================================================
-- TemPad-SAPA — Migrasi 013: Opsi Kategori Alasan REQ BATAL untuk AC/AM
-- Aman dijalankan berulang (ON CONFLICT DO NOTHING)
-- ============================================================================

INSERT INTO public.dropdown_options (kategori, label, urutan, is_active) VALUES
  ('alasan_req_batal', 'Diluar Jangkauan Toko', 1, true),
  ('alasan_req_batal', 'Item Kosong', 2, true),
  ('alasan_req_batal', 'Kendala Delivery', 3, true),
  ('alasan_req_batal', 'Kendala Operasional', 4, true),
  ('alasan_req_batal', 'Kendala Transaksi', 5, true),
  ('alasan_req_batal', 'Konsumen Salah Alamat', 6, true),
  ('alasan_req_batal', 'Konsumen Tidak Bisa Dihubungi', 7, true),
  ('alasan_req_batal', 'Barang TAG I Belum datang ke toko', 8, true)
ON CONFLICT (kategori, label) DO NOTHING;
