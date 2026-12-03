//! One scenario on every database: SQLite always, and MySQL, MariaDB,
//! PostgreSQL and CockroachDB when a URL for them is set:
//!
//! ```sh
//! TYLIX_TEST_MYSQL=mysql://root:secret@127.0.0.1:33306/tylix_test \
//! TYLIX_TEST_MARIADB=mariadb://root:secret@127.0.0.1:33307/tylix_test \
//! TYLIX_TEST_POSTGRES=postgres://postgres:secret@127.0.0.1:35432/tylix_test \
//! cargo test -p tylix-db --test drivers
//! ```
//!
//! Tables use the column types the ORM's migrations create on each
//! database, and values are written the way the ORM writes them (ISO
//! times, JSON as text, booleans as 1/true), so this checks that a row
//! reads as it does in Node.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tylix_db::{Db, Dialect, Direction, Model, model_ops, row};

fn databases() -> Vec<(String, Db)> {
    let mut out = vec![("sqlite".to_string(), Db::from_url("sqlite::memory:").unwrap())];
    for var in [
        "TYLIX_TEST_MYSQL",
        "TYLIX_TEST_MARIADB",
        "TYLIX_TEST_POSTGRES",
        "TYLIX_TEST_COCKROACH",
    ] {
        if let Ok(url) = std::env::var(var)
            && !url.is_empty()
        {
            out.push((var.to_string(), Db::from_url(&url).unwrap()));
        }
    }
    out
}

// The ORM's column types per database (MysqlAdapter, PostgresAdapter, ...).
fn create_table(db: &Db, table: &str) -> String {
    let (inc, string, boolean, datetime, json, float) = match db.dialect() {
        Dialect::Sqlite => (
            "INTEGER PRIMARY KEY AUTOINCREMENT",
            "TEXT",
            "INTEGER",
            "TEXT",
            "TEXT",
            "REAL",
        ),
        Dialect::Mysql | Dialect::Mariadb => (
            "INT AUTO_INCREMENT PRIMARY KEY",
            "VARCHAR(255)",
            "TINYINT(1)",
            "DATETIME",
            "JSON",
            "DOUBLE",
        ),
        Dialect::Postgres | Dialect::Cockroach => (
            "SERIAL PRIMARY KEY",
            "TEXT",
            "BOOLEAN",
            "TIMESTAMP",
            "JSONB",
            "DOUBLE PRECISION",
        ),
    };
    let q = |n: &str| db.quote(n);
    format!(
        "CREATE TABLE {} ({} {inc}, {} {string}, {} {string} UNIQUE, {} {boolean}, {} {float}, {} {json}, {} {datetime}, {} {datetime}, {} {datetime}, {} {datetime})",
        q(table),
        q("id"),
        q("title"),
        q("slug"),
        q("published"),
        q("score"),
        q("meta"),
        q("published_at"),
        q("deleted_at"),
        q("created_at"),
        q("updated_at"),
    )
}

async fn fresh(db: &Db, table: &str) {
    db.run(&format!("DROP TABLE IF EXISTS {}", db.quote(table)), &[])
        .await
        .unwrap();
    db.run(&create_table(db, table), &[]).await.unwrap();
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
struct Post {
    id: i64,
    title: String,
    slug: String,
    published: Value,
    score: Option<f64>,
    meta: Value,
    published_at: Option<String>,
    deleted_at: Option<String>,
    created_at: String,
    updated_at: String,
}

impl Model for Post {
    const TABLE: &'static str = "tylix_test_posts";
    const SOFT_DELETES: bool = true;
    const FILLABLE: &'static [&'static str] = &["title", "slug", "published", "score", "meta", "published_at"];
    fn key(&self) -> Value {
        json!(self.id)
    }
}

