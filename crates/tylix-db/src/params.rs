//! What the Node adapters do to statements and values on the way in.

use chrono::{DateTime, FixedOffset, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Utc};

/// `?` placeholders as PostgreSQL's `$1, $2, ...` (`toPositionalPlaceholders`
/// in the ORM), leaving `?` inside quoted text and identifiers alone.
pub(crate) fn positional(sql: &str) -> String {
    let mut out = String::with_capacity(sql.len() + 8);
    let mut n = 0;
    let mut quote: Option<char> = None;
    for c in sql.chars() {
        match quote {
            Some(q) => {
                if c == q {
                    quote = None;
                }
                out.push(c);
            }
            None => match c {
                '\'' | '"' => {
                    quote = Some(c);
                    out.push(c);
                }
                '?' => {
                    n += 1;
                    out.push('$');
                    out.push_str(&n.to_string());
                }
                _ => out.push(c),
            },
        }
    }
    out
}

/// `ensureReturningId`: an `INSERT` without `RETURNING` returns its `id`.
pub(crate) fn returning_id(sql: &str) -> String {
    let trimmed = sql.trim_start();
    let is_insert = trimmed.len() >= 11 && trimmed[..11].eq_ignore_ascii_case("insert into");
    if is_insert && !sql.to_ascii_uppercase().contains("RETURNING") {
        format!("{} RETURNING id", sql.trim().trim_end_matches(';'))
    } else {
        sql.to_string()
    }
}

fn is_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

// /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/
fn is_iso_utc(value: &str) -> bool {
    let b = value.as_bytes();
    if b.len() < 20 || !value.ends_with('Z') {
        return false;
    }
    let shape = is_digits(&value[0..4])
        && b[4] == b'-'
        && is_digits(&value[5..7])
        && b[7] == b'-'
        && is_digits(&value[8..10])
        && b[10] == b'T'
        && is_digits(&value[11..13])
        && b[13] == b':'
        && is_digits(&value[14..16])
        && b[16] == b':'
        && is_digits(&value[17..19]);
    let rest = &value[19..value.len() - 1];
    shape && (rest.is_empty() || (rest.starts_with('.') && is_digits(&rest[1..])))
}

/// `toMysqlDateTime`: an ISO UTC time (`2026-12-02T09:30:00.123Z`) becomes
/// `2026-12-02 09:30:00`, which a `DATETIME` column accepts in strict
/// mode. Anything else is left alone.
pub(crate) fn mysql_datetime(value: &str) -> Option<String> {
    is_iso_utc(value).then(|| value[..19].replacen('T', " ", 1))
}

/// A time as PostgreSQL's input functions read text: a date, then an
/// optional time (`T` or a space), fraction and zone. Returns the wall time
/// as written and the zone, when one was given.
pub(crate) fn parse_time(value: &str) -> Option<(NaiveDateTime, Option<FixedOffset>)> {
    let value = value.trim();
    let date = NaiveDate::parse_from_str(value.get(..10)?, "%Y-%m-%d").ok()?;
    let rest = &value[10..];
    if rest.is_empty() {
        return Some((date.and_time(NaiveTime::MIN), None));
    }
    let rest = rest.strip_prefix(['T', 't', ' '])?;
    // Split off the zone: Z, +hh, +hh:mm, +hhmm.
    let (clock, zone) = match rest.find(['Z', 'z', '+', '-']) {
        Some(i) => (&rest[..i], Some(&rest[i..])),
        None => (rest, None),
    };
    let time = NaiveTime::parse_from_str(clock.trim(), "%H:%M:%S%.f")
        .or_else(|_| NaiveTime::parse_from_str(clock.trim(), "%H:%M"))
        .ok()?;
    let offset = match zone {
        None => None,
        Some(z) if z.eq_ignore_ascii_case("z") => Some(FixedOffset::east_opt(0)?),
        Some(z) => {
            let sign = if z.starts_with('-') { -1 } else { 1 };
            let digits: String = z[1..].chars().filter(char::is_ascii_digit).collect();
            let (h, m) = match digits.len() {
                2 => (digits.parse::<i32>().ok()?, 0),
                4 => (digits[..2].parse::<i32>().ok()?, digits[2..].parse::<i32>().ok()?),
                _ => return None,
            };
            Some(FixedOffset::east_opt(sign * (h * 3600 + m * 60))?)
        }
    };
    Some((date.and_time(time), offset))
}

/// The instant a time names (UTC when it names no zone).
pub(crate) fn parse_instant(value: &str) -> Option<DateTime<Utc>> {
    let (naive, offset) = parse_time(value)?;
    Some(match offset {
        Some(offset) => offset.from_local_datetime(&naive).single()?.with_timezone(&Utc),
        None => Utc.from_utc_datetime(&naive),
    })
}

/// `Date.prototype.toISOString()` of a UTC wall time (milliseconds kept,
/// the rest dropped, as a JavaScript `Date` holds).
pub(crate) fn iso(naive: NaiveDateTime) -> String {
    naive.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn placeholders_skip_quoted_text() {
        assert_eq!(
            positional("SELECT * FROM \"a?\" WHERE x = ? AND y = '?' AND z = ?"),
            "SELECT * FROM \"a?\" WHERE x = $1 AND y = '?' AND z = $2"
        );
        assert_eq!(
            returning_id("insert into t (a) values (?);"),
            "insert into t (a) values (?) RETURNING id"
        );
        assert_eq!(
            returning_id("INSERT INTO t (a) VALUES (?) RETURNING a"),
            "INSERT INTO t (a) VALUES (?) RETURNING a"
        );
        assert_eq!(returning_id("UPDATE t SET a = 1"), "UPDATE t SET a = 1");
    }

    #[test]
    fn mysql_times_like_the_orm() {
        assert_eq!(
            mysql_datetime("2026-12-02T09:30:00.123Z").as_deref(),
            Some("2026-12-02 09:30:00")
        );
        assert_eq!(
            mysql_datetime("2026-12-02T09:30:00Z").as_deref(),
            Some("2026-12-02 09:30:00")
        );
        assert_eq!(mysql_datetime("2026-12-02"), None);
        assert_eq!(mysql_datetime("2026-12-02T09:30:00+01:00"), None);
        assert_eq!(mysql_datetime("hello"), None);
    }

    #[test]
    fn times_parse_like_postgres() {
        let (t, z) = parse_time("2026-12-02T09:30:00.123Z").unwrap();
        assert_eq!(iso(t), "2026-12-02T09:30:00.123Z");
        assert_eq!(z.unwrap().local_minus_utc(), 0);
        let (t, z) = parse_time("2026-12-02 09:30").unwrap();
        assert_eq!(iso(t), "2026-12-02T09:30:00.000Z");
        assert!(z.is_none());
        assert_eq!(
            parse_instant("2026-12-02T12:30:00+03:00").unwrap().to_rfc3339(),
            "2026-12-02T09:30:00+00:00"
        );
        assert!(parse_time("02/12/2026").is_none());
    }
}
