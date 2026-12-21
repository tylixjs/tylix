//! Models: a table as a Rust type, the way `@tylix/orm`'s `Model` is a
//! table as a class. Derive it with `#[derive(Model)]` (crate `tylix`):
//!
//! ```ignore
//! #[derive(Model, Serialize, Deserialize, Api)]
//! #[model(table = "posts", soft_deletes, fillable(title, body, user_id))]
//! pub struct Post {
//!     pub id: i64,
//!     pub title: String,
//!     pub body: String,
//!     #[model(belongs_to = User)]
//!     pub user_id: i64,
//!     pub created_at: String,
//!     pub updated_at: String,
//! }
//!
//! let post = Post::find(db, 7).await?;                       // Option<Post>
//! let mine = Post::query(db).where_eq("user_id", 3).latest().get().await?;
//! let post = Post::create(db, row! { "title" => "Hi", "body" => "..." }).await?;
//! let post = post.update(db, row! { "title" => "Hello" }).await?;
//! post.delete(db).await?;                                    // sets deleted_at
//! let author = post.user(db).await?;                         // belongs_to
//! ```
//!
//! As in the ORM: `create`/`update` keep only the fillable columns (all
//! columns when none are listed), set `created_at`/`updated_at` with
//! timestamps on (the default), and return the stored row.

use std::marker::PhantomData;

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tylix_core::time::now_iso;

use crate::query::{Direction, Query};
use crate::{Db, DbError, Row, from_row};

/// A table as a Rust type. Implemented by `#[derive(Model)]`.
pub trait Model: Serialize + DeserializeOwned + Send + Sync + Unpin + 'static {
    /// The table (`#[model(table = "posts")]`, default: the snake_case
    /// plural of the type's name).
    const TABLE: &'static str;
    /// The primary key column.
    const KEY: &'static str = "id";
    /// `created_at` / `updated_at` set on create and update.
    const TIMESTAMPS: bool = true;
    /// `delete` sets `deleted_at` instead of removing the row, and queries
    /// skip deleted rows.
    const SOFT_DELETES: bool = false;
    /// The columns `create` and `update` accept (empty: every column).
    const FILLABLE: &'static [&'static str] = &[];

    /// The value of this row's primary key.
    fn key(&self) -> Value;
}

/// A query on a model's table, giving models back.
pub struct ModelQuery<'a, M: Model> {
    query: Query<'a>,
    _model: PhantomData<fn() -> M>,
}

impl<'a, M: Model> ModelQuery<'a, M> {
    pub(crate) fn new(db: &'a Db, with_trashed: bool) -> Self {
        let mut query = db.table(M::TABLE);
        if M::SOFT_DELETES && !with_trashed {
            query = query.where_null("deleted_at");
        }
        Self {
            query,
            _model: PhantomData,
        }
    }

    fn map(self, f: impl FnOnce(Query<'a>) -> Query<'a>) -> Self {
        Self {
            query: f(self.query),
            _model: PhantomData,
        }
    }

    pub fn where_eq(self, column: &str, value: impl Into<Value>) -> Self {
        self.map(|q| q.where_eq(column, value))
    }
    pub fn where_ne(self, column: &str, value: impl Into<Value>) -> Self {
        self.map(|q| q.where_ne(column, value))
    }
    pub fn where_op(self, column: &str, op: &str, value: impl Into<Value>) -> Self {
        self.map(|q| q.where_op(column, op, value))
    }
    pub fn where_in<V: Into<Value>>(self, column: &str, values: impl IntoIterator<Item = V>) -> Self {
        self.map(|q| q.where_in(column, values))
    }
    pub fn where_null(self, column: &str) -> Self {
        self.map(|q| q.where_null(column))
    }
    pub fn where_not_null(self, column: &str) -> Self {
        self.map(|q| q.where_not_null(column))
    }
    pub fn order_by(self, column: &str, direction: Direction) -> Self {
        self.map(|q| q.order_by(column, direction))
    }
    /// Newest first (`created_at DESC`).
    pub fn latest(self) -> Self {
        self.order_by("created_at", Direction::Desc)
    }
    /// Oldest first (`created_at ASC`).
    pub fn oldest(self) -> Self {
        self.order_by("created_at", Direction::Asc)
    }
    pub fn limit(self, limit: u64) -> Self {
        self.map(|q| q.limit(limit))
    }
    pub fn offset(self, offset: u64) -> Self {
        self.map(|q| q.offset(offset))
    }

    pub async fn get(self) -> Result<Vec<M>, DbError> {
        self.query.get_as().await
    }
    pub async fn first(self) -> Result<Option<M>, DbError> {
        self.query.first_as().await
    }
    pub async fn count(self) -> Result<u64, DbError> {
        self.query.count().await
    }
    pub async fn exists(self) -> Result<bool, DbError> {
        self.query.exists().await
    }

    /// `Model.paginate()`: `{ data, meta: { page, limit, total, totalPages } }`
    /// with `page` from 1 and `limit` from 1 to 100.
    pub async fn paginate(self, page: u64, limit: u64) -> Result<Page<M>, DbError> {
        let page = page.max(1);
        let limit = limit.clamp(1, 100);
        let total = self.query.clone().count().await?;
        let data = self.query.limit(limit).offset((page - 1) * limit).get_as().await?;
        Ok(Page {
            data,
            meta: PageMeta {
                page,
                limit,
                total,
                total_pages: total.div_ceil(limit),
            },
        })
    }

    /// Updates every matching row (no fillable filter: for check-and-set
    /// like `Model.updateWhere`); returns how many changed.
    pub async fn update(self, mut values: Row) -> Result<u64, DbError> {
        if M::TIMESTAMPS {
            values.insert("updated_at".into(), Value::from(now_iso()));
        }
        self.query.update(values).await
    }

    /// The plain query (rows as JSON).
    pub fn rows(self) -> Query<'a> {
        self.query
    }
}

