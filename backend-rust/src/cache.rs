use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use tokio::sync::RwLock;

use serde::Serialize;
use sqlx::Row;
use uuid::Uuid;

use crate::db::DbPool;
use crate::models::{
    DropdownOptionRow, MasterCabangPicRow, MasterTokoRow, UserPicRow, WaTemplateRow,
};

#[derive(Clone, Debug, Serialize)]
pub struct SupervisorEntry {
    pub role: String, // "AC" | "AM"
    pub nama: String,
    pub cabang: String,
    pub store_count: usize,
    #[serde(skip_serializing)]
    pub nama_lower: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct PublicPicContact {
    pub nama: String,
    pub nama_panggilan: Option<String>,
    pub no_kantor: Option<String>,
    pub jam_shift: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct BranchPicInfo {
    pub cabang: String,
    pub region: Option<String>,
    pub koordinator: Option<String>,
    pub pic_name: Option<String>,
    pub pic_contact: Option<PublicPicContact>,
}

#[derive(Clone, Debug, Default)]
pub struct MasterCacheData {
    pub users: Vec<UserPicRow>,
    pub users_by_id: HashMap<Uuid, usize>,
    pub users_by_name: HashMap<String, usize>,
    pub profile_columns_missing: bool,

    pub branches: Vec<MasterCabangPicRow>,
    pub branches_by_name: HashMap<String, usize>,

    pub dropdowns: Vec<DropdownOptionRow>,

    pub wa_templates: Vec<WaTemplateRow>,
    pub wa_table_missing: bool,

    pub stores: Vec<MasterTokoRow>,
    pub stores_by_code: HashMap<String, usize>,
    pub supervisors: Vec<SupervisorEntry>,
}

#[derive(Clone)]
pub struct MasterCache {
    inner: Arc<RwLock<MasterCacheData>>,
}

impl MasterCache {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(RwLock::new(MasterCacheData::default())),
        }
    }

    pub async fn read(&self) -> tokio::sync::RwLockReadGuard<'_, MasterCacheData> {
        self.inner.read().await
    }

    /// Warmup cepat tabel inti (users, branches, dropdowns, wa_templates) secara berurutan di 1 koneksi
    /// agar port HTTP siap melayani dalam < 1-2 detik tanpa badai koneksi paralel.
    pub async fn refresh_core(&self, pool: &DbPool) -> Result<(), String> {
        let (users, profile_missing) = fetch_users(pool).await?;
        let branches = fetch_branches(pool).await?;
        let dropdowns = fetch_dropdowns(pool).await?;
        let (wa_templates, wa_missing) = fetch_wa_templates(pool).await?;

        let (users_by_id, users_by_name) = index_users(&users);
        let branches_by_name = index_branches(&branches);

        let mut guard = self.inner.write().await;
        guard.users = users;
        guard.users_by_id = users_by_id;
        guard.users_by_name = users_by_name;
        guard.profile_columns_missing = profile_missing;
        guard.branches = branches;
        guard.branches_by_name = branches_by_name;
        guard.dropdowns = dropdowns;
        guard.wa_templates = wa_templates;
        guard.wa_table_missing = wa_missing;

        tracing::info!(
            users = guard.users.len(),
            branches = guard.branches.len(),
            dropdowns = guard.dropdowns.len(),
            "RAM core cache loaded"
        );
        Ok(())
    }

    pub async fn refresh_all(&self, pool: &DbPool) -> Result<(), String> {
        self.refresh_core(pool).await?;
        self.refresh_stores(pool).await?;
        let guard = self.inner.read().await;
        tracing::info!(
            users = guard.users.len(),
            branches = guard.branches.len(),
            dropdowns = guard.dropdowns.len(),
            stores = guard.stores.len(),
            supervisors = guard.supervisors.len(),
            "RAM MasterCache loaded"
        );
        Ok(())
    }

    pub async fn refresh_users(&self, pool: &DbPool) -> Result<(), String> {
        let (users, profile_missing) = fetch_users(pool).await?;
        let (users_by_id, users_by_name) = index_users(&users);
        let mut guard = self.inner.write().await;
        guard.users = users;
        guard.users_by_id = users_by_id;
        guard.users_by_name = users_by_name;
        guard.profile_columns_missing = profile_missing;
        Ok(())
    }

    pub async fn refresh_branches(&self, pool: &DbPool) -> Result<(), String> {
        let branches = fetch_branches(pool).await?;
        let branches_by_name = index_branches(&branches);
        let mut guard = self.inner.write().await;
        guard.branches = branches;
        guard.branches_by_name = branches_by_name;
        Ok(())
    }

    pub async fn refresh_dropdowns(&self, pool: &DbPool) -> Result<(), String> {
        let dropdowns = fetch_dropdowns(pool).await?;
        let mut guard = self.inner.write().await;
        guard.dropdowns = dropdowns;
        Ok(())
    }

    pub async fn refresh_wa_templates(&self, pool: &DbPool) -> Result<(), String> {
        let (wa_templates, wa_missing) = fetch_wa_templates(pool).await?;
        let mut guard = self.inner.write().await;
        guard.wa_templates = wa_templates;
        guard.wa_table_missing = wa_missing;
        Ok(())
    }

    pub async fn refresh_stores(&self, pool: &DbPool) -> Result<(), String> {
        let stores = fetch_stores(pool).await?;
        let (stores_by_code, supervisors) = index_stores(&stores);
        let mut guard = self.inner.write().await;
        guard.stores = stores;
        guard.stores_by_code = stores_by_code;
        guard.supervisors = supervisors;
        Ok(())
    }
}

