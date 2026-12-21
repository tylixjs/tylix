use serde_json::Value;
use tylix_core::time::now_iso;

use crate::{Db, DbError, Dialect, Row, RunResult};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Direction {
    Asc,
    Desc,
}

#[derive(Debug, Clone)]
enum Condition {
    Eq(String, Value),
    Ne(String, Value),
    /// `column <op> ?` for `<`, `<=`, `>`, `>=`, `LIKE`.
    Op(String, &'static str, Value),
    In(String, Vec<Value>),
    NotIn(String, Vec<Value>),
}

/// A comparison for [`Query::where_op`].
fn operator(op: &str) -> Option<&'static str> {
    Some(match op.trim().to_ascii_uppercase().as_str() {
        "=" => "=",
        "!=" | "<>" => "<>",
        "<" => "<",
        "<=" => "<=",
        ">" => ">",
        ">=" => ">=",
        "LIKE" => "LIKE",
        "NOT LIKE" => "NOT LIKE",
        _ => return None,
    })
}

/// A query on one table, like the ORM's `Model.query()`:
///
/// ```ignore
/// db.table("auth_sessions").where_eq("user_id", 7).order_by("id", Direction::Desc).get().await?;
/// db.table("users").where_eq("id", 7).update(row! { "name" => "Ann" }).await?;
/// ```
///
/// Values are always bound, never put into the SQL. Column and table
/// names are quoted, so they come from the code, not from requests.
#[derive(Debug, Clone)]
pub struct Query<'a> {
    db: &'a Db,
    table: String,
    conditions: Vec<Condition>,
    order: Vec<(String, Direction)>,
    limit: Option<u64>,
    offset: Option<u64>,
}

impl<'a> Query<'a> {
    pub(crate) fn new(db: &'a Db, table: &str) -> Self {
        Self {
            db,
            table: table.to_string(),
            conditions: Vec::new(),
            order: Vec::new(),
            limit: None,
            offset: None,
        }
    }

    /// `column = value` (`column IS NULL` for null).
    pub fn where_eq(mut self, column: &str, value: impl Into<Value>) -> Self {
        self.conditions.push(Condition::Eq(column.into(), value.into()));
        self
    }

    /// `column <> value` (`column IS NOT NULL` for null).
    pub fn where_ne(mut self, column: &str, value: impl Into<Value>) -> Self {
        self.conditions.push(Condition::Ne(column.into(), value.into()));
        self
    }

    /// `column <op> value`, with `op` one of `=`, `!=`, `<`, `<=`, `>`,
    /// `>=`, `like`, `not like` (as the ORM's `where(column, op, value)`).
    /// An unknown operator panics: it comes from the code, not a request.
    pub fn where_op(mut self, column: &str, op: &str, value: impl Into<Value>) -> Self {
        let value = value.into();
        match operator(op) {
            Some("=") => self.conditions.push(Condition::Eq(column.into(), value)),
            Some("<>") => self.conditions.push(Condition::Ne(column.into(), value)),
            Some(op) => self.conditions.push(Condition::Op(column.into(), op, value)),
            None => panic!("where_op: unknown operator {op:?}"),
        }
        self
    }

    /// `column IN (...)` (an empty list matches nothing).
    pub fn where_in<V: Into<Value>>(mut self, column: &str, values: impl IntoIterator<Item = V>) -> Self {
        self.conditions.push(Condition::In(
            column.into(),
            values.into_iter().map(Into::into).collect(),
        ));
        self
    }

    /// `column NOT IN (...)` (an empty list matches everything).
    pub fn where_not_in<V: Into<Value>>(mut self, column: &str, values: impl IntoIterator<Item = V>) -> Self {
        self.conditions.push(Condition::NotIn(
            column.into(),
            values.into_iter().map(Into::into).collect(),
        ));
        self
    }

    /// `column IS NULL`.
    pub fn where_null(self, column: &str) -> Self {
        self.where_eq(column, Value::Null)
    }

    /// `column IS NOT NULL`.
    pub fn where_not_null(self, column: &str) -> Self {
        self.where_ne(column, Value::Null)
    }

    pub fn order_by(mut self, column: &str, direction: Direction) -> Self {
        self.order.push((column.into(), direction));
        self
    }

    pub fn limit(mut self, limit: u64) -> Self {
        self.limit = Some(limit);
        self
    }

    pub fn offset(mut self, offset: u64) -> Self {
        self.offset = Some(offset);
        self
    }

