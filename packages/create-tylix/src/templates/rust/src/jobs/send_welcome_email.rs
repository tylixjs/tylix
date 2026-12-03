//! Queued with `{ "userId": ... }` when someone signs up (POST
//! /api/register). An error retries the job, then marks it failed with
//! the error on its row in the jobs table.

use tylix::prelude::*;

pub async fn handle(job: Job) -> Result<(), JobError> {
    let db = job.ctx.db()?;
    let user = db
        .table("users")
        .where_eq("id", job.payload["userId"].clone())
        .first()
        .await?;
    let Some(user) = user else {
        return Ok(()); // deleted since sign-up: nothing to send
    };

    // Send a real email with job.ctx.mail() (views in resources/mail).
    // Logged here so the job is visible in the worker.
    let email = user["email"].as_str().unwrap_or_default();
    println!("Welcome email for {email} (user {})", user["id"]);
    Ok(())
}
