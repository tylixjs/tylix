//! Seeders: starting or sample data. `tylix db:seed` runs them in order;
//! `tylix db:seed --class DatabaseSeeder` runs one.

use tylix::prelude::*;

pub fn all(s: &mut Seeders) {
    s.seeder("DatabaseSeeder", database_seeder);
}

async fn database_seeder(ctx: Ctx) -> Result<(), TaskError> {
    let db = ctx.db()?;
    // e.g.:
    // db.table("posts").insert(row! { "title" => "First post", "body" => "..." }).await?;
    let _ = db;
    Ok(())
}
