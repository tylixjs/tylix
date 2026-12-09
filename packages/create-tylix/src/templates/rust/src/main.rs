//! The app's API. Pages, migrations, the database and the auth tables are
//! the same ones the Node backend uses; see rfcs/0001-rust-backend.md in
//! the Tylix repository.

mod jobs;
mod routes;
mod schedule;
mod seeders;
#[cfg(test)]
mod tests;

// The pages and public/ files `tylix build` compiled (empty in debug
// builds, where `tylix dev` serves them).
static PACK: &[u8] = tylix::include_pack!();

fn main() {
    app().run();
}

/// The app: main runs it, and the tests in tests.rs build it too
/// (tylix::testing).
pub fn app() -> tylix::App {
    tylix::App::new()
        .pack(PACK)
        // Sign-up, login, sessions: POST /api/register, /api/login,
        // /api/auth/refresh, /api/auth/logout, GET /api/me, ...
        .auth()
        .routes(routes::all)
        // tylix queue:work
        .jobs(jobs::all)
        // tylix db:seed
        .seeders(seeders::all)
        // tylix schedule:work
        .schedule(schedule::all)
}