#[tokio::test]
async fn values_read_like_the_node_drivers() {
    for (name, db) in databases() {
        let table = "tylix_test_values";
        fresh(&db, table).await;
        let row = db
            .table(table)
            .create(row! {
                "title" => "Hello",
                "slug" => "hello",
                "published" => true,
                "score" => 2.5,
                "meta" => json!({ "tags": ["a"] }).to_string(),
                "published_at" => "2026-12-02T09:30:00.123Z",
            })
            .await
            .unwrap_or_else(|e| panic!("{name}: {e} {:?}", e.sql()));
        let keys: Vec<&str> = row.keys().map(String::as_str).collect();
        assert_eq!(
            keys,
            [
                "id",
                "title",
                "slug",
                "published",
                "score",
                "meta",
                "published_at",
                "deleted_at",
                "created_at",
                "updated_at"
            ],
            "{name}: columns in table order"
        );
        assert_eq!(row["id"], json!(1), "{name}");
        assert_eq!(row["score"], json!(2.5), "{name}");
        assert_eq!(row["deleted_at"], Value::Null, "{name}");
        match db.dialect() {
            Dialect::Sqlite => {
                assert_eq!(row["published"], json!(1));
                assert_eq!(row["meta"], json!("{\"tags\":[\"a\"]}"));
                assert_eq!(row["published_at"], json!("2026-12-02T09:30:00.123Z"));
            }
            Dialect::Mysql | Dialect::Mariadb => {
                assert_eq!(row["published"], json!(1), "{name}");
                if db.dialect() == Dialect::Mysql {
                    assert_eq!(row["meta"], json!({ "tags": ["a"] }), "{name}: JSON parsed");
                }
                // DATETIME keeps seconds (the ORM drops the milliseconds).
                assert_eq!(row["published_at"], json!("2026-12-02T09:30:00.000Z"), "{name}");
            }
            Dialect::Postgres | Dialect::Cockroach => {
                assert_eq!(row["published"], json!(true), "{name}");
                assert_eq!(row["meta"], json!({ "tags": ["a"] }), "{name}");
                assert_eq!(row["published_at"], json!("2026-12-02T09:30:00.123Z"), "{name}");
            }
        }
        let created = row["created_at"].as_str().unwrap();
        assert!(created.len() == 24 && created.ends_with('Z'), "{name}: {created}");

        // Values the server converts (pg's untyped parameters): a number
        // into a boolean, text compared with an integer, "1" as a boolean.
        db.table(table)
            .where_eq("id", "1")
            .update(row! { "published" => 0, "score" => "4" })
            .await
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        let again = db.table(table).where_eq("id", 1).first().await.unwrap().unwrap();
        assert_eq!(again["score"], json!(4.0), "{name}");
        assert!(
            matches!(again["published"], Value::Bool(false)) || again["published"] == json!(0),
            "{name}"
        );

        // Counting, conditions, ordering, offsets.
        for i in 2..=5 {
            db.table(table)
                .insert(row! { "title" => format!("Post {i}"), "slug" => format!("p{i}") })
                .await
                .unwrap();
        }
        assert_eq!(db.table(table).count().await.unwrap(), 5, "{name}");
        assert_eq!(
            db.table(table).where_op("id", ">=", 3).count().await.unwrap(),
            3,
            "{name}"
        );
        assert_eq!(
            db.table(table).where_in("slug", ["p2", "p4"]).count().await.unwrap(),
            2,
            "{name}"
        );
        assert_eq!(
            db.table(table)
                .where_in("slug", Vec::<String>::new())
                .count()
                .await
                .unwrap(),
            0
        );
        let slugs = db
            .table(table)
            .order_by("id", Direction::Desc)
            .offset(3)
            .pluck("slug")
            .await
            .unwrap();
        assert_eq!(slugs, [json!("p2"), json!("hello")], "{name}");
        assert!(db.table(table).where_eq("slug", "p3").exists().await.unwrap());
        assert!(db.has_table(table).await.unwrap(), "{name}");
        assert!(!db.has_table("tylix_test_missing").await.unwrap(), "{name}");
        assert_eq!(db.columns(table).await.unwrap()[..2], ["id", "title"], "{name}");

        let err = db
            .table(table)
            .insert(row! { "title" => "Dup", "slug" => "p3" })
            .await
            .unwrap_err();
        assert!(err.is_unique_violation(), "{name}: {err}");
        let err = db.table("tylix_test_missing").get().await.unwrap_err();
        assert!(err.is_missing_table(), "{name}: {err}");
        db.run(&format!("DROP TABLE {}", db.quote(table)), &[]).await.unwrap();
    }
}