/// One page of [`ModelQuery::paginate`].
#[derive(Debug, Clone, Serialize)]
pub struct Page<M> {
    pub data: Vec<M>,
    pub meta: PageMeta,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct PageMeta {
    pub page: u64,
    pub limit: u64,
    pub total: u64,
    #[serde(rename = "totalPages")]
    pub total_pages: u64,
}

fn to_values(input: impl Serialize, what: &str) -> Result<Row, DbError> {
    match serde_json::to_value(input).map_err(|e| DbError::new(format!("{what}: {e}")))? {
        Value::Object(row) => Ok(row),
        other => Err(DbError::new(format!("{what} needs named fields, got {other}"))),
    }
}

fn fillable<M: Model>(values: Row, what: &str) -> Result<Row, DbError> {
    let kept: Row = if M::FILLABLE.is_empty() {
        values
            .into_iter()
            .filter(|(k, _)| k != M::KEY && k != "created_at" && k != "updated_at")
            .collect()
    } else {
        values
            .into_iter()
            .filter(|(k, _)| M::FILLABLE.contains(&k.as_str()))
            .collect()
    };
    if kept.is_empty() {
        return Err(DbError::new(format!(
            "No fillable fields provided for {} {what}.",
            M::TABLE
        )));
    }
    Ok(kept)
}

/// What `#[derive(Model)]` gives every model, as plain functions.
#[doc(hidden)]
pub mod ops {
    use super::*;

    pub fn query<M: Model>(db: &Db) -> ModelQuery<'_, M> {
        ModelQuery::new(db, false)
    }

    pub fn with_trashed<M: Model>(db: &Db) -> ModelQuery<'_, M> {
        ModelQuery::new(db, true)
    }

    pub async fn find<M: Model>(db: &Db, id: impl Into<Value>) -> Result<Option<M>, DbError> {
        query::<M>(db).where_eq(M::KEY, id).first().await
    }

    pub async fn all<M: Model>(db: &Db) -> Result<Vec<M>, DbError> {
        query::<M>(db).get().await
    }

    pub async fn create<M: Model>(db: &Db, input: impl Serialize) -> Result<M, DbError> {
        let mut values = fillable::<M>(to_values(input, "create")?, "create()")?;
        if M::TIMESTAMPS {
            let now = now_iso();
            values.insert("created_at".into(), Value::from(now.clone()));
            values.insert("updated_at".into(), Value::from(now));
        }
        from_row(db.table(M::TABLE).insert_returning(values, M::KEY).await?)
    }

    pub async fn update<M: Model>(db: &Db, model: &M, input: impl Serialize) -> Result<M, DbError> {
        update_by_key::<M>(db, model.key(), input)
            .await?
            .ok_or_else(|| DbError::new(format!("{} {} is gone", M::TABLE, model.key())))
    }

    pub async fn update_by_key<M: Model>(
        db: &Db,
        id: impl Into<Value>,
        input: impl Serialize,
    ) -> Result<Option<M>, DbError> {
        let id = id.into();
        let mut values = fillable::<M>(to_values(input, "update")?, "update()")?;
        if M::TIMESTAMPS {
            values.insert("updated_at".into(), Value::from(now_iso()));
        }
        match db
            .table(M::TABLE)
            .where_eq(M::KEY, id.clone())
            .update_returning(values)
            .await?
        {
            // As find() would: a soft-deleted row is not there.
            Some(rows) => rows
                .into_iter()
                .next()
                .filter(|row| !M::SOFT_DELETES || row.get("deleted_at").is_none_or(|v| v.is_null()))
                .map(from_row)
                .transpose(),
            None => find::<M>(db, id).await,
        }
    }

    pub async fn delete<M: Model>(db: &Db, model: &M) -> Result<bool, DbError> {
        delete_by_key::<M>(db, model.key()).await
    }

    pub async fn delete_by_key<M: Model>(db: &Db, id: impl Into<Value>) -> Result<bool, DbError> {
        let query = db.table(M::TABLE).where_eq(M::KEY, id);
        let changed = if M::SOFT_DELETES {
            let mut values = Row::new();
            values.insert("deleted_at".into(), json!(now_iso()));
            if M::TIMESTAMPS {
                values.insert("updated_at".into(), json!(now_iso()));
            }
            query.where_null("deleted_at").update(values).await?
        } else {
            query.delete().await?
        };
        Ok(changed > 0)
    }

    /// Removes the row even with soft deletes.
    pub async fn force_delete<M: Model>(db: &Db, model: &M) -> Result<bool, DbError> {
        Ok(db.table(M::TABLE).where_eq(M::KEY, model.key()).delete().await? > 0)
    }

    /// Brings a soft-deleted row back.
    pub async fn restore<M: Model>(db: &Db, model: &M) -> Result<bool, DbError> {
        Ok(db
            .table(M::TABLE)
            .where_eq(M::KEY, model.key())
            .update(crate::row! { "deleted_at" => Value::Null })
            .await?
            > 0)
    }

    pub async fn belongs_to<P: Model>(db: &Db, foreign_key: Value) -> Result<Option<P>, DbError> {
        if foreign_key.is_null() {
            return Ok(None);
        }
        find::<P>(db, foreign_key).await
    }

    pub fn has_many<'a, C: Model>(db: &'a Db, foreign_key: &str, key: Value) -> ModelQuery<'a, C> {
        query::<C>(db).where_eq(foreign_key, key)
    }
}

