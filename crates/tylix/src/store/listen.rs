//! Delivering the database store's messages. On PostgreSQL the process is
//! told about new ones (`LISTEN`/`NOTIFY`, on the same channel as the Node
//! and Go servers): `publish` sends the message's id with its row, and one
//! connection of its own listens. On other databases, or while notifications
//! don't arrive, the table is polled.

use std::collections::{HashSet, VecDeque};
use std::sync::Weak;
use std::time::Duration;

use serde_json::Value;
use tokio::sync::mpsc;
use tokio::time::{MissedTickBehavior, interval, sleep, timeout};
use tylix_db::{Db, DbError, Row, as_i64};

use super::Hub;

pub(crate) const NOTIFY_CHANNEL: &str = "tylix_events";
const HELLO: &str = "hello:";
const HELLO_TIMEOUT: Duration = Duration::from_secs(3);
const RETRY: [u32; 5] = [1, 2, 5, 10, 30];
const ROWS: usize = 500;

/// How often the table is read. Tests change it.
#[derive(Debug, Clone)]
pub(crate) struct Polling {
    pub(crate) every: Duration,
    /// While notifications arrive: for messages of a server that sends none
    /// (an older version, during a deploy).
    pub(crate) backup: Duration,
    pub(crate) retry_unit: Duration,
}

impl Default for Polling {
    fn default() -> Self {
        Self {
            every: Duration::from_millis(250),
            backup: Duration::from_secs(5),
            retry_unit: Duration::from_secs(1),
        }
    }
}

enum Wake {
    Message(i64),
    /// Notifications started or stopped arriving.
    Arriving(bool),
}

/// Reads the messages table from the last message on.
pub(crate) struct Reader {
    db: Db,
    hub: Weak<Hub>,
    newer: String,
    one: String,
    last: i64,
    /// The ids of the newest messages delivered, and those announced below
    /// `last`: two messages can commit in the other order than their ids.
    delivered: HashSet<i64>,
    order: VecDeque<i64>,
    late: VecDeque<i64>,
}

impl Reader {
    pub(crate) fn new(db: Db, hub: Weak<Hub>, table: &str, last: i64) -> Self {
        let columns = format!(
            "SELECT {i}, {c}, {m} FROM {t} WHERE {i}",
            i = db.quote("id"),
            c = db.quote("channel"),
            m = db.quote("message"),
            t = db.quote(table)
        );
        Self {
            newer: format!("{columns} > ? ORDER BY {} LIMIT {ROWS}", db.quote("id")),
            one: format!("{columns} = ?"),
            db,
            hub,
            last,
            delivered: HashSet::new(),
            order: VecDeque::new(),
            late: VecDeque::new(),
        }
    }

    /// Until the store is dropped.
    pub(crate) async fn run(mut self, polling: Polling) {
        let ticks = |every| {
            let mut tick = interval(every);
            tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
            tick
        };
        let mut tick = ticks(polling.every);
        let (sender, mut wakes) = mpsc::unbounded_channel();
        if self.db.can_listen() {
            tokio::spawn(listen(self.db.clone(), sender.clone(), polling.retry_unit));
        }
        loop {
            let mut wake = tokio::select! {
                _ = tick.tick() => None,
                // Never closed: `sender` is kept here.
                wake = wakes.recv() => wake,
            };
            // One read for everything announced so far.
            while let Some(one) = wake {
                match one {
                    Wake::Arriving(arriving) => {
                        tick = ticks(if arriving { polling.backup } else { polling.every });
                    }
                    Wake::Message(id) if id <= self.last && !self.delivered.contains(&id) => self.late.push_back(id),
                    Wake::Message(_) => {}
                }
                wake = wakes.try_recv().ok();
            }
            if self.hub.strong_count() == 0 {
                return;
            }
            // The database briefly unavailable: try again next tick.
            let _ = self.read().await;
        }
    }

    async fn read(&mut self) -> Result<(), DbError> {
        loop {
            let rows = self.db.all(&self.newer, &[Value::from(self.last)]).await?;
            for row in &rows {
                self.last = self.last.max(self.deliver(row));
            }
            if rows.len() < ROWS {
                break;
            }
        }
        while let Some(id) = self.late.front() {
            let row = self.db.get(&self.one, &[Value::from(*id)]).await?;
            self.late.pop_front();
            if let Some(row) = row {
                self.deliver(&row);
            }
        }
        Ok(())
    }

    fn deliver(&mut self, row: &Row) -> i64 {
        let id = row.get("id").and_then(as_i64).unwrap_or(0);
        if !self.delivered.insert(id) {
            return id;
        }
        self.order.push_back(id);
        if self.order.len() > 2 * ROWS
            && let Some(oldest) = self.order.pop_front()
        {
            self.delivered.remove(&oldest);
        }
        let text = |name: &str| row.get(name).and_then(Value::as_str);
        if let Some(channel) = text("channel")
            && let Some(hub) = self.hub.upgrade()
            && hub.has(channel)
            && let Some(message) = text("message").and_then(|m| serde_json::from_str::<Value>(m).ok())
        {
            hub.deliver(channel, &message);
        }
        id
    }
}