    fn where_sql(&self, params: &mut Vec<Value>) -> String {
        if self.conditions.is_empty() {
            return String::new();
        }
        let parts: Vec<String> = self
            .conditions
            .iter()
            .map(|c| match c {
                Condition::Eq(col, Value::Null) => format!("{} IS NULL", self.db.quote(col)),
                Condition::Ne(col, Value::Null) => format!("{} IS NOT NULL", self.db.quote(col)),
                Condition::Eq(col, v) => {
                    params.push(v.clone());
                    format!("{} = ?", self.db.quote(col))
                }
                Condition::Ne(col, v) => {
                    params.push(v.clone());
                    format!("{} <> ?", self.db.quote(col))
                }
                Condition::Op(col, op, v) => {
                    params.push(v.clone());
                    // LIKE matches regardless of case on every database, as
                    // in Node: MySQL and SQLite already do, PostgreSQL and
                    // CockroachDB need ILIKE.
                    let op = match (*op, self.db.dialect()) {
                        ("LIKE", Dialect::Postgres | Dialect::Cockroach) => "ILIKE",
                        ("NOT LIKE", Dialect::Postgres | Dialect::Cockroach) => "NOT ILIKE",
                        (op, _) => op,
                    };
                    format!("{} {op} ?", self.db.quote(col))
                }
                Condition::In(_, values) if values.is_empty() => "1 = 0".into(),
                Condition::NotIn(_, values) if values.is_empty() => "1 = 1".into(),
                Condition::In(col, values) | Condition::NotIn(col, values) => {
                    params.extend(values.iter().cloned());
                    let not = if matches!(c, Condition::NotIn(..)) { "NOT " } else { "" };
                    format!(
                        "{} {not}IN ({})",
                        self.db.quote(col),
                        vec!["?"; values.len()].join(", ")
                    )
                }
            })
            .collect();
        format!(" WHERE {}", parts.join(" AND "))
    }

    fn select_sql(&self, columns: &str) -> (String, Vec<Value>) {
        let mut params = Vec::new();
        let mut sql = format!("SELECT {columns} FROM {}", self.db.quote(&self.table));
        sql.push_str(&self.where_sql(&mut params));
        if !self.order.is_empty() {
            let order: Vec<String> = self
                .order
                .iter()
                .map(|(col, dir)| {
                    format!(
                        "{} {}",
                        self.db.quote(col),
                        if *dir == Direction::Asc { "ASC" } else { "DESC" }
                    )
                })
                .collect();
            sql.push_str(&format!(" ORDER BY {}", order.join(", ")));
        }
        if let Some(limit) = self.limit {
            sql.push_str(&format!(" LIMIT {limit}"));
        }
        if let Some(offset) = self.offset {
            // An offset without a limit: SQLite and MySQL need a LIMIT.
            if self.limit.is_none() {
                match self.db.dialect() {
                    Dialect::Sqlite => sql.push_str(" LIMIT -1"),
                    Dialect::Mysql | Dialect::Mariadb => sql.push_str(" LIMIT 18446744073709551615"),
                    Dialect::Postgres | Dialect::Cockroach => {}
                }
            }
            sql.push_str(&format!(" OFFSET {offset}"));
        }
        (sql, params)
    }

    /// Every matching row.
    pub async fn get(self) -> Result<Vec<Row>, DbError> {
        let (sql, params) = self.select_sql("*");
        self.db.all(&sql, &params).await
    }

    /// The first matching row.
    pub async fn first(self) -> Result<Option<Row>, DbError> {
        let db = self.db;
        let (sql, params) = self.limit(1).select_sql("*");
        db.get(&sql, &params).await
    }

    /// [`Query::get`], each row read into `T` (see [`crate::from_row`]).
    pub async fn get_as<T: serde::de::DeserializeOwned>(self) -> Result<Vec<T>, DbError> {
        self.get().await?.into_iter().map(crate::from_row).collect()
    }

    /// [`Query::first`], read into `T`.
    pub async fn first_as<T: serde::de::DeserializeOwned>(self) -> Result<Option<T>, DbError> {
        self.first().await?.map(crate::from_row).transpose()
    }

    /// How many rows match.
    pub async fn count(self) -> Result<u64, DbError> {
        // Order, limit and offset don't change a count (and PostgreSQL
        // refuses ORDER BY next to an aggregate).
        let counted = Query {
            order: Vec::new(),
            limit: None,
            offset: None,
            ..self.clone()
        };
        let (sql, params) = counted.select_sql("COUNT(*) AS count");
        let row = self.db.get(&sql, &params).await?;
        Ok(row
            .and_then(|r| r.get("count").and_then(crate::as_i64))
            .map_or(0, |n| n.max(0) as u64))
    }

    /// Whether any row matches.
    pub async fn exists(self) -> Result<bool, DbError> {
        let db = self.db;
        let (sql, params) = self.limit(1).select_sql("1 AS one");
        Ok(db.get(&sql, &params).await?.is_some())
    }