impl MasterCacheData {
    pub fn get_store(&self, kode_toko: &str) -> Option<&MasterTokoRow> {
        let key = kode_toko.trim().to_uppercase();
        self.stores_by_code.get(&key).and_then(|&idx| self.stores.get(idx))
    }

    pub fn get_pic_default_for_cabang(&self, cabang: &str) -> Option<&str> {
        let key = cabang.trim().to_uppercase();
        self.branches_by_name
            .get(&key)
            .and_then(|&idx| self.branches.get(idx))
            .and_then(|b| b.pic_default.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    pub fn get_branch_pic_info(&self, cabang: &str) -> Option<BranchPicInfo> {
        let clean = cabang.trim();
        if clean.is_empty() || clean == "-" {
            return None;
        }
        let key = clean.to_uppercase();
        let branch = self
            .branches_by_name
            .get(&key)
            .and_then(|&idx| self.branches.get(idx))?;

        let pic_name = branch
            .pic_utama
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                branch
                    .pic_default
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
            .map(|s| s.to_string());

        let pic_contact = pic_name.as_deref().and_then(|name| {
            let user = self
                .users_by_name
                .get(&name.to_uppercase())
                .and_then(|&idx| self.users.get(idx))?;
            if !user.is_active {
                return None;
            }
            Some(PublicPicContact {
                nama: user.nama.clone(),
                nama_panggilan: user.nama_panggilan.clone(),
                no_kantor: user.no_kantor.clone(),
                jam_shift: user.jam_shift.clone(),
            })
        });

        Some(BranchPicInfo {
            cabang: branch.cabang.clone(),
            region: branch.region.clone(),
            koordinator: branch.koordinator.clone(),
            pic_name,
            pic_contact,
        })
    }

    /// Pencarian instan (<0.5ms) di 21.964+ toko langsung dari RAM (mulai 1 karakter untuk kode toko)
    pub fn search_stores(&self, query: &str, cabang: Option<&str>, limit: usize) -> Vec<&MasterTokoRow> {
        let trimmed = query.trim();
        let needle = trimmed.to_lowercase();
        let needle_upper = trimmed.to_uppercase();
        if needle.is_empty() {
            return Vec::new();
        }
        let single_char_code_only = needle.len() == 1;
        let cabang_upper = cabang
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_uppercase());

        let mut matches: Vec<(u8, &MasterTokoRow)> = Vec::new();

        for store in &self.stores {
            if let Some(ref c) = cabang_upper {
                let sc = store.cabang.as_deref().unwrap_or("").trim().to_uppercase();
                if &sc != c {
                    continue;
                }
            }
            let code_upper = store.kode_toko.to_uppercase();
            if code_upper == needle_upper {
                matches.push((0, store));
            } else if code_upper.starts_with(&needle_upper) {
                matches.push((1, store));
            } else if !single_char_code_only
                && (code_upper.contains(&needle_upper)
                    || store.nama_toko.to_lowercase().contains(&needle))
            {
                matches.push((2, store));
            }
        }

        matches.sort_by(|(ra, a), (rb, b)| ra.cmp(rb).then_with(|| a.kode_toko.cmp(&b.kode_toko)));
        matches.into_iter().take(limit).map(|(_, s)| s).collect()
    }

    /// Pencarian instan (<0.1ms) AC/AM dari indeks supervisor pre-agregasi di RAM
    pub fn search_supervisors(
        &self,
        query: &str,
        cabang: Option<&str>,
        role_filter: &str,
        limit: usize,
        allow_all: bool,
    ) -> Vec<&SupervisorEntry> {
        let needle = query.trim().to_lowercase();
        let cabang_clean = cabang.map(str::trim).filter(|s| !s.is_empty());
        if !allow_all && cabang_clean.is_none() && needle.is_empty() {
            return Vec::new();
        }

        let mut matches: Vec<&SupervisorEntry> = self
            .supervisors
            .iter()
            .filter(|s| {
                if role_filter != "ALL" && s.role != role_filter {
                    return false;
                }
                if let Some(c) = cabang_clean {
                    if !s.cabang.eq_ignore_ascii_case(c) {
                        return false;
                    }
                }
                if !needle.is_empty() && !s.nama_lower.contains(&needle) {
                    return false;
                }
                true
            })
            .collect();

        matches.sort_by(|a, b| {
            if !needle.is_empty() {
                let a_starts = if a.nama_lower.starts_with(&needle) { 0 } else { 1 };
                let b_starts = if b.nama_lower.starts_with(&needle) { 0 } else { 1 };
                if a_starts != b_starts {
                    return a_starts.cmp(&b_starts);
                }
            }
            a.role.cmp(&b.role).then_with(|| a.nama.cmp(&b.nama))
        });

        matches.into_iter().take(limit).collect()
    }

    /// Daftar toko binaan AC/AM dari RAM (tanpa query DB)
    pub fn supervised_stores(&self, role: &str, cabang: &str, supervisor_name: &str) -> Vec<&MasterTokoRow> {
        let sup_lower = supervisor_name.trim().to_lowercase();
        let check_cabang = !cabang.is_empty() && cabang != "-";

        self.stores
            .iter()
            .filter(|st| {
                if check_cabang {
                    let sc = st.cabang.as_deref().unwrap_or("").trim();
                    if !sc.eq_ignore_ascii_case(cabang) {
                        return false;
                    }
                }
                let target = if role == "AC" {
                    st.nama_ac.as_deref().unwrap_or("")
                } else {
                    st.nama_am.as_deref().unwrap_or("")
                };
                target.trim().to_lowercase() == sup_lower
            })
            .collect()
    }

    pub fn active_grouped_dropdowns(&self) -> BTreeMap<String, Vec<String>> {
        let mut map: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for item in &self.dropdowns {
            if item.is_active {
                map.entry(item.kategori.clone())
                    .or_default()
                    .push(item.label.clone());
            }
        }
        map
    }
}

fn index_users(users: &[UserPicRow]) -> (HashMap<Uuid, usize>, HashMap<String, usize>) {
    let mut by_id = HashMap::with_capacity(users.len());
    let mut by_name = HashMap::with_capacity(users.len());
    for (idx, u) in users.iter().enumerate() {
        by_id.insert(u.id, idx);
        by_name.insert(u.nama.trim().to_uppercase(), idx);
    }
    (by_id, by_name)
}

fn index_branches(branches: &[MasterCabangPicRow]) -> HashMap<String, usize> {
    let mut by_name = HashMap::with_capacity(branches.len());
    for (idx, b) in branches.iter().enumerate() {
        by_name.insert(b.cabang.trim().to_uppercase(), idx);
    }
    by_name
}

fn index_stores(stores: &[MasterTokoRow]) -> (HashMap<String, usize>, Vec<SupervisorEntry>) {
    let mut by_code = HashMap::with_capacity(stores.len());
    let mut sup_map: HashMap<String, SupervisorEntry> = HashMap::new();

    for (idx, st) in stores.iter().enumerate() {
        by_code.insert(st.kode_toko.trim().to_uppercase(), idx);
        let cabang = st
            .cabang
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("-")
            .to_string();

        if let Some(ac) = st.nama_ac.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let key = format!("AC::{}::{}", cabang.to_uppercase(), ac.to_uppercase());
            sup_map
                .entry(key)
                .and_modify(|e| e.store_count += 1)
                .or_insert_with(|| SupervisorEntry {
                    role: "AC".to_string(),
                    nama: ac.to_string(),
                    cabang: cabang.clone(),
                    store_count: 1,
                    nama_lower: ac.to_lowercase(),
                });
        }

        if let Some(am) = st.nama_am.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let key = format!("AM::{}::{}", cabang.to_uppercase(), am.to_uppercase());
            sup_map
                .entry(key)
                .and_modify(|e| e.store_count += 1)
                .or_insert_with(|| SupervisorEntry {
                    role: "AM".to_string(),
                    nama: am.to_string(),
                    cabang: cabang.clone(),
                    store_count: 1,
                    nama_lower: am.to_lowercase(),
                });
        }
    }

    let mut supervisors: Vec<SupervisorEntry> = sup_map.into_values().collect();
    supervisors.sort_by(|a, b| a.role.cmp(&b.role).then_with(|| a.nama.cmp(&b.nama)));
    (by_code, supervisors)
}

