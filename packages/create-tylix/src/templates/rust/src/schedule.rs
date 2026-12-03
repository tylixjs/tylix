//! Scheduled tasks: `tylix schedule:work` runs them, in the server's local
//! time. A failing task is logged and the others keep running.

use tylix::prelude::*;

pub fn all(s: &mut Schedule) {
    // e.g.:
    // s.daily("03:00", "cleanup", cleanup);
    // s.every("5m", "sync", sync);
    let _ = s;
}

// async fn cleanup(ctx: Ctx) -> Result<(), TaskError> {
//     ctx.db()?.table("posts").where_eq("status", "draft").delete().await?;
//     Ok(())
// }
