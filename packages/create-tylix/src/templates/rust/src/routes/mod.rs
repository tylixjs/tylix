//! The app's routes. Each one's argument and return types become its
//! types in the typed client (app/types/api.d.ts), so a page calling
//! `useApi("/api/hello")` knows what comes back.

mod posts;
mod uploads;

use tylix::prelude::*;

pub fn all(r: &mut Router) {
    r.get("/api/hello", hello);
    posts::routes(r);
    uploads::routes(r);
}

#[derive(Serialize, Api)]
pub struct Hello {
    message: String,
    backend: String,
}

async fn hello() -> Json<Hello> {
    Json(Hello {
        message: "Hello from Rust".into(),
        backend: "rust".into(),
    })
}