async fn fetch_users(pool: &DbPool) -> Result<(Vec<UserPicRow>, bool), String> {
    let full = sqlx::query_as::<_, UserPicRow>(
        r#"
        SELECT id, nama, pin_hash, role, is_active, created_at,
               nama_panggilan, no_kantor, jam_shift, catatan_pribadi,
               COALESCE(preferensi, '{}'::jsonb) AS preferensi, updated_at
        FROM public.users_pic
        ORDER BY nama ASC
        "#,
    )
    .fetch_all(pool)
    .await;

    match full {
        Ok(rows) => Ok((rows, false)),
        Err(err) => {
            let msg = err.to_string().to_lowercase();
            if msg.contains("column") || msg.contains("nama_panggilan") || msg.contains("preferensi") {
                let rows = sqlx::query(
                    "SELECT id, nama, pin_hash, role, is_active, created_at FROM public.users_pic ORDER BY nama ASC",
                )
                .fetch_all(pool)
                .await
                .map_err(|e| format!("fetch users fallback: {e}"))?;

                let mapped = rows
                    .into_iter()
                    .map(|r| UserPicRow {
                        id: r.get("id"),
                        nama: r.get("nama"),
                        pin_hash: r.get("pin_hash"),
                        role: r.get("role"),
                        is_active: r.get("is_active"),
                        created_at: r.get("created_at"),
                        nama_panggilan: None,
                        no_kantor: None,
                        jam_shift: None,
                        catatan_pribadi: None,
                        preferensi: serde_json::json!({}),
                        updated_at: None,
                    })
                    .collect();
                Ok((mapped, true))
            } else {
                Err(format!("fetch users: {err}"))
            }
        }
    }
}

