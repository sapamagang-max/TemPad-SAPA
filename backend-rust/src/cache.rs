use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::RwLock;

use chrono::{DateTime, Datelike, NaiveDate, Utc};
use serde::Serialize;
use sqlx::Row;
use uuid::Uuid;

use crate::db::DbPool;
use crate::models::{
    normalize_entity_key, today_date_wib, ContactPhoneOverrideRow, DropdownOptionRow,
    MasterCabangPicRow, MasterTokoRow, UserPicRow, WaTemplateRow, WorkflowNodeRow,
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
    pub workflow_nodes: Vec<WorkflowNodeRow>,

    pub wa_templates: Vec<WaTemplateRow>,
    pub wa_table_missing: bool,

    pub stores: Vec<MasterTokoRow>,
    pub stores_by_code: HashMap<String, usize>,
    pub supervisors: Vec<SupervisorEntry>,
    pub contact_overrides: HashMap<(String, String, String), String>,
    pub contact_overrides_by_target: HashMap<(String, String), Vec<(String, String)>>,
    pub stores_max_updated_at: Option<DateTime<Utc>>,
    pub stores_header_skips: u64,
    pub stores_full_fetches: u64,
    pub stores_disk_loads: u64,
}

#[derive(Clone)]
pub struct MasterCache {
    inner: Arc<RwLock<MasterCacheData>>,
    cache_dir: Option<PathBuf>,
}

impl MasterCache {
    #[allow(dead_code)]
    pub fn new() -> Self {
        Self::with_cache_dir(None)
    }

    pub fn with_cache_dir(dir: Option<&str>) -> Self {
        let cache_dir = dir.and_then(|raw| {
            let p = PathBuf::from(raw.trim()).join("master");
            if std::fs::create_dir_all(&p).is_ok() {
                tracing::info!(path = %p.display(), "Railway Volume warm disk cache master_toko aktif");
                Some(p)
            } else {
                tracing::warn!(path = %p.display(), "Gagal membuat folder disk cache master_toko; lanjut mode RAM-only");
                None
            }
        });
        Self {
            inner: Arc::new(RwLock::new(MasterCacheData::default())),
            cache_dir,
        }
    }

    fn stores_disk_path(&self) -> Option<PathBuf> {
        self.cache_dir.as_ref().map(|d| d.join("master_toko.json"))
    }

    fn write_stores_disk_bg(&self, stores: Vec<MasterTokoRow>) {
        let Some(path) = self.stores_disk_path() else {
            return;
        };
        tokio::task::spawn_blocking(move || {
            if let Ok(bytes) = serde_json::to_vec(&stores) {
                let tmp = path.with_extension("tmp");
                if std::fs::write(&tmp, &bytes).is_ok() {
                    let _ = std::fs::rename(&tmp, &path);
                }
            }
        });
    }

    /// Muat 21k+ `master_toko` dari Railway Volume disk snapshot saat startup (0 byte Egress Supabase!).
    pub async fn load_stores_from_disk(&self) -> usize {
        let Some(path) = self.stores_disk_path() else {
            return 0;
        };
        let loaded = tokio::task::spawn_blocking(move || {
            let raw = std::fs::read(&path).ok()?;
            serde_json::from_slice::<Vec<MasterTokoRow>>(&raw).ok()
        })
        .await
        .ok()
        .flatten();

        let Some(stores) = loaded else {
            return 0;
        };
        if stores.is_empty() {
            return 0;
        }
        let count = stores.len();
        let stores_max_updated_at = stores.iter().filter_map(|s| s.updated_at).max();
        let mut stores = stores;
        let mut guard = self.inner.write().await;
        if !guard.contact_overrides.is_empty() {
            apply_overrides_to_stores(
                &mut stores,
                &guard.contact_overrides,
                &guard.contact_overrides_by_target,
            );
        }
        let (stores_by_code, supervisors) = index_stores(&stores);
        guard.stores = stores;
        guard.stores_by_code = stores_by_code;
        guard.supervisors = supervisors;
        guard.stores_max_updated_at = stores_max_updated_at;
        guard.stores_disk_loads = guard.stores_disk_loads.saturating_add(1);
        tracing::info!(
            stores = count,
            supervisors = guard.supervisors.len(),
            "RAM MasterCache toko dipulihkan dari Railway Volume (0 Egress Supabase)"
        );
        count
    }