#[tokio::test]
async fn models() {
    for (name, db) in databases() {
        fresh(&db, Post::TABLE).await;
        let post: Post = model_ops::create(
            &db,
            json!({ "title": "First", "slug": "first", "id": 99, "meta": "{}", "ignored": true }),
        )
        .await
        .unwrap_or_else(|e| panic!("{name}: {e}"));
        assert_eq!(post.id, 1, "{name}: id isn't fillable");
        assert_eq!(post.title, "First");
        let post: Post = model_ops::update(&db, &post, json!({ "title": "Renamed" }))
            .await
            .unwrap();
        assert_eq!(post.title, "Renamed");
        for i in 0..4 {
            let _: Post = model_ops::create(&db, json!({ "title": format!("P{i}"), "slug": format!("s{i}") }))
                .await
                .unwrap();
        }
        let page = model_ops::query::<Post>(&db)
            .order_by("id", Direction::Asc)
            .paginate(2, 2)
            .await
            .unwrap();
        assert_eq!(page.meta.total, 5, "{name}");
        assert_eq!(page.meta.total_pages, 3);
        assert_eq!(
            page.data.iter().map(|p| p.slug.as_str()).collect::<Vec<_>>(),
            ["s1", "s2"]
        );

        // Soft deletes: gone from queries, still in the table, restorable.
        assert!(model_ops::delete(&db, &post).await.unwrap());
        assert!(model_ops::find::<Post>(&db, 1).await.unwrap().is_none(), "{name}");
        assert_eq!(model_ops::query::<Post>(&db).count().await.unwrap(), 4);
        assert_eq!(model_ops::with_trashed::<Post>(&db).count().await.unwrap(), 5);
        assert!(model_ops::restore(&db, &post).await.unwrap());
        assert!(model_ops::find::<Post>(&db, 1).await.unwrap().is_some(), "{name}");
        assert!(model_ops::force_delete(&db, &post).await.unwrap());
        assert_eq!(model_ops::with_trashed::<Post>(&db).count().await.unwrap(), 4);
        db.run(&format!("DROP TABLE {}", db.quote(Post::TABLE)), &[])
            .await
            .unwrap();
    }
}

// where_op(col, "like", ...) matches regardless of case on every database,
// as in Node (PostgreSQL and CockroachDB use ILIKE).
#[tokio::test]
async fn like_ignores_case_everywhere() {
    for (name, db) in databases() {
        let table = "tylix_test_like";
        fresh(&db, table).await;
        for (title, slug) in [("Hello World", "a"), ("HELLO there", "b"), ("Goodbye", "c")] {
            db.table(table)
                .insert(serde_json::from_value(json!({ "title": title, "slug": slug })).unwrap())
                .await
                .unwrap();
        }
        let like = db
            .table(table)
            .where_op("title", "like", "hello%")
            .count()
            .await
            .unwrap();
        assert_eq!(like, 2, "{name}: LIKE");
        let not_like = db
            .table(table)
            .where_op("title", "not like", "%WORLD")
            .count()
            .await
            .unwrap();
        assert_eq!(not_like, 2, "{name}: NOT LIKE");
        db.run(&format!("DROP TABLE {}", db.quote(table)), &[]).await.unwrap();
    }
}
