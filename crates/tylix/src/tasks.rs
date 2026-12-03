//! Seeders (`db:seed`) and scheduled tasks (`schedule:work`), written in
//! Rust: what `app/seeders/DatabaseSeeder` and `app/schedule` are for a
//! Node app. `tylix db:seed` and `tylix schedule:work` run the app binary
//! when it registers any.
//!
//! ```ignore
//! App::new()
//!     .seeders(|s| {
//!         s.seeder("DatabaseSeeder", |ctx: Ctx| async move {
//!             ctx.db()?.table("posts").insert(row! { "title" => "First post" }).await?;
//!             Ok(())
//!         });
//!     })
//!     .schedule(|s| {
//!         s.daily("03:00", "prune-uploads", |ctx: Ctx| async move { Ok(()) });
//!         s.every("5m", "sync-rates", |ctx: Ctx| async move { Ok(()) });
//!     })
//! ```
//!
//! Handlers return `Result<(), TaskError>`; `?` works on any error.

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use crate::Ctx;
use crate::shared::Shared;

/// What a seeder or scheduled task fails with (any error converts).
pub type TaskError = crate::queue::JobError;

type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;
type Handler = Arc<dyn Fn(Ctx) -> BoxFuture<Result<(), TaskError>> + Send + Sync>;

fn handler<F, Fut>(f: F) -> Handler
where
    F: Fn(Ctx) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Result<(), TaskError>> + Send + 'static,
{
    Arc::new(move |ctx| Box::pin(f(ctx)))
}

/// The seeders `db:seed` runs, in the order they were registered.
#[derive(Default)]
pub struct Seeders {
    entries: Vec<(String, Handler)>,
}

impl Seeders {
    /// Registers a seeder. `tylix db:seed` runs every seeder in order;
    /// `tylix db:seed --class <name>` runs one.
    pub fn seeder<F, Fut>(&mut self, name: &str, f: F) -> &mut Self
    where
        F: Fn(Ctx) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<(), TaskError>> + Send + 'static,
    {
        self.entries.retain(|(n, _)| n != name);
        self.entries.push((name.to_string(), handler(f)));
        self
    }

    pub fn names(&self) -> Vec<String> {
        self.entries.iter().map(|(n, _)| n.clone()).collect()
    }

