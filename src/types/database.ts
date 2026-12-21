export type TicketTipe = "DS" | "REG";

export type TempadActorRole = "TOKO" | "AC" | "AM";

export type DropdownKategori =
  | "status"
  | "kondisi_motor"
  | "grouping"
  | "status_konfirmasi"
  | "input_pusat_bantuan"
  | "kategori_pusat_bantuan"
  | "input_admin_tools"
  | "alasan_req_batal"
  | "alasan_pembatalan";

export interface MasterCabangPic {
  id: number;
  cabang: string;
  region: string | null;
  koordinator: string | null;
  pic_utama?: string | null;
  pic_default: string | null;
}

export interface MasterToko {
  kode_toko: string;
  nama_toko: string;
  no_toko?: string | null;
  cabang: string | null;
  tipe_toko: TicketTipe | null;
  nama_ac: string | null;
  no_ac: string | null;
  nama_am: string | null;
  no_am: string | null;
  updated_at?: string;
}

export interface DropdownOption {
  id: number;
  kategori: DropdownKategori | string;
  label: string;
  urutan: number;
  is_active: boolean;
}

export interface PublicPicContact {
  nama: string;
  nama_panggilan?: string | null;
  no_kantor?: string | null;
  jam_shift?: string | null;
}

export interface MonitoringTicket {
  id: number;
  tanggal: string;
  jam: string;
  tipe: TicketTipe;
  shipment: string;
  kode_toko: string | null;
  nama_toko: string | null;
  cabang: string | null;
  region: string | null;
  nama_konsumen: string | null;
  payment: string | null;
  status_order_pusat: string | null;
  order_type: string | null;
  ship_date: string | null;
  ship_hour: string | null;
  sla: string | null;
  day_sla?: number | null;
  nama_ac: string | null;
  no_ac: string | null;
  nama_am: string | null;
  no_am: string | null;
  pod_ac: string | null;
  apv_am: string | null;
  pic: string | null;
  status: string;
  kondisi_motor: string | null;
  jumlah_personil: number | null;
  nama_pejabat: string | null;
  kendala: string | null;
  grouping: string | null;
  status_konfirmasi_toko: string | null;
  input_pusat_bantuan: string | null;
  kategori_pusat_bantuan: string | null;
  input_admin_tools: string | null;
  gli: boolean;
  updated_by: string | null;
  updated_at: string;
  // Metadata riwayat kemunculan lintas jam pada tanggal tersebut
  first_jam?: string | null;
  last_jam?: string | null;
  jam_count?: number;
  jam_history?: string[];
  latest_pull_jam?: string | null;
  is_in_latest_pull?: boolean;
  previous_report_summary?: {
    jam: string;
    status: string;
    kondisi_motor: string | null;
    kendala: string | null;
    updated_by: string | null;
  } | null;
}

export interface TempadSubmissionLog {
  id: string;
  tanggal: string;
  shipment: string;
  kode_toko: string;
  actor_role: TempadActorRole;
  actor_name: string;
  actor_position: string | null;
  submitted_status: string;
  submitted_kondisi_motor: string | null;
  submitted_jumlah_personil: number | null;
  submitted_grouping: string | null;
  submitted_kendala: string | null;
  created_at: string;
}

export interface TokoSession {
  role: "TOKO";
  kode_toko: string;
  nama_toko: string;
  cabang: string;
  tipe_toko: TicketTipe | null;
  nama_ac: string | null;
  nama_am: string | null;
  actor_name: string;
  actor_position: string;
}

export interface SupervisorSession {
  role: "AC" | "AM";
  cabang: string;
  supervisor_name: string;
}

export type TempadSession = TokoSession | SupervisorSession;

export interface BranchPicInfo {
  cabang: string;
  region: string | null;
  koordinator: string | null;
  pic_name: string | null;
  pic_contact: PublicPicContact | null;
}

export interface DropdownOptionItem {
  id: number;
  label: string;
  urutan: number;
}

export interface PublicWorkflowNode {
  id: string;
  triggerKey: string;
  actionLabel: string;
  nextStatus: string;
  badgeTone: string;
  marksProcessed: boolean;
  urutan: number;
}

export interface DropdownOptionsMap {
  status: DropdownOptionItem[];
  kondisi_motor: DropdownOptionItem[];
  grouping: DropdownOptionItem[];
  status_konfirmasi: DropdownOptionItem[];
  alasan_req_batal?: DropdownOptionItem[];
  alasan_pembatalan?: DropdownOptionItem[];
}

export interface AcStoreSummaryItem {
  kode_toko: string;
  nama_toko: string;
  tipe_toko: "DS" | "REG" | null;
  no_toko: string | null;
  total_active: number;
  belum_diisi: number;
  dalam_proses: number;
  selesai: number;
  max_sla: string | null;
  latest_jam: string | null;
  last_updated_by: string | null;
}