async fn fetch_branches(pool: &DbPool) -> Result<Vec<MasterCabangPicRow>, String> {
    let full = sqlx::query_as::<_, MasterCabangPicRow>(
        r#"
        SELECT id, cabang, region, koordinator, pic_utama, pic_default
        FROM public.master_cabang_pic
        ORDER BY region ASC NULLS LAST, cabang ASC
        "#,
    )
    .fetch_all(pool)
    .await;

    match full {
        Ok(rows) => Ok(rows),
        Err(err) => {
            if err.to_string().to_lowercase().contains("pic_utama") {
                let rows = sqlx::query(
                    "SELECT id, cabang, region, koordinator, pic_default FROM public.master_cabang_pic ORDER BY region ASC NULLS LAST, cabang ASC",
                )
                .fetch_all(pool)
                .await
                .map_err(|e| format!("fetch branches fallback: {e}"))?;

                Ok(rows
                    .into_iter()
                    .map(|r| MasterCabangPicRow {
                        id: r.get("id"),
                        cabang: r.get("cabang"),
                        region: r.get("region"),
                        koordinator: r.get("koordinator"),
                        pic_utama: None,
                        pic_default: r.get("pic_default"),
                    })
                    .collect())
            } else {
                Err(format!("fetch branches: {err}"))
            }
        }
    }
}