    pub(crate) async fn run(&self, shared: Arc<Shared>, only: Option<&str>) -> Result<(), String> {
        if self.entries.is_empty() {
            return Err(
                "This app registers no seeders: add them with App::seeders(|s| s.seeder(\"DatabaseSeeder\", handler))."
                    .into(),
            );
        }
        let chosen: Vec<&(String, Handler)> = match only {
            Some(name) => {
                let found: Vec<_> = self.entries.iter().filter(|(n, _)| n == name).collect();
                if found.is_empty() {
                    return Err(format!(
                        "No seeder named \"{name}\". Registered: {}.",
                        self.names().join(", ")
                    ));
                }
                found
            }
            None => self.entries.iter().collect(),
        };
        for (name, run) in chosen {
            println!("Seeding {name}...");
            run(Ctx::for_worker(shared.clone()))
                .await
                .map_err(|err| format!("{name} failed: {}", err.message))?;
        }
        println!("✔ Database seeded");
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum When {
    /// Every so often, first at the first check after start.
    Every(Duration),
    /// Once a day at this local time (hour, minute).
    Daily(u32, u32),
}

struct Task {
    name: String,
    when: When,
    run: Handler,
}

/// Parses "30s", "5m" or "1h", as Node's `scheduler.every()` does.
fn parse_interval(text: &str) -> Option<Duration> {
    let text = text.trim();
    let unit = text.chars().last()?;
    let number: u64 = text[..text.len() - unit.len_utf8()].parse().ok()?;
    let seconds = match unit {
        's' => number,
        'm' => number * 60,
        'h' => number * 3600,
        _ => return None,
    };
    (seconds > 0).then(|| Duration::from_secs(seconds))
}

/// "30s", "5m", "2h": the largest unit that divides it.
fn interval_text(every: Duration) -> String {
    match every.as_secs() {
        s if s % 3600 == 0 => format!("{}h", s / 3600),
        s if s % 60 == 0 => format!("{}m", s / 60),
        s => format!("{s}s"),
    }
}

/// Parses "HH:MM" (24-hour).
fn parse_time(text: &str) -> Option<(u32, u32)> {
    let (h, m) = text.trim().split_once(':')?;
    let (h, m) = (h.parse::<u32>().ok()?, m.parse::<u32>().ok()?);
    (h < 24 && m < 60).then_some((h, m))
}

/// The tasks `schedule:work` runs.
#[derive(Default)]
pub struct Schedule {
    tasks: Vec<Task>,
}

impl Schedule {
    /// Runs `f` every `interval` ("30s", "5m", "1h"), as Node's
    /// `scheduler.every()`. Panics on an interval it can't read, so a typo
    /// stops the app at startup.
    pub fn every<F, Fut>(&mut self, interval: &str, name: &str, f: F) -> &mut Self
    where
        F: Fn(Ctx) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<(), TaskError>> + Send + 'static,
    {
        let every = parse_interval(interval).unwrap_or_else(|| {
            panic!("Invalid interval \"{interval}\" for task \"{name}\": expected e.g. \"30s\", \"5m\", \"1h\".")
        });
        self.tasks.push(Task {
            name: name.to_string(),
            when: When::Every(every),
            run: handler(f),
        });
        self
    }

    /// Runs `f` once a day at `time` ("03:00", server local time), as
    /// Node's `scheduler.daily()`. Panics on a time it can't read.
    pub fn daily<F, Fut>(&mut self, time: &str, name: &str, f: F) -> &mut Self
    where
        F: Fn(Ctx) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<(), TaskError>> + Send + 'static,
    {
        let (hour, minute) = parse_time(time).unwrap_or_else(|| {
            panic!("Invalid time \"{time}\" for task \"{name}\": expected \"HH:MM\", e.g. \"03:00\".")
        });
        self.tasks.push(Task {
            name: name.to_string(),
            when: When::Daily(hour, minute),
            run: handler(f),
        });
        self
    }

    pub fn is_empty(&self) -> bool {
        self.tasks.is_empty()
    }

    /// "<name> (every 5m)" / "<name> (daily 03:00)", for `describe()`.
    pub fn describe(&self) -> Vec<String> {
        self.tasks
            .iter()
            .map(|t| match t.when {
                When::Every(d) => format!("{} (every {})", t.name, interval_text(d)),
                When::Daily(h, m) => format!("{} (daily {h:02}:{m:02})", t.name),
            })
            .collect()
    }

    /// Checks every 30 s (as Node) until SIGINT/SIGTERM and runs what is
    /// due, one task at a time. A failing task is logged; the others run.
    pub(crate) async fn run(self, shared: Arc<Shared>) -> Result<(), String> {
        if self.tasks.is_empty() {
            return Err(
                "This app schedules nothing: add tasks with App::schedule(|s| s.every(\"5m\", \"name\", handler))."
                    .into(),
            );
        }
        let stopping = Arc::new(AtomicBool::new(false));
        {
            let stopping = stopping.clone();
            tokio::spawn(async move {
                crate::app::shutdown_signal().await;
                stopping.store(true, Ordering::SeqCst);
            });
        }
        println!(
            "Scheduler running ({} task(s): {}) — checking every 30s for due tasks...\n",
            self.tasks.len(),
            self.describe().join(", ")
        );
        let mut state = State::new(&self.tasks);
        let mut elapsed = Duration::ZERO;
        while !stopping.load(Ordering::SeqCst) {
            // Sleep in short steps so a signal stops the scheduler quickly.
            tokio::time::sleep(Duration::from_millis(250)).await;
            elapsed += Duration::from_millis(250);
            if elapsed < CHECK_EVERY {
                continue;
            }
            elapsed = Duration::ZERO;
            for index in state.due(
                &self.tasks,
                std::time::Instant::now(),
                chrono::Local::now().naive_local(),
            ) {
                let task = &self.tasks[index];
                if let Err(err) = (task.run)(Ctx::for_worker(shared.clone())).await {
                    tracing::error!("Scheduled task \"{}\" failed: {}", task.name, err.message);
                }
            }
        }
        Ok(())
    }
}

const CHECK_EVERY: Duration = Duration::from_secs(30);

/// When each task last ran.
struct State {
    last: Vec<Option<std::time::Instant>>,
    last_day: Vec<Option<chrono::NaiveDate>>,
}

impl State {
    fn new(tasks: &[Task]) -> Self {
        Self {
            last: vec![None; tasks.len()],
            last_day: vec![None; tasks.len()],
        }
    }

    /// The tasks due at this check, marked as run.
    fn due(&mut self, tasks: &[Task], now: std::time::Instant, local: chrono::NaiveDateTime) -> Vec<usize> {
        use chrono::Timelike;
        let mut due = Vec::new();
        for (i, task) in tasks.iter().enumerate() {
            match task.when {
                When::Every(every) => {
                    if self.last[i].is_none_or(|last| now.duration_since(last) >= every) {
                        self.last[i] = Some(now);
                        due.push(i);
                    }
                }
                When::Daily(hour, minute) => {
                    let today = local.date();
                    if local.hour() == hour && local.minute() == minute && self.last_day[i] != Some(today) {
                        self.last_day[i] = Some(today);
                        due.push(i);
                    }
                }
            }
        }
        due
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn noop(_: Ctx) -> std::future::Ready<Result<(), TaskError>> {
        std::future::ready(Ok(()))
    }

    #[test]
    fn intervals_and_times_like_node() {
        assert_eq!(parse_interval("30s"), Some(Duration::from_secs(30)));
        assert_eq!(parse_interval("5m"), Some(Duration::from_secs(300)));
        assert_eq!(parse_interval("2h"), Some(Duration::from_secs(7200)));
        for bad in ["", "5", "m", "5d", "-5m", "0s", "5 m"] {
            assert_eq!(parse_interval(bad), None, "{bad}");
        }
        assert_eq!(parse_time("03:00"), Some((3, 0)));
        assert_eq!(parse_time("23:59"), Some((23, 59)));
        for bad in ["24:00", "12:60", "3", "ab:cd"] {
            assert_eq!(parse_time(bad), None, "{bad}");
        }
    }

    #[test]
    #[should_panic(expected = "Invalid interval \"5 minutes\"")]
    fn a_bad_interval_stops_the_app() {
        Schedule::default().every("5 minutes", "x", noop);
    }

    #[test]
    fn what_is_due() {
        let mut schedule = Schedule::default();
        schedule.every("5m", "often", noop).daily("03:00", "nightly", noop);
        let mut state = State::new(&schedule.tasks);
        let start = std::time::Instant::now();
        let at = |h, m| {
            chrono::NaiveDate::from_ymd_opt(2026, 12, 3)
                .unwrap()
                .and_hms_opt(h, m, 0)
                .unwrap()
        };
        // First check: the interval task runs, the daily one waits for 03:00.
        assert_eq!(state.due(&schedule.tasks, start, at(2, 59)), vec![0]);
        assert_eq!(
            state.due(&schedule.tasks, start + Duration::from_secs(30), at(3, 0)),
            vec![1]
        );
        // Still 03:00 on the next check: not twice in a day.
        assert!(
            state
                .due(&schedule.tasks, start + Duration::from_secs(60), at(3, 0))
                .is_empty()
        );
        assert_eq!(
            state.due(&schedule.tasks, start + Duration::from_secs(300), at(3, 5)),
            vec![0]
        );
        let tomorrow = at(3, 0) + chrono::Duration::days(1);
        assert_eq!(
            state.due(&schedule.tasks, start + Duration::from_secs(400), tomorrow),
            vec![1]
        );
        assert_eq!(schedule.describe(), ["often (every 5m)", "nightly (daily 03:00)"]);
    }
}