    /// One column of every matching row.
    pub async fn pluck(self, column: &str) -> Result<Vec<Value>, DbError> {
        let quoted = self.db.quote(column);
        let (sql, params) = self.select_sql(&quoted);
        Ok(self
            .db
            .all(&sql, &params)
            .await?
            .into_iter()
            .filter_map(|mut row| row.remove(column))
            .collect())
    }

    fn insert_sql(&self, values: Row) -> Result<(String, Vec<Value>), DbError> {
        if values.is_empty() {
            return Err(DbError::new(format!("insert into {} needs values", self.table)));
        }
        let columns: Vec<String> = values.keys().map(|k| self.db.quote(k)).collect();
        let marks = vec!["?"; values.len()].join(", ");
        let sql = format!(
            "INSERT INTO {} ({}) VALUES ({marks})",
            self.db.quote(&self.table),
            columns.join(", ")
        );
        Ok((sql, values.into_iter().map(|(_, v)| v).collect()))
    }

    /// Inserts a row and returns its id.
    pub async fn insert(self, values: Row) -> Result<i64, DbError> {
        let (sql, params) = self.insert_sql(values)?;
        let result = self.db.run(&sql, &params).await?;
        result
            .last_insert_id
            .ok_or_else(|| DbError::new(format!("insert into {} returned no id", self.table)))
    }

    /// Inserts a row and returns it as stored (defaults and generated
    /// columns filled in): one statement with `RETURNING *` where the
    /// database has it, else the insert and a read by `key`.
    pub async fn insert_returning(self, values: Row, key: &str) -> Result<Row, DbError> {
        let db = self.db;
        let table = self.table.clone();
        if db.dialect().has_returning() {
            let (sql, params) = self.insert_sql(values)?;
            return db
                .get(&format!("{sql} RETURNING *"), &params)
                .await?
                .ok_or_else(|| DbError::new(format!("insert into {table} returned no row")));
        }
        let id = self.insert(values).await?;
        db.table(&table)
            .where_eq(key, id)
            .first()
            .await?
            .ok_or_else(|| DbError::new(format!("the new row in {table} is gone")))
    }

    /// `Model.create()`: inserts with `created_at` and `updated_at` set to
    /// now, and returns the stored row.
    pub async fn create(self, mut values: Row) -> Result<Row, DbError> {
        let now = now_iso();
        values.insert("created_at".into(), Value::from(now.clone()));
        values.insert("updated_at".into(), Value::from(now));
        self.insert_returning(values, "id").await
    }

    fn update_sql(&self, values: Row) -> Result<(String, Vec<Value>), DbError> {
        if values.is_empty() || self.conditions.is_empty() {
            return Err(DbError::new("update() needs values and at least one condition."));
        }
        let mut params: Vec<Value> = Vec::new();
        let sets: Vec<String> = values
            .into_iter()
            .map(|(k, v)| {
                params.push(v);
                format!("{} = ?", self.db.quote(&k))
            })
            .collect();
        let mut sql = format!("UPDATE {} SET {}", self.db.quote(&self.table), sets.join(", "));
        sql.push_str(&self.where_sql(&mut params));
        Ok((sql, params))
    }

    /// Updates every matching row; returns how many changed.
    pub async fn update(self, values: Row) -> Result<u64, DbError> {
        let (sql, params) = self.update_sql(values)?;
        Ok(self.db.run(&sql, &params).await?.changes)
    }

    /// Updates the matching rows and returns them as stored, in one
    /// statement (`RETURNING *`), or `None` where the database has no
    /// `RETURNING` (MySQL, MariaDB): the rows are updated, and the caller
    /// reads them back.
    pub async fn update_returning(self, values: Row) -> Result<Option<Vec<Row>>, DbError> {
        let db = self.db;
        if !db.dialect().has_returning() {
            self.update(values).await?;
            return Ok(None);
        }
        let (sql, params) = self.update_sql(values)?;
        Ok(Some(db.all(&format!("{sql} RETURNING *"), &params).await?))
    }

    /// [`Query::update`] with `updated_at` set to now (`Model.update()` /
    /// `Model.updateWhere()`).
    pub async fn touch_update(self, mut values: Row) -> Result<u64, DbError> {
        values.insert("updated_at".into(), Value::from(now_iso()));
        self.update(values).await
    }

    /// Deletes every matching row; returns how many there were.
    pub async fn delete(self) -> Result<u64, DbError> {
        if self.conditions.is_empty() {
            return Err(DbError::new("delete() needs at least one condition."));
        }
        let mut params = Vec::new();
        let mut sql = format!("DELETE FROM {}", self.db.quote(&self.table));
        sql.push_str(&self.where_sql(&mut params));
        let RunResult { changes, .. } = self.db.run(&sql, &params).await?;
        Ok(changes)
    }
}