/// Eager loading: the relations of many rows, one query per relation
/// (`WHERE key IN (...)`) instead of one per row. Results are keyed by
/// [`key_of`], so a `BIGINT` read as text or as a number matches either
/// way.
///
/// ```ignore
/// let ids: Vec<Value> = posts.iter().map(|p| p.id.into()).collect();
/// let comments = has_many_in::<Comment>(db, "post_id", ids).await?;
/// for post in &posts {
///     let mine = comments.get(&key_of(&post.id.into())).cloned().unwrap_or_default();
/// }
/// let authors = belongs_to_in::<User>(db, user_ids).await?;  // key -> User
/// ```
pub mod eager {
    use std::collections::{HashMap, HashSet};

    use super::*;

    /// Keys this many to a query: far below every database's limit.
    const CHUNK: usize = 1000;

    /// The text a key compares by: `"7"` for `7`, `7.0` or `"7"`; `""`
    /// for null.
    pub fn key_of(value: &Value) -> String {
        match value {
            Value::Null => String::new(),
            Value::String(s) => s.clone(),
            Value::Number(n) => match n.as_f64() {
                Some(f) if f.fract() == 0.0 && f.abs() < 9.0e15 => format!("{}", f as i64),
                _ => n.to_string(),
            },
            other => other.to_string(),
        }
    }

    /// The model `M`'s rows (its scopes applied) whose `column` is one of
    /// `keys`; null and repeated keys left out.
    async fn rows_in<M: Model>(db: &Db, column: &str, keys: Vec<Value>) -> Result<Vec<Row>, DbError> {
        let mut seen = HashSet::new();
        let unique: Vec<Value> = keys
            .into_iter()
            .filter(|k| !k.is_null() && seen.insert(key_of(k)))
            .collect();
        let mut out = Vec::new();
        for chunk in unique.chunks(CHUNK) {
            out.extend(
                ops::query::<M>(db)
                    .where_in(column, chunk.to_vec())
                    .rows()
                    .get()
                    .await?,
            );
        }
        Ok(out)
    }

    /// The children of many parents in one query: the rows of `C` whose
    /// `foreign_key` is one of `keys`, grouped by [`key_of`] their foreign
    /// key. A parent without children has no entry.
    pub async fn has_many_in<C: Model>(
        db: &Db,
        foreign_key: &str,
        keys: Vec<Value>,
    ) -> Result<HashMap<String, Vec<C>>, DbError> {
        let mut out: HashMap<String, Vec<C>> = HashMap::new();
        for row in rows_in::<C>(db, foreign_key, keys).await? {
            let key = key_of(row.get(foreign_key).unwrap_or(&Value::Null));
            out.entry(key).or_default().push(from_row(row)?);
        }
        Ok(out)
    }

    /// The parents many rows point at, in one query: the rows of `P` whose
    /// key is one of `keys`, by [`key_of`]. A missing parent has no entry.
    pub async fn belongs_to_in<P: Model>(db: &Db, keys: Vec<Value>) -> Result<HashMap<String, P>, DbError> {
        let mut out = HashMap::new();
        for row in rows_in::<P>(db, P::KEY, keys).await? {
            let key = key_of(row.get(P::KEY).unwrap_or(&Value::Null));
            out.insert(key, from_row(row)?);
        }
        Ok(out)
    }

    #[cfg(test)]
    mod tests {
        use super::key_of;
        use serde_json::json;

        #[test]
        fn keys_compare_as_text() {
            assert_eq!(key_of(&json!(7)), "7");
            assert_eq!(key_of(&json!(7.0)), "7");
            assert_eq!(key_of(&json!("7")), "7");
            assert_eq!(key_of(&json!(null)), "");
            assert_eq!(key_of(&json!(1.5)), "1.5");
        }
    }
}
