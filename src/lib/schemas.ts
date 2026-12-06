import { z } from "zod";

export const selectTokoSchema = z.object({
  role: z.literal("TOKO"),
  kode_toko: z
    .string()
    .trim()
    .min(2, "Kode toko minimal 2 karakter.")
    .max(20, "Kode toko terlalu panjang.")
    .transform((v) => v.toUpperCase()),
  actor_name: z
    .string()
    .trim()
    .max(60, "Nama pelapor maksimal 60 karakter.")
    .optional()
    .default(""),
  actor_position: z
    .string()
    .trim()
    .max(30, "Jabatan maksimal 30 karakter.")
    .optional()
    .default(""),
});

export const selectSupervisorSchema = z.object({
  role: z.enum(["AC", "AM"]),
  cabang: z.string().trim().min(1, "Cabang wajib dipilih.").max(80),
  supervisor_name: z
    .string()
    .trim()
    .min(2, "Nama AC/AM wajib dipilih.")
    .max(100),
});

export const selectSessionSchema = z.discriminatedUnion("role", [
  selectTokoSchema,
  selectSupervisorSchema,
]);

export const updateTicketSchema = z.object({
  status: z.string().trim().min(1, "Status wajib dipilih.").max(80),
  kondisi_motor: z.string().trim().max(120).nullable().optional(),
  jumlah_personil: z
    .number()
    .int("Jumlah personil harus angka bulat.")
    .min(0, "Jumlah personil tidak boleh negatif.")
    .max(99, "Jumlah personil maksimal 99.")
    .nullable()
    .optional(),
  nama_pejabat: z.string().trim().max(80).nullable().optional(),
  kendala: z.string().trim().max(2000).nullable().optional(),
  grouping: z.string().trim().max(120).nullable().optional(),
  status_konfirmasi_toko: z.string().trim().max(120).nullable().optional(),
});
