//! What every request of a Tylix app shares, behind [`crate::Ctx`].

use std::sync::Arc;

use tylix_core::Env;
use tylix_db::Db;

use crate::auth::AuthState;
use crate::store::Store;

#[derive(Debug)]
pub struct Shared {
    pub env: Env,
    /// The database, or why there is none (DATABASE_DRIVER unsupported).
    pub db: Result<Db, String>,
    pub store: Option<Store>,
    pub cache: Option<crate::cache::Cache>,
    pub mailer: tylix_mail::Mailer,
    pub auth: Option<Arc<AuthState>>,
    pub permissions: Option<crate::permissions::Permissions>,
    /// PDFs and workbooks, through the Node worker (started on first use).
    pub documents: crate::documents::Renderer,
    /// The app folder.
    pub base_dir: std::path::PathBuf,
    /// Where files stay, made at first use.
    pub storage: std::sync::OnceLock<Result<crate::storage::Storage, crate::storage::StorageError>>,
}