async fn fetch_dropdowns(pool: &DbPool) -> Result<Vec<DropdownOptionRow>, String> {
    sqlx::query_as::<_, DropdownOptionRow>(
        r#"
        SELECT id, kategori, label, urutan, is_active
        FROM public.dropdown_options
        ORDER BY kategori ASC, urutan ASC, id ASC
        "#,
    )
    .fetch_all(pool)
    .await
    .map_err(|e| format!("fetch dropdowns: {e}"))
}

async fn fetch_wa_templates(pool: &DbPool) -> Result<(Vec<WaTemplateRow>, bool), String> {
    let res = sqlx::query_as::<_, WaTemplateRow>(
        r#"
        SELECT id, nama, kategori, isi_template, auto_rule, is_active, created_by, updated_at
        FROM public.wa_templates
        ORDER BY id ASC
        "#,
    )
    .fetch_all(pool)
    .await;

    match res {
        Ok(rows) => Ok((rows, false)),
        Err(err) => {
            let lower = err.to_string().to_lowercase();
            if lower.contains("does not exist") || lower.contains("wa_templates") {
                Ok((Vec::new(), true))
            } else {
                Err(format!("fetch wa_templates: {err}"))
            }
        }
    }
}

async fn fetch_stores(pool: &DbPool) -> Result<Vec<MasterTokoRow>, String> {
    let full = sqlx::query_as::<_, MasterTokoRow>(
        r#"
        SELECT kode_toko, nama_toko, no_toko, cabang, tipe_toko,
               nama_ac, no_ac, nama_am, no_am, updated_at
        FROM public.master_toko
        ORDER BY kode_toko ASC
        "#,
    )
    .fetch_all(pool)
    .await;

    match full {
        Ok(rows) => Ok(rows),
        Err(err) => {
            if err.to_string().to_lowercase().contains("no_toko") {
                let rows = sqlx::query(
                    "SELECT kode_toko, nama_toko, cabang, tipe_toko, nama_ac, no_ac, nama_am, no_am FROM public.master_toko ORDER BY kode_toko ASC",
                )
                .fetch_all(pool)
                .await
                .map_err(|e| format!("fetch stores fallback: {e}"))?;

                Ok(rows
                    .into_iter()
                    .map(|r| MasterTokoRow {
                        kode_toko: r.get("kode_toko"),
                        nama_toko: r.get("nama_toko"),
                        no_toko: None,
                        cabang: r.get("cabang"),
                        tipe_toko: r.get("tipe_toko"),
                        nama_ac: r.get("nama_ac"),
                        no_ac: r.get("no_ac"),
                        nama_am: r.get("nama_am"),
                        no_am: r.get("no_am"),
                        updated_at: None,
                    })
                    .collect())
            } else {
                Err(format!("fetch stores: {err}"))
            }
        }
    }
}