    pub async fn read(&self) -> tokio::sync::RwLockReadGuard<'_, MasterCacheData> {
        self.inner.read().await
    }

    /// Warmup cepat tabel inti secara berurutan di 1 koneksi agar port HTTP siap dalam < 1-2 detik
    /// tanpa badai koneksi paralel. Mode `is_tempad_only = true` melewatkan tabel khusus HO
    /// (`wa_templates`, `contact_phone_overrides`) sehingga tidak menjalankan DDL maupun menarik data tak terpakai.
    pub async fn refresh_core(&self, pool: &DbPool) -> Result<(), String> {
        self.refresh_core_for_mode(pool, false).await
    }

    pub async fn refresh_core_for_mode(
        &self,
        pool: &DbPool,
        is_tempad_only: bool,
    ) -> Result<(), String> {
        let (users, profile_missing) = fetch_users(pool).await?;
        let branches = fetch_branches(pool).await?;
        let dropdowns = fetch_dropdowns(pool).await?;
        let workflow_nodes = fetch_workflow_nodes(pool).await;
        let (wa_templates, wa_missing, override_rows) = if is_tempad_only {
            (Vec::new(), false, Vec::new())
        } else {
            let (wa, missing) = fetch_wa_templates(pool).await?;
            let ov = fetch_contact_overrides(pool).await;
            (wa, missing, ov)
        };
        let (contact_overrides, contact_overrides_by_target) =
            build_override_indices(&override_rows);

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
        guard.workflow_nodes = workflow_nodes;
        if !is_tempad_only {
            guard.wa_templates = wa_templates;
            guard.wa_table_missing = wa_missing;
            guard.contact_overrides = contact_overrides;
            guard.contact_overrides_by_target = contact_overrides_by_target;
            if !guard.stores.is_empty() && !guard.contact_overrides.is_empty() {
                let overrides_snapshot = guard.contact_overrides.clone();
                let by_target_snapshot = guard.contact_overrides_by_target.clone();
                apply_overrides_to_stores(&mut guard.stores, &overrides_snapshot, &by_target_snapshot);
            }
        }

        tracing::info!(
            users = guard.users.len(),
            branches = guard.branches.len(),
            dropdowns = guard.dropdowns.len(),
            tempad_only = is_tempad_only,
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

    pub async fn refresh_workflow_nodes(&self, pool: &DbPool) {
        let nodes = fetch_workflow_nodes(pool).await;
        let mut guard = self.inner.write().await;
        guard.workflow_nodes = nodes;
    }

    pub async fn refresh_wa_templates(&self, pool: &DbPool) -> Result<(), String> {
        let (wa_templates, wa_missing) = fetch_wa_templates(pool).await?;
        let mut guard = self.inner.write().await;
        guard.wa_templates = wa_templates;
        guard.wa_table_missing = wa_missing;
        Ok(())
    }

    pub async fn set_user_last_wa_template(&self, user_id: Uuid, template_id: i32) {
        let mut guard = self.inner.write().await;
        if let Some(&idx) = guard.users_by_id.get(&user_id) {
            if let Some(user) = guard.users.get_mut(idx) {
                if !user.preferensi.is_object() {
                    user.preferensi = serde_json::json!({});
                }
                if let Some(obj) = user.preferensi.as_object_mut() {
                    obj.insert(
                        "lastWaTemplateId".to_string(),
                        serde_json::json!(template_id),
                    );
                }
            }
        }
    }

    pub async fn refresh_stores(&self, pool: &DbPool) -> Result<(), String> {
        let mut stores = fetch_stores(pool).await?;
        let override_rows = fetch_contact_overrides(pool).await;
        let (contact_overrides, contact_overrides_by_target) =
            build_override_indices(&override_rows);
        if !contact_overrides.is_empty() {
            apply_overrides_to_stores(&mut stores, &contact_overrides, &contact_overrides_by_target);
        }
        let stores_max_updated_at = stores.iter().filter_map(|s| s.updated_at).max();
        let (stores_by_code, supervisors) = index_stores(&stores);
        let for_disk = stores.clone();
        {
            let mut guard = self.inner.write().await;
            guard.stores = stores;
            guard.stores_by_code = stores_by_code;
            guard.supervisors = supervisors;
            guard.contact_overrides = contact_overrides;
            guard.contact_overrides_by_target = contact_overrides_by_target;
            guard.stores_max_updated_at = stores_max_updated_at;
            guard.stores_full_fetches = guard.stores_full_fetches.saturating_add(1);
        }
        self.write_stores_disk_bg(for_disk);
        Ok(())
    }

    pub async fn set_contact_override_in_ram(
        &self,
        scope: &str,
        cabang_key: &str,
        target_key: &str,
        phone: Option<&str>,
    ) {
        let sc = scope.trim().to_lowercase();
        let ck = cabang_key.trim().to_uppercase();
        let tk = normalize_entity_key(target_key);
        if tk.is_empty() {
            return;
        }
        let mut guard = self.inner.write().await;
        match phone.map(str::trim).filter(|s| !s.is_empty()) {
            Some(p) => {
                guard
                    .contact_overrides
                    .insert((sc.clone(), ck.clone(), tk.clone()), p.to_string());
                let entry = guard
                    .contact_overrides_by_target
                    .entry((sc, tk))
                    .or_default();
                if let Some(slot) = entry.iter_mut().find(|(c, _)| c == &ck) {
                    slot.1 = p.to_string();
                } else {
                    entry.push((ck, p.to_string()));
                }
            }
            None => {
                guard.contact_overrides.remove(&(sc.clone(), ck.clone(), tk.clone()));
                if let Some(entry) = guard.contact_overrides_by_target.get_mut(&(sc.clone(), tk.clone())) {
                    entry.retain(|(c, _)| c != &ck);
                    if entry.is_empty() {
                        guard.contact_overrides_by_target.remove(&(sc, tk));
                    }
                }
            }
        }
    }

    /// Update/insert 1 toko langsung di RAM + disk cache tanpa menarik ulang 21.000+ baris dari Supabase!
    pub async fn upsert_store_in_ram(&self, store: MasterTokoRow) {
        let for_disk = {
            let mut guard = self.inner.write().await;
            let key = store.kode_toko.trim().to_uppercase();
            if let Some(&idx) = guard.stores_by_code.get(&key) {
                if let Some(slot) = guard.stores.get_mut(idx) {
                    *slot = store;
                }
            } else {
                guard.stores.push(store);
                guard
                    .stores
                    .sort_by(|a, b| a.kode_toko.cmp(&b.kode_toko));
            }
            let max_upd = guard.stores.iter().filter_map(|s| s.updated_at).max();
            let (stores_by_code, supervisors) = index_stores(&guard.stores);
            guard.stores_by_code = stores_by_code;
            guard.supervisors = supervisors;
            guard.stores_max_updated_at = max_upd;
            guard.stores.clone()
        };
        self.write_stores_disk_bg(for_disk);
    }

    /// Hapus 1 toko langsung di RAM + disk cache tanpa menarik ulang 21.000+ baris dari Supabase!
    pub async fn delete_store_in_ram(&self, kode_toko: &str) {
        let key = kode_toko.trim().to_uppercase();
        let for_disk = {
            let mut guard = self.inner.write().await;
            if let Some(&idx) = guard.stores_by_code.get(&key) {
                if idx < guard.stores.len() {
                    guard.stores.remove(idx);
                    let max_upd = guard.stores.iter().filter_map(|s| s.updated_at).max();
                    let (stores_by_code, supervisors) = index_stores(&guard.stores);
                    guard.stores_by_code = stores_by_code;
                    guard.supervisors = supervisors;
                    guard.stores_max_updated_at = max_upd;
                    Some(guard.stores.clone())
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some(stores) = for_disk {
            self.write_stores_disk_bg(stores);
        }
    }

    /// Perbarui nomor WA AC/AM/Toko langsung di RAM MasterCache + disk cache tanpa refetch 21.000+ toko.
    pub async fn update_contact_phone_in_ram(
        &self,
        scope: &str,
        cabang: Option<&str>,
        nama_ac: Option<&str>,
        nama_am: Option<&str>,
        kode_toko: Option<&str>,
        phone: Option<&str>,
    ) -> usize {
        let cab_key = normalize_override_cabang_key(cabang);
        let ac_key = nama_ac.map(normalize_entity_key).filter(|s| !s.is_empty());
        let am_key = nama_am.map(normalize_entity_key).filter(|s| !s.is_empty());
        let kt_key = kode_toko.map(normalize_entity_key).filter(|s| !s.is_empty());
        let now = Utc::now();
        let phone_opt = phone.map(str::to_string);

        let (updated_count, for_disk) = {
            let mut guard = self.inner.write().await;
            let target_name_key = match scope {
                "ac" => ac_key.as_deref(),
                "am" => am_key.as_deref(),
                _ => None,
            };

            // Jika cabang diisi namun tidak ada toko yang cocok exact cabang (mis. master_toko.cabang NULL / beda ejaan),
            // izinkan fallback ke toko dengan nama AC/AM sama apabila cabangnya kosong atau hanya berada di 1 cabang unik.
            let allow_relaxed_cabang = if !cab_key.is_empty() {
                if let Some(tkey) = target_name_key {
                    let exact_cab_hit = guard.stores.iter().any(|st| {
                        let st_name = if scope == "ac" {
                            st.nama_ac.as_deref()
                        } else {
                            st.nama_am.as_deref()
                        };
                        st_name.map(normalize_entity_key).as_deref() == Some(tkey)
                            && normalize_override_cabang_key(st.cabang.as_deref()) == cab_key
                    });
                    if exact_cab_hit {
                        false
                    } else {
                        let mut distinct_cabs = std::collections::HashSet::new();
                        for st in &guard.stores {
                            let st_name = if scope == "ac" {
                                st.nama_ac.as_deref()
                            } else {
                                st.nama_am.as_deref()
                            };
                            if st_name.map(normalize_entity_key).as_deref() == Some(tkey) {
                                let sc = normalize_override_cabang_key(st.cabang.as_deref());
                                if !sc.is_empty() {
                                    distinct_cabs.insert(sc);
                                }
                            }
                        }
                        distinct_cabs.len() <= 1
                    }
                } else {
                    false
                }
            } else {
                true
            };

            let mut count = 0usize;

            for st in &mut guard.stores {
                let st_cab_key = normalize_override_cabang_key(st.cabang.as_deref());
                let cab_ok = cab_key.is_empty()
                    || st_cab_key == cab_key
                    || (allow_relaxed_cabang);
                let st_kt_key = normalize_entity_key(&st.kode_toko);

                let matched = match scope {
                    "ac" => {
                        if let Some(ref ac) = ac_key {
                            let ac_match = st
                                .nama_ac
                                .as_deref()
                                .map(normalize_entity_key)
                                .as_deref()
                                == Some(ac.as_str());
                            (ac_match && cab_ok)
                                || (!ac_match && kt_key.as_deref() == Some(st_kt_key.as_str()))
                        } else {
                            kt_key.as_deref() == Some(st_kt_key.as_str())
                        }
                    }
                    "am" => {
                        if let Some(ref am) = am_key {
                            let am_match = st
                                .nama_am
                                .as_deref()
                                .map(normalize_entity_key)
                                .as_deref()
                                == Some(am.as_str());
                            (am_match && cab_ok)
                                || (!am_match && kt_key.as_deref() == Some(st_kt_key.as_str()))
                        } else {
                            kt_key.as_deref() == Some(st_kt_key.as_str())
                        }
                    }
                    "toko" => kt_key.as_deref() == Some(st_kt_key.as_str()),
                    _ => false,
                };

                if matched {
                    match scope {
                        "ac" => st.no_ac = phone_opt.clone(),
                        "am" => st.no_am = phone_opt.clone(),
                        "toko" => st.no_toko = phone_opt.clone(),
                        _ => {}
                    }
                    st.updated_at = Some(now);
                    count += 1;
                }
            }

            if count > 0 {
                guard.stores_max_updated_at = Some(now);
                (count, Some(guard.stores.clone()))
            } else {
                (0, None)
            }
        };

        if let Some(stores) = for_disk {
            self.write_stores_disk_bg(stores);
        }
        updated_count
    }

    /// Hemat Egress (~99.9%): cek dulu 1 baris `COUNT(*), MAX(updated_at)` (~32 byte).
    /// Hanya menarik ulang 21.000+ baris `master_toko` jika jumlah baris atau `updated_at` berubah!
    pub async fn refresh_stores_if_changed(&self, pool: &DbPool) -> Result<bool, String> {
        let (cached_count, cached_max) = {
            let g = self.inner.read().await;
            (g.stores.len(), g.stores_max_updated_at)
        };

        if cached_count == 0 {
            self.refresh_stores(pool).await?;
            return Ok(true);
        }

        let header_res: Result<(i64, Option<DateTime<Utc>>), sqlx::Error> = sqlx::query_as(
            "SELECT COUNT(*)::BIGINT, MAX(updated_at) FROM public.master_toko",
        )
        .fetch_one(pool)
        .await;

        let (db_count, db_max) = match header_res {
            Ok(pair) => pair,
            Err(_) => {
                let cnt: i64 =
                    sqlx::query_scalar("SELECT COUNT(*)::BIGINT FROM public.master_toko")
                        .fetch_one(pool)
                        .await
                        .map_err(|e| format!("header count master_toko: {e}"))?;
                (cnt, cached_max)
            }
        };

        if db_count == cached_count as i64 && db_max == cached_max {
            let mut g = self.inner.write().await;
            g.stores_header_skips = g.stores_header_skips.saturating_add(1);
            return Ok(false);
        }

        tracing::info!(
            cached_count,
            db_count,
            "Terdeteksi perubahan master_toko; memuat ulang RAM cache toko"
        );
        self.refresh_stores(pool).await?;
        Ok(true)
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

    /// Resolusi nomor WA terbaru dengan urutan prioritas:
    /// 1) override permanen (`contact_phone_overrides`)
    /// 2) `master_toko` (toko langsung)
    /// 3) `master_toko` sesama AC/AM di cabang sama (atau lintas cabang bila nama unik)
    pub fn resolve_contact_phone(
        &self,
        scope: &str,
        cabang: Option<&str>,
        name: Option<&str>,
        kode_toko: Option<&str>,
    ) -> Option<String> {
        let sc = scope.trim().to_lowercase();
        if sc == "toko" {
            let kt = kode_toko
                .map(normalize_entity_key)
                .filter(|s| !s.is_empty())?;
            if let Some(p) = self
                .contact_overrides
                .get(&(sc, String::new(), kt.clone()))
                .filter(|s| !s.trim().is_empty())
            {
                return Some(p.clone());
            }
            return self
                .get_store(&kt)
                .and_then(|s| s.no_toko.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
        }

        let cab_key = normalize_override_cabang_key(cabang);
        let name_key = name
            .map(normalize_entity_key)
            .filter(|s| !s.is_empty() && s != "-" && s != "TANPA NAMA AC");
        let kt_key = kode_toko
            .map(normalize_entity_key)
            .filter(|s| !s.is_empty() && s != "-");

        // 1. Cek override permanen AC/AM
        if let Some(ref nk) = name_key {
            if let Some(p) = lookup_override_value(
                &self.contact_overrides,
                &self.contact_overrides_by_target,
                &sc,
                &cab_key,
                nk,
            ) {
                return Some(p.to_string());
            }
        }

        // 2. Cek override berdasarkan cabang/nama live dari master_toko
        if let Some(ref kt) = kt_key {
            if let Some(st) = self.get_store(kt) {
                let st_name = if sc == "ac" {
                    st.nama_ac.as_deref()
                } else {
                    st.nama_am.as_deref()
                };
                let st_cab_key = normalize_override_cabang_key(st.cabang.as_deref());
                if let Some(sn) = st_name.map(normalize_entity_key).filter(|s| !s.is_empty()) {
                    if let Some(p) = lookup_override_value(
                        &self.contact_overrides,
                        &self.contact_overrides_by_target,
                        &sc,
                        &st_cab_key,
                        &sn,
                    ) {
                        return Some(p.to_string());
                    }
                }
                let direct_phone = if sc == "ac" {
                    st.no_ac.as_deref()
                } else {
                    st.no_am.as_deref()
                };
                if let Some(p) = direct_phone.map(str::trim).filter(|s| !s.is_empty()) {
                    return Some(p.to_string());
                }
            }
        }

        // 3. Fallback ke toko lain milik AC/AM yang sama di master_toko
        if let Some(ref nk) = name_key {
            let mut unique_fallback: Option<String> = None;
            let mut ambiguous = false;
            for st in &self.stores {
                let st_name = if sc == "ac" {
                    st.nama_ac.as_deref()
                } else {
                    st.nama_am.as_deref()
                };
                if st_name.map(normalize_entity_key).as_deref() != Some(nk.as_str()) {
                    continue;
                }
                let direct_phone = if sc == "ac" {
                    st.no_ac.as_deref()
                } else {
                    st.no_am.as_deref()
                };
                let Some(p) = direct_phone.map(str::trim).filter(|s| !s.is_empty()) else {
                    continue;
                };
                let st_cab_key = normalize_override_cabang_key(st.cabang.as_deref());
                if !cab_key.is_empty() && st_cab_key == cab_key {
                    return Some(p.to_string());
                }
                match unique_fallback {
                    None => unique_fallback = Some(p.to_string()),
                    Some(ref prev) if prev == p => {}
                    Some(_) => ambiguous = true,
                }
            }
            if !ambiguous {
                if let Some(p) = unique_fallback {
                    return Some(p);
                }
            }
        }

        None
    }

    pub fn build_phone_lookup(
        &self,
        scope: &str,
    ) -> (HashMap<(String, String), String>, HashMap<String, Option<String>>) {
        let sc = scope.trim().to_lowercase();
        let mut by_cab_name: HashMap<(String, String), String> = HashMap::new();
        let mut by_name_unique: HashMap<String, Option<String>> = HashMap::new();

        for st in &self.stores {
            let raw_name = if sc == "ac" {
                st.nama_ac.as_deref()
            } else {
                st.nama_am.as_deref()
            };
            let raw_phone = if sc == "ac" {
                st.no_ac.as_deref()
            } else {
                st.no_am.as_deref()
            };
            let Some(name_key) = raw_name.map(normalize_entity_key).filter(|s| !s.is_empty()) else {
                continue;
            };
            let Some(phone) = raw_phone.map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            let cab_key = normalize_override_cabang_key(st.cabang.as_deref());
            by_cab_name
                .entry((cab_key, name_key.clone()))
                .or_insert_with(|| phone.to_string());
            match by_name_unique.get(&name_key) {
                None => {
                    by_name_unique.insert(name_key, Some(phone.to_string()));
                }
                Some(Some(prev)) if prev == phone => {}
                Some(Some(_)) => {
                    by_name_unique.insert(name_key, None);
                }
                Some(None) => {}
            }
        }

        // Override permanen selalu menang di atas master_toko
        for ((ov_scope, ov_cab, ov_target), ov_phone) in &self.contact_overrides {
            if ov_scope != &sc || ov_phone.trim().is_empty() {
                continue;
            }
            by_cab_name.insert((ov_cab.clone(), ov_target.clone()), ov_phone.clone());
            if let Some(entries) = self.contact_overrides_by_target.get(&(sc.clone(), ov_target.clone())) {
                if entries.len() == 1 {
                    by_name_unique.insert(ov_target.clone(), Some(entries[0].1.clone()));
                }
            }
        }

        (by_cab_name, by_name_unique)
    }

    /// Daftar toko binaan AC/AM dari RAM (tanpa query DB)
    pub fn supervised_stores(&self, role: &str, cabang: &str, supervisor_name: &str) -> Vec<&MasterTokoRow> {
        let sup_key = normalize_entity_key(supervisor_name);
        let cab_key = normalize_override_cabang_key(Some(cabang));

        self.stores
            .iter()
            .filter(|st| {
                if !cab_key.is_empty() {
                    let st_cab_key = normalize_override_cabang_key(st.cabang.as_deref());
                    if st_cab_key != cab_key {
                        return false;
                    }
                }
                let target = if role == "AC" {
                    st.nama_ac.as_deref().unwrap_or("")
                } else {
                    st.nama_am.as_deref().unwrap_or("")
                };
                normalize_entity_key(target) == sup_key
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

pub fn default_workflow_nodes() -> Vec<WorkflowNodeRow> {
    vec![
        WorkflowNodeRow {
            id: "req_batal_selesai".to_string(),
            trigger_key: "REQ_BATAL".to_string(),
            action_label: "Pembatalan Selesai".to_string(),
            next_status: "Sudah Batal".to_string(),
            next_grouping: None,
            badge_tone: "purple".to_string(),
            marks_processed: true,
            urutan: 10,
            pos_x: 340,
            pos_y: 40,
            is_active: true,
        },
        WorkflowNodeRow {
            id: "req_batal_ditolak".to_string(),
            trigger_key: "REQ_BATAL".to_string(),
            action_label: "Pembatalan Ditolak".to_string(),
            next_status: "Pembatalan Ditolak".to_string(),
            next_grouping: None,
            badge_tone: "red".to_string(),
            marks_processed: true,
            urutan: 20,
            pos_x: 340,
            pos_y: 120,
            is_active: true,
        },
        WorkflowNodeRow {
            id: "req_batal_diajukan".to_string(),
            trigger_key: "REQ_BATAL".to_string(),
            action_label: "Pembatalan Diajukan (Menunggu)".to_string(),
            next_status: "Eskalasi Pusat Bantuan".to_string(),
            next_grouping: None,
            badge_tone: "amber".to_string(),
            marks_processed: false,
            urutan: 30,
            pos_x: 340,
            pos_y: 200,
            is_active: true,
        },
        WorkflowNodeRow {
            id: "pod_titik_sesuai".to_string(),
            trigger_key: "TIDAK_BISA_POD".to_string(),
            action_label: "Titik Sudah Disesuaikan".to_string(),
            next_status: "Titik Sudah Disesuaikan".to_string(),
            next_grouping: None,
            badge_tone: "emerald".to_string(),
            marks_processed: true,
            urutan: 10,
            pos_x: 340,
            pos_y: 290,
            is_active: true,
        },
        WorkflowNodeRow {
            id: "pod_ditolak".to_string(),
            trigger_key: "TIDAK_BISA_POD".to_string(),
            action_label: "POD Ditolak".to_string(),
            next_status: "POD Ditolak".to_string(),
            next_grouping: None,
            badge_tone: "red".to_string(),
            marks_processed: true,
            urutan: 20,
            pos_x: 340,
            pos_y: 370,
            is_active: true,
        },
        WorkflowNodeRow {
            id: "pod_status_selesai".to_string(),
            trigger_key: "TIDAK_BISA_POD".to_string(),
            action_label: "Status Pesanan Sudah Selesai".to_string(),
            next_status: "Sudah Dikirim".to_string(),
            next_grouping: None,
            badge_tone: "emerald".to_string(),
            marks_processed: true,
            urutan: 30,
            pos_x: 340,
            pos_y: 450,
            is_active: true,
        },
        WorkflowNodeRow {
            id: "dc_belum_proses".to_string(),
            trigger_key: "DC_BELUM".to_string(),
            action_label: "Koordinasi DC Selesai".to_string(),
            next_status: "Selesai".to_string(),
            next_grouping: Some("Kendala Driver / Armada".to_string()),
            badge_tone: "emerald".to_string(),
            marks_processed: true,
            urutan: 10,
            pos_x: 340,
            pos_y: 540,
            is_active: true,
        },
        WorkflowNodeRow {
            id: "lainnya_valid".to_string(),
            trigger_key: "LAINNYA".to_string(),
            action_label: "Validasi Selesai".to_string(),
            next_status: "Selesai".to_string(),
            next_grouping: None,
            badge_tone: "emerald".to_string(),
            marks_processed: true,
            urutan: 10,
            pos_x: 340,
            pos_y: 620,
            is_active: true,
        },
    ]
}

pub async fn insert_workflow_nodes_tx(
    conn: &mut sqlx::PgConnection,
    nodes: &[WorkflowNodeRow],
) -> Result<(), sqlx::Error> {
    if nodes.is_empty() {
        return Ok(());
    }
    let ids: Vec<String> = nodes.iter().map(|n| n.id.clone()).collect();
    let triggers: Vec<String> = nodes.iter().map(|n| n.trigger_key.clone()).collect();
    let labels: Vec<String> = nodes.iter().map(|n| n.action_label.clone()).collect();
    let statuses: Vec<String> = nodes.iter().map(|n| n.next_status.clone()).collect();
    let groupings: Vec<Option<String>> = nodes.iter().map(|n| n.next_grouping.clone()).collect();
    let tones: Vec<String> = nodes.iter().map(|n| n.badge_tone.clone()).collect();
    let marks: Vec<bool> = nodes.iter().map(|n| n.marks_processed).collect();
    let urutans: Vec<i32> = nodes.iter().map(|n| n.urutan).collect();
    let pos_xs: Vec<i32> = nodes.iter().map(|n| n.pos_x).collect();
    let pos_ys: Vec<i32> = nodes.iter().map(|n| n.pos_y).collect();
    let actives: Vec<bool> = nodes.iter().map(|n| n.is_active).collect();

    sqlx::query(
        r#"
        INSERT INTO public.pengajuan_workflow_nodes (
          id, trigger_key, action_label, next_status, next_grouping,
          badge_tone, marks_processed, urutan, pos_x, pos_y, is_active, updated_at
        )
        SELECT u.*, NOW() FROM UNNEST(
          $1::text[], $2::text[], $3::text[], $4::text[], $5::text[],
          $6::text[], $7::bool[], $8::int4[], $9::int4[], $10::int4[], $11::bool[]
        ) AS u
        ON CONFLICT (id) DO NOTHING
        "#,
    )
    .persistent(false)
    .bind(&ids)
    .bind(&triggers)
    .bind(&labels)
    .bind(&statuses)
    .bind(&groupings)
    .bind(&tones)
    .bind(&marks)
    .bind(&urutans)
    .bind(&pos_xs)
    .bind(&pos_ys)
    .bind(&actives)
    .execute(conn)
    .await?;

    Ok(())
}

pub async fn ensure_workflow_nodes_table(pool: &DbPool) -> Result<(), String> {
    let exists: bool = sqlx::query_scalar(
        "SELECT to_regclass('public.pengajuan_workflow_nodes') IS NOT NULL",
    )
    .fetch_one(pool)
    .await
    .unwrap_or(false);

    if exists {
        let has_rows: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM public.pengajuan_workflow_nodes LIMIT 1)",
        )
        .fetch_one(pool)
        .await
        .unwrap_or(false);
        if has_rows {
            return Ok(());
        }
    }

    sqlx::query(
        r#"
        CREATE TABLE IF NOT EXISTS public.pengajuan_workflow_nodes (
          id TEXT PRIMARY KEY,
          trigger_key TEXT NOT NULL,
          action_label TEXT NOT NULL,
          next_status TEXT NOT NULL,
          next_grouping TEXT,
          badge_tone TEXT NOT NULL DEFAULT 'emerald',
          marks_processed BOOLEAN NOT NULL DEFAULT TRUE,
          urutan INTEGER NOT NULL DEFAULT 0,
          pos_x INTEGER NOT NULL DEFAULT 0,
          pos_y INTEGER NOT NULL DEFAULT 0,
          is_active BOOLEAN NOT NULL DEFAULT TRUE,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        "#,
    )
    .execute(pool)
    .await
    .map_err(|e| format!("create pengajuan_workflow_nodes: {e}"))?;

    let _ = sqlx::query(
        "CREATE INDEX IF NOT EXISTS idx_workflow_nodes_trigger_order ON public.pengajuan_workflow_nodes (trigger_key, urutan ASC)",
    )
    .execute(pool)
    .await;

    let mut tx = pool
        .begin()
        .await
        .map_err(|e| format!("begin tx pengajuan_workflow_nodes: {e}"))?;

    sqlx::query("SELECT pg_advisory_xact_lock(7017017)")
        .persistent(false)
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("lock pengajuan_workflow_nodes: {e}"))?;

    let count: i64 = sqlx::query_scalar("SELECT COUNT(*)::BIGINT FROM public.pengajuan_workflow_nodes")
        .persistent(false)
        .fetch_one(&mut *tx)
        .await
        .unwrap_or(0);

    if count == 0 {
        let defaults = default_workflow_nodes();
        insert_workflow_nodes_tx(&mut *tx, &defaults)
            .await
            .map_err(|e| format!("seed pengajuan_workflow_nodes: {e}"))?;
    }

    tx.commit()
        .await
        .map_err(|e| format!("commit pengajuan_workflow_nodes: {e}"))?;

    Ok(())
}

pub async fn ensure_upload_schedule_tables(pool: &DbPool) -> Result<(), String> {
    let all_exist: bool = sqlx::query_scalar(
        "SELECT (to_regclass('public.upload_schedule_members') IS NOT NULL AND to_regclass('public.upload_shift_schedules') IS NOT NULL AND to_regclass('public.upload_activity_logs') IS NOT NULL)",
    )
    .fetch_one(pool)
    .await
    .unwrap_or(false);

    if all_exist {
        let has_members: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM public.upload_schedule_members LIMIT 1)",
        )
        .fetch_one(pool)
        .await
        .unwrap_or(false);
        if has_members {
            return Ok(());
        }
    }

    let ddls = [
        r#"
        CREATE TABLE IF NOT EXISTS public.upload_schedule_members (
          id TEXT PRIMARY KEY,
          user_id UUID REFERENCES public.users_pic(id) ON DELETE SET NULL,
          nama TEXT UNIQUE NOT NULL,
          kategori TEXT NOT NULL DEFAULT 'PIC',
          active_from DATE NOT NULL DEFAULT CURRENT_DATE,
          inactive_from DATE,
          is_active BOOLEAN NOT NULL DEFAULT TRUE,
          urutan INTEGER NOT NULL DEFAULT 0,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        "#,
        r#"
        CREATE TABLE IF NOT EXISTS public.upload_shift_schedules (
          tanggal DATE NOT NULL,
          shift_code TEXT NOT NULL,
          pic_nama TEXT NOT NULL,
          pic_kategori TEXT NOT NULL DEFAULT 'PIC',
          catatan TEXT,
          updated_by TEXT,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (tanggal, shift_code)
        )
        "#,
        "CREATE INDEX IF NOT EXISTS idx_upload_shift_schedules_date ON public.upload_shift_schedules (tanggal ASC, shift_code ASC)",
        r#"
        CREATE TABLE IF NOT EXISTS public.upload_activity_logs (
          id BIGSERIAL PRIMARY KEY,
          session_key TEXT UNIQUE,
          tanggal DATE NOT NULL,
          jam TEXT NOT NULL,
          shift_code TEXT NOT NULL,
          uploaded_by TEXT NOT NULL,
          uploaded_by_user_id TEXT,
          total_rows INTEGER NOT NULL DEFAULT 0,
          inserted_count INTEGER NOT NULL DEFAULT 0,
          updated_count INTEGER NOT NULL DEFAULT 0,
          unchanged_count INTEGER NOT NULL DEFAULT 0,
          ds_count INTEGER NOT NULL DEFAULT 0,
          reg_count INTEGER NOT NULL DEFAULT 0,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        "#,
        "CREATE INDEX IF NOT EXISTS idx_upload_activity_logs_date_shift ON public.upload_activity_logs (tanggal DESC, shift_code, uploaded_by)",
    ];

    for ddl in ddls {
        sqlx::query(ddl)
            .execute(pool)
            .await
            .map_err(|e| format!("ddl upload schedule tables: {e}"))?;
    }

    let mut tx = pool
        .begin()
        .await
        .map_err(|e| format!("begin tx upload_schedule_members: {e}"))?;

    sqlx::query("SELECT pg_advisory_xact_lock(7018018)")
        .persistent(false)
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("lock upload_schedule_members: {e}"))?;

    let count: i64 = sqlx::query_scalar("SELECT COUNT(*)::BIGINT FROM public.upload_schedule_members")
        .persistent(false)
        .fetch_one(&mut *tx)
        .await
        .unwrap_or(0);

    if count == 0 {
        let user_rows = sqlx::query(
            r#"
            SELECT id, nama, role
            FROM public.users_pic
            WHERE is_active = true
            ORDER BY CASE WHEN role = 'pic' THEN 0 ELSE 1 END, nama ASC
            "#,
        )
        .persistent(false)
        .fetch_all(&mut *tx)
        .await
        .unwrap_or_default();

        let pic_only: Vec<_> = user_rows
            .iter()
            .filter(|r| r.get::<String, _>("role") == "pic")
            .collect();
        let chosen = if !pic_only.is_empty() {
            pic_only
        } else {
            user_rows.iter().collect()
        };

        if !chosen.is_empty() {
            let today = today_date_wib();
            let first_of_month =
                NaiveDate::from_ymd_opt(today.year(), today.month(), 1).unwrap_or(today);

            let mut ids = Vec::with_capacity(chosen.len());
            let mut user_ids = Vec::with_capacity(chosen.len());
            let mut names = Vec::with_capacity(chosen.len());
            let mut urutans = Vec::with_capacity(chosen.len());
            for (idx, r) in chosen.iter().enumerate() {
                let uid: Uuid = r.get("id");
                let nama: String = r.get("nama");
                ids.push(format!("usr_{uid}"));
                user_ids.push(uid);
                names.push(nama.trim().to_uppercase());
                urutans.push(((idx + 1) * 10) as i32);
            }

            sqlx::query(
                r#"
                INSERT INTO public.upload_schedule_members (
                  id, user_id, nama, kategori, active_from, is_active, urutan, updated_at
                )
                SELECT u.id, u.user_id, u.nama, 'PIC', $5, TRUE, u.urutan, NOW()
                FROM UNNEST($1::text[], $2::uuid[], $3::text[], $4::int4[]) AS u(id, user_id, nama, urutan)
                ON CONFLICT (nama) DO NOTHING
                "#,
            )
            .persistent(false)
            .bind(&ids)
            .bind(&user_ids)
            .bind(&names)
            .bind(&urutans)
            .bind(first_of_month)
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("seed upload_schedule_members: {e}"))?;
        }
    }

    tx.commit()
        .await
        .map_err(|e| format!("commit upload_schedule_members: {e}"))?;

    Ok(())
}

async fn fetch_workflow_nodes(pool: &DbPool) -> Vec<WorkflowNodeRow> {
    let res = sqlx::query_as::<_, WorkflowNodeRow>(
        r#"
        SELECT id, trigger_key, action_label, next_status, next_grouping,
               badge_tone, marks_processed, urutan, pos_x, pos_y, is_active
        FROM public.pengajuan_workflow_nodes
        ORDER BY trigger_key ASC, urutan ASC, id ASC
        "#,
    )
    .fetch_all(pool)
    .await;

    match res {
        Ok(rows) if !rows.is_empty() => rows,
        _ => default_workflow_nodes(),
    }
}

async fn ensure_wa_template_pengajuan_category(pool: &DbPool) {
    static ENSURED: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
    ENSURED
        .get_or_init(|| async {
            let _ = sqlx::query(
                r#"
                DO $$
                DECLARE
                  rec RECORD;
                  has_valid BOOLEAN := FALSE;
                BEGIN
                  IF to_regclass('public.wa_templates') IS NULL THEN
                    RETURN;
                  END IF;

                  FOR rec IN
                    SELECT conname, pg_get_constraintdef(oid) AS def
                    FROM pg_constraint
                    WHERE conrelid = 'public.wa_templates'::regclass
                      AND contype = 'c'
                      AND pg_get_constraintdef(oid) ILIKE '%kategori%'
                  LOOP
                    IF rec.def ILIKE '%pengajuan_feedback%' THEN
                      has_valid := TRUE;
                    ELSE
                      EXECUTE 'ALTER TABLE public.wa_templates DROP CONSTRAINT ' || quote_ident(rec.conname);
                    END IF;
                  END LOOP;

                  IF NOT has_valid THEN
                    ALTER TABLE public.wa_templates
                      ADD CONSTRAINT wa_templates_kategori_check
                      CHECK (kategori IN ('ac_followup', 'ac_urgent', 'store_followup', 'ticket_detail', 'pengajuan_feedback'));
                  END IF;
                END $$;
                "#,
            )
            .execute(pool)
            .await;
        })
        .await;
}

async fn ensure_wa_template_share_columns(pool: &DbPool) {
    let _ = sqlx::query(
        r#"
        ALTER TABLE public.wa_templates
          ADD COLUMN IF NOT EXISTS owner_user_id TEXT
        "#,
    )
    .execute(pool)
    .await;

    let _ = sqlx::query(
        r#"
        ALTER TABLE public.wa_templates
          ADD COLUMN IF NOT EXISTS is_shared BOOLEAN NOT NULL DEFAULT false
        "#,
    )
    .execute(pool)
    .await;

    let _ = sqlx::query(
        r#"
        UPDATE public.wa_templates
        SET is_shared = true
        WHERE owner_user_id IS NULL AND is_shared = false
        "#,
    )
    .execute(pool)
    .await;
}

async fn fetch_wa_templates(pool: &DbPool) -> Result<(Vec<WaTemplateRow>, bool), String> {
    ensure_wa_template_pengajuan_category(pool).await;

    let select_full = r#"
        SELECT id, nama, kategori, isi_template, auto_rule, is_active, created_by,
               owner_user_id, is_shared, updated_at
        FROM public.wa_templates
        ORDER BY id ASC
    "#;

    let res = sqlx::query_as::<_, WaTemplateRow>(select_full)
        .fetch_all(pool)
        .await;

    match res {
        Ok(rows) => Ok((rows, false)),
        Err(err) => {
            let lower = err.to_string().to_lowercase();
            if lower.contains("owner_user_id") || lower.contains("is_shared") {
                ensure_wa_template_share_columns(pool).await;
                if let Ok(rows) = sqlx::query_as::<_, WaTemplateRow>(select_full)
                    .fetch_all(pool)
                    .await
                {
                    return Ok((rows, false));
                }
                // Fallback baca skema lama jika DB role tidak punya izin ALTER TABLE
                let legacy = sqlx::query_as::<_, WaTemplateRow>(
                    r#"
                    SELECT id, nama, kategori, isi_template, auto_rule, is_active, created_by,
                           NULL::text AS owner_user_id, true AS is_shared, updated_at
                    FROM public.wa_templates
                    ORDER BY id ASC
                    "#,
                )
                .fetch_all(pool)
                .await;
                return match legacy {
                    Ok(rows) => Ok((rows, false)),
                    Err(e2) => Err(format!("fetch wa_templates legacy: {e2}")),
                };
            }
            if lower.contains("does not exist") || lower.contains("wa_templates") {
                Ok((Vec::new(), true))
            } else {
                Err(format!("fetch wa_templates: {err}"))
            }
        }
    }
}

pub fn normalize_override_cabang_key(raw: Option<&str>) -> String {
    match raw.map(str::trim).filter(|s| !s.is_empty() && *s != "-") {
        Some(s) => normalize_entity_key(s),
        None => String::new(),
    }
}

fn build_override_indices(
    rows: &[ContactPhoneOverrideRow],
) -> (
    HashMap<(String, String, String), String>,
    HashMap<(String, String), Vec<(String, String)>>,
) {
    let mut exact = HashMap::with_capacity(rows.len());
    let mut by_target: HashMap<(String, String), Vec<(String, String)>> = HashMap::new();
    for r in rows {
        let sc = r.scope.trim().to_lowercase();
        let ck = normalize_override_cabang_key(Some(&r.cabang_key));
        let tk = normalize_entity_key(&r.target_key);
        let phone = r.phone.trim();
        if sc.is_empty() || tk.is_empty() || phone.is_empty() {
            continue;
        }
        exact.insert((sc.clone(), ck.clone(), tk.clone()), phone.to_string());
        let list = by_target.entry((sc, tk)).or_default();
        if let Some(slot) = list.iter_mut().find(|(c, _)| c == &ck) {
            slot.1 = phone.to_string();
        } else {
            list.push((ck, phone.to_string()));
        }
    }
    (exact, by_target)
}

fn lookup_override_value<'a>(
    exact: &'a HashMap<(String, String, String), String>,
    by_target: &'a HashMap<(String, String), Vec<(String, String)>>,
    scope: &str,
    cab_key: &str,
    target_key: &str,
) -> Option<&'a str> {
    if let Some(p) = exact.get(&(scope.to_string(), cab_key.to_string(), target_key.to_string())) {
        return Some(p.as_str());
    }
    if !cab_key.is_empty() {
        if let Some(p) = exact.get(&(scope.to_string(), String::new(), target_key.to_string())) {
            return Some(p.as_str());
        }
    }
    if let Some(list) = by_target.get(&(scope.to_string(), target_key.to_string())) {
        if list.len() == 1 {
            return Some(list[0].1.as_str());
        }
    }
    None
}

fn apply_overrides_to_stores(
    stores: &mut [MasterTokoRow],
    exact: &HashMap<(String, String, String), String>,
    by_target: &HashMap<(String, String), Vec<(String, String)>>,
) {
    for st in stores {
        let kt_key = normalize_entity_key(&st.kode_toko);
        if let Some(p) = exact.get(&("toko".to_string(), String::new(), kt_key)) {
            st.no_toko = Some(p.clone());
        }
        let cab_key = normalize_override_cabang_key(st.cabang.as_deref());
        if let Some(ac_key) = st
            .nama_ac
            .as_deref()
            .map(normalize_entity_key)
            .filter(|s| !s.is_empty())
        {
            if let Some(p) = lookup_override_value(exact, by_target, "ac", &cab_key, &ac_key) {
                st.no_ac = Some(p.to_string());
            }
        }
        if let Some(am_key) = st
            .nama_am
            .as_deref()
            .map(normalize_entity_key)
            .filter(|s| !s.is_empty())
        {
            if let Some(p) = lookup_override_value(exact, by_target, "am", &cab_key, &am_key) {
                st.no_am = Some(p.to_string());
            }
        }
    }
}

pub async fn ensure_contact_overrides_table(pool: &DbPool) -> Result<(), String> {
    static ENSURED: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
    ENSURED
        .get_or_try_init(|| async {
            let exists: bool = sqlx::query_scalar(
                "SELECT to_regclass('public.contact_phone_overrides') IS NOT NULL",
            )
            .fetch_one(pool)
            .await
            .unwrap_or(false);
            if exists {
                return Ok::<(), String>(());
            }

            sqlx::query(
                r#"
                CREATE TABLE IF NOT EXISTS public.contact_phone_overrides (
                  scope TEXT NOT NULL CHECK (scope IN ('ac', 'am', 'toko')),
                  cabang_key TEXT NOT NULL DEFAULT '',
                  target_key TEXT NOT NULL,
                  phone TEXT NOT NULL,
                  updated_by TEXT,
                  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                  PRIMARY KEY (scope, cabang_key, target_key)
                )
                "#,
            )
            .execute(pool)
            .await
            .map_err(|e| format!("create contact_phone_overrides: {e}"))?;

            let _ = sqlx::query(
                "CREATE INDEX IF NOT EXISTS idx_contact_phone_overrides_scope_target ON public.contact_phone_overrides (scope, target_key)",
            )
            .execute(pool)
            .await;

            let _ = sqlx::query(
                "ALTER TABLE public.contact_phone_overrides ENABLE ROW LEVEL SECURITY",
            )
            .execute(pool)
            .await;

            Ok::<(), String>(())
        })
        .await
        .map(|_| ())
}

pub async fn upsert_contact_override_sql(
    pool: &DbPool,
    scope: &str,
    cabang_key: &str,
    target_key: &str,
    phone: &str,
    updated_by: Option<&str>,
) -> Result<(), String> {
    ensure_contact_overrides_table(pool).await?;
    sqlx::query(
        r#"
        INSERT INTO public.contact_phone_overrides (scope, cabang_key, target_key, phone, updated_by, updated_at)
        VALUES ($1, $2, $3, $4, $5, now())
        ON CONFLICT (scope, cabang_key, target_key) DO UPDATE
        SET phone = EXCLUDED.phone,
            updated_by = EXCLUDED.updated_by,
            updated_at = now()
        "#,
    )
    .bind(scope.trim().to_lowercase())
    .bind(cabang_key.trim().to_uppercase())
    .bind(normalize_entity_key(target_key))
    .bind(phone.trim())
    .bind(updated_by)
    .execute(pool)
    .await
    .map_err(|e| format!("upsert contact_phone_overrides: {e}"))?;
    Ok(())
}

pub async fn delete_contact_override_sql(
    pool: &DbPool,
    scope: &str,
    cabang_key: &str,
    target_key: &str,
) -> Result<(), String> {
    ensure_contact_overrides_table(pool).await?;
    sqlx::query(
        r#"
        DELETE FROM public.contact_phone_overrides
        WHERE scope = $1 AND cabang_key = $2 AND target_key = $3
        "#,
    )
    .bind(scope.trim().to_lowercase())
    .bind(cabang_key.trim().to_uppercase())
    .bind(normalize_entity_key(target_key))
    .execute(pool)
    .await
    .map_err(|e| format!("delete contact_phone_overrides: {e}"))?;
    Ok(())
}

/// Terapkan ulang semua nomor override permanen ke `public.master_toko` setelah upload CSV kontak,
/// agar upload ulang file kontak lama/kosong tidak pernah menimpa nomor yang sudah diperbarui PIC.
pub async fn apply_contact_overrides_to_master_sql(pool: &DbPool) -> Result<u64, String> {
    ensure_contact_overrides_table(pool).await?;
    let mut updated: u64 = 0;

    let toko_res = sqlx::query(
        r#"
        UPDATE public.master_toko mt
        SET no_toko = ov.phone, updated_at = now()
        FROM public.contact_phone_overrides ov
        WHERE ov.scope = 'toko'
          AND ov.target_key = REGEXP_REPLACE(UPPER(BTRIM(mt.kode_toko)), '\s+', ' ', 'g')
          AND COALESCE(mt.no_toko, '') IS DISTINCT FROM ov.phone
        "#,
    )
    .execute(pool)
    .await
    .map_err(|e| format!("reapply toko overrides: {e}"))?;
    updated += toko_res.rows_affected();

    let ac_res = sqlx::query(
        r#"
        UPDATE public.master_toko mt
        SET no_ac = ov.phone, updated_at = now()
        FROM public.contact_phone_overrides ov
        WHERE ov.scope = 'ac'
          AND ov.target_key = REGEXP_REPLACE(UPPER(BTRIM(COALESCE(mt.nama_ac, ''))), '\s+', ' ', 'g')
          AND (
            ov.cabang_key = ''
            OR ov.cabang_key = REGEXP_REPLACE(UPPER(BTRIM(COALESCE(mt.cabang, ''))), '\s+', ' ', 'g')
          )
          AND COALESCE(mt.no_ac, '') IS DISTINCT FROM ov.phone
        "#,
    )
    .execute(pool)
    .await
    .map_err(|e| format!("reapply ac overrides: {e}"))?;
    updated += ac_res.rows_affected();

    let am_res = sqlx::query(
        r#"
        UPDATE public.master_toko mt
        SET no_am = ov.phone, updated_at = now()
        FROM public.contact_phone_overrides ov
        WHERE ov.scope = 'am'
          AND ov.target_key = REGEXP_REPLACE(UPPER(BTRIM(COALESCE(mt.nama_am, ''))), '\s+', ' ', 'g')
          AND (
            ov.cabang_key = ''
            OR ov.cabang_key = REGEXP_REPLACE(UPPER(BTRIM(COALESCE(mt.cabang, ''))), '\s+', ' ', 'g')
          )
          AND COALESCE(mt.no_am, '') IS DISTINCT FROM ov.phone
        "#,
    )
    .execute(pool)
    .await
    .map_err(|e| format!("reapply am overrides: {e}"))?;
    updated += am_res.rows_affected();

    Ok(updated)
}

async fn fetch_contact_overrides(pool: &DbPool) -> Vec<ContactPhoneOverrideRow> {
    // Jalur baca murni (tanpa DDL/lock): jika tabel belum ada, langsung kembalikan kosong.
    let exists: bool = sqlx::query_scalar(
        "SELECT to_regclass('public.contact_phone_overrides') IS NOT NULL",
    )
    .fetch_one(pool)
    .await
    .unwrap_or(false);
    if !exists {
        return Vec::new();
    }
    sqlx::query_as::<_, ContactPhoneOverrideRow>(
        r#"
        SELECT scope, cabang_key, target_key, phone, updated_by, updated_at
        FROM public.contact_phone_overrides
        ORDER BY updated_at ASC
        "#,
    )
    .fetch_all(pool)
    .await
    .unwrap_or_default()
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn upsert_and_delete_store_in_ram_updates_indices() {
        let cache = MasterCache::new();
        let store = MasterTokoRow {
            kode_toko: "1A01".to_string(),
            nama_toko: "ALFAMART TEST".to_string(),
            no_toko: Some("08123456789".to_string()),
            cabang: Some("DC CIKOKOL".to_string()),
            tipe_toko: Some("REG".to_string()),
            nama_ac: Some("AC SATU".to_string()),
            no_ac: None,
            nama_am: Some("AM SATU".to_string()),
            no_am: None,
            updated_at: Some(Utc::now()),
        };

        cache.upsert_store_in_ram(store.clone()).await;
        {
            let g = cache.read().await;
            assert_eq!(g.stores.len(), 1);
            assert_eq!(g.get_store("1a01").map(|s| s.nama_toko.as_str()), Some("ALFAMART TEST"));
            assert_eq!(g.supervisors.len(), 2);
        }

        let mut updated = store;
        updated.nama_toko = "ALFAMART UPDATED".to_string();
        cache.upsert_store_in_ram(updated).await;
        {
            let g = cache.read().await;
            assert_eq!(g.stores.len(), 1);
            assert_eq!(g.get_store("1A01").map(|s| s.nama_toko.as_str()), Some("ALFAMART UPDATED"));
        }

        cache.delete_store_in_ram("1a01").await;
        {
            let g = cache.read().await;
            assert!(g.stores.is_empty());
            assert!(g.get_store("1A01").is_none());
            assert!(g.supervisors.is_empty());
        }
    }

    #[tokio::test]
    async fn contact_override_persists_over_master_and_handles_extra_spaces() {
        let cache = MasterCache::new();
        let store = MasterTokoRow {
            kode_toko: "2S77".to_string(),
            nama_toko: "ALFAMART DEMO".to_string(),
            no_toko: Some("08111111111".to_string()),
            cabang: None,
            tipe_toko: Some("REG".to_string()),
            nama_ac: Some("BUDI  SANTOSO".to_string()),
            no_ac: Some("08222222222".to_string()),
            nama_am: Some("ANDI WIJAYA".to_string()),
            no_am: None,
            updated_at: Some(Utc::now()),
        };

        cache.upsert_store_in_ram(store).await;
        cache
            .set_contact_override_in_ram("ac", "JAKARTA TIMUR", "BUDI SANTOSO", Some("08999999999"))
            .await;

        let g = cache.read().await;
        assert_eq!(
            g.resolve_contact_phone("ac", Some("JAKARTA TIMUR"), Some("Budi   Santoso"), Some("2S77"))
                .as_deref(),
            Some("08999999999")
        );
        // Fallback unik lintas-cabang saat cabang di tiket berbeda / cabang di master_toko NULL
        assert_eq!(
            g.resolve_contact_phone("ac", Some("DC CIKOKOL"), Some("BUDI SANTOSO"), Some("2S77"))
                .as_deref(),
            Some("08999999999")
        );
    }
}