/// Tells the reader about new messages, until it is gone. Notifications count
/// as arriving only once one sent through the app's normal connections came
/// back: behind a connection pooler in transaction mode (PgBouncer) `LISTEN`
/// succeeds but nothing ever arrives, and the reader then keeps polling.
async fn listen(db: Db, wakes: mpsc::UnboundedSender<Wake>, retry_unit: Duration) {
    let mut failures = 0;
    while !wakes.is_closed() {
        if let Ok(mut listener) = db.listen(NOTIFY_CHANNEL).await {
            let hello = format!("{HELLO}{}", uuid::Uuid::new_v4());
            let sent = db
                .get(
                    "SELECT CAST(pg_notify(?, ?) AS TEXT) AS sent",
                    &[Value::from(NOTIFY_CHANNEL), Value::from(hello.clone())],
                )
                .await;
            let heard = async {
                while let Some(payload) = listener.next().await {
                    if payload == hello {
                        return true;
                    }
                    announce(&wakes, &payload);
                }
                false
            };
            match (sent, timeout(HELLO_TIMEOUT, heard).await) {
                (Ok(_), Ok(true)) => {
                    failures = 0;
                    let _ = wakes.send(Wake::Arriving(true));
                    loop {
                        let payload = tokio::select! {
                            payload = listener.next() => payload,
                            () = wakes.closed() => return,
                        };
                        let Some(payload) = payload else { break };
                        announce(&wakes, &payload);
                    }
                    let _ = wakes.send(Wake::Arriving(false));
                }
                // A pooler that drops notifications will go on doing so.
                (Ok(_), Err(_)) => return,
                _ => {}
            }
        }
        sleep(retry_unit * RETRY[failures.min(RETRY.len() - 1)]).await;
        failures += 1;
    }
}

fn announce(wakes: &mpsc::UnboundedSender<Wake>, payload: &str) {
    if let Ok(id) = payload.parse() {
        let _ = wakes.send(Wake::Message(id));
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::super::database::DatabaseStore;
    use super::*;

    const LISTENERS: &str = "FROM pg_stat_activity WHERE query LIKE 'LISTEN%' AND datname = current_database()";

    async fn listening(db: &Db, want: i64) {
        for _ in 0..300 {
            let row = db.get(&format!("SELECT COUNT(*) AS n {LISTENERS}"), &[]).await.unwrap();
            if row.and_then(|r| r.get("n").and_then(as_i64)) == Some(want) {
                sleep(Duration::from_millis(100)).await;
                return;
            }
            sleep(Duration::from_millis(10)).await;
        }
        panic!("never {want} listening");
    }

    /// `TYLIX_TEST_POSTGRES`: polling is far too slow here for messages to
    /// arrive by it.
    #[tokio::test]
    async fn postgres_notifies() {
        let Ok(url) = std::env::var("TYLIX_TEST_POSTGRES") else {
            return;
        };
        let slow = Polling {
            every: Duration::from_secs(60),
            backup: Duration::from_secs(60),
            retry_unit: Duration::from_millis(50),
        };
        let one = Db::from_url(&url).unwrap();
        let publisher = DatabaseStore::new(one.clone());
        let subscriber = DatabaseStore::new(Db::from_url(&url).unwrap()).with_polling(slow);
        let mut sub = subscriber.subscribe("rust:chat").await.unwrap();
        let mut next = async || timeout(Duration::from_secs(2), sub.recv()).await.expect("no message");
        listening(&one, 1).await;
        for n in 0..200 {
            publisher.publish("rust:chat", &json!(n)).await.unwrap();
        }
        for n in 0..200 {
            assert_eq!(next().await, Some(json!(n)));
        }
        // The connection is lost: what was sent meanwhile arrives.
        one.get(
            &format!("SELECT COUNT(pg_terminate_backend(pid)) AS n {LISTENERS}"),
            &[],
        )
        .await
        .unwrap();
        publisher.publish("rust:chat", &json!("meanwhile")).await.unwrap();
        assert_eq!(next().await, Some(json!("meanwhile")));
        listening(&one, 1).await;
        publisher.publish("rust:chat", &json!("after")).await.unwrap();
        assert_eq!(next().await, Some(json!("after")));
    }

    /// A message committed after one with a higher id is read when it is
    /// announced.
    #[tokio::test]
    async fn late_messages_are_read_once() {
        let db = Db::from_url("sqlite::memory:").unwrap();
        db.run("CREATE TABLE ev (id INTEGER, channel TEXT, message TEXT)", &[])
            .await
            .unwrap();
        db.run("INSERT INTO ev VALUES (5, 'c', '5'), (6, 'c', '6')", &[])
            .await
            .unwrap();
        let hub = std::sync::Arc::new(Hub::default());
        let mut sub = hub.add("c");
        let mut reader = Reader::new(db.clone(), std::sync::Arc::downgrade(&hub), "ev", 4);
        reader.read().await.unwrap();
        db.run("INSERT INTO ev VALUES (3, 'c', '3')", &[]).await.unwrap();
        reader.late.extend([3, 5]);
        reader.read().await.unwrap();
        drop(reader);
        drop(hub);
        let mut got = Vec::new();
        while let Ok(Some(message)) = timeout(Duration::from_millis(50), sub.recv()).await {
            got.push(message);
        }
        assert_eq!(got, [json!(5), json!(6), json!(3)]);
    }
}
