//! Backup files: `backlog_YYYY-MM-DD_HH-MM-SS-mmm.md`, in UTC.
//!
//! The browser version separates date and time with `-`, and older versions have no
//! milliseconds. All of these are accepted. Files with other names are never touched.

use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::{Error, Result};

const HOUR: u64 = 3600;
const DAY: u64 = 24 * HOUR;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Backup {
    pub name: String,
    pub size: u64,
    /// ISO 8601, UTC.
    pub timestamp: String,
    /// Whether the integrity marker at the end of the file is there.
    pub valid: bool,
}

/// Milliseconds since 1970 from a backup file name, or None if it is not one.
pub(crate) fn timestamp(name: &str) -> Option<u64> {
    let stem = name.strip_prefix("backlog_")?.strip_suffix(".md")?;
    let b = stem.as_bytes();
    let shape = |c: u8| if c.is_ascii_digit() { b'0' } else { c };
    let pattern: Vec<u8> = b.iter().map(|c| shape(*c)).collect();
    let date_time = pattern.get(..19)?;
    if date_time != b"0000-00-00_00-00-00" && date_time != b"0000-00-00-00-00-00" {
        return None;
    }
    let ms = match &pattern[19..] {
        b"" => 0,
        b"-000" => stem[20..].parse().ok()?,
        _ => return None,
    };
    let n = |from: usize, to: usize| stem[from..to].parse::<u64>().ok();
    let (y, m, d) = (n(0, 4)?, n(5, 7)?, n(8, 10)?);
    let (h, min, s) = (n(11, 13)?, n(14, 16)?, n(17, 19)?);
    if y < 1970 || !(1..=12).contains(&m) || !(1..=31).contains(&d) || h > 23 || min > 59 || s > 60 {
        return None;
    }
    Some((days_from_date(y, m, d) * DAY + h * HOUR + min * 60 + s) * 1000 + ms)
}

// Date conversions for years from 1970 on, counting from March so that the leap day is
// last (Howard Hinnant's "chrono-compatible" algorithms).
fn days_from_date(y: u64, m: u64, d: u64) -> u64 {
    let y = if m <= 2 { y - 1 } else { y };
    let year_of_era = y % 400;
    let day_of_year = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    (y / 400) * 146_097 + year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year - 719_468
}

fn date_from_days(days: u64) -> (u64, u64, u64) {
    let z = days + 719_468;
    let day_of_era = z % 146_097;
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let mp = (5 * day_of_year + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = z / 146_097 * 400 + year_of_era + u64::from(m <= 2);
    (y, m, day_of_year - (153 * mp + 2) / 5 + 1)
}

fn format(ms: u64, separators: [&str; 4]) -> String {
    let (y, m, d) = date_from_days(ms / 1000 / DAY);
    let s = ms / 1000 % DAY;
    let [between, colon, dot, end] = separators;
    format!(
        "{y:04}-{m:02}-{d:02}{between}{:02}{colon}{:02}{colon}{:02}{dot}{:03}{end}",
        s / HOUR, s / 60 % 60, s % 60, ms % 1000
    )
}

fn file_name(ms: u64) -> String {
    format!("backlog_{}", format(ms, ["_", "-", "-", ".md"]))
}

fn millis(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH).unwrap_or(Duration::ZERO).as_millis() as u64
}

/// Write a new backup. Never replaces an existing one.
pub(crate) fn write(dir: &Path, content: &[u8]) -> Result<()> {
    fs::create_dir_all(dir).map_err(|e| Error::io(dir, e))?;
    let mut ms = millis(SystemTime::now());
    loop {
        let path = dir.join(file_name(ms));
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                return file.write_all(content).and_then(|()| file.sync_all()).map_err(|e| {
                    drop(file);
                    let _ = fs::remove_file(&path);
                    Error::io(&path, e)
                });
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => ms += 1,
            Err(e) => return Err(Error::io(&path, e)),
        }
    }
}

/// All backups with their times, newest first.
fn scan(dir: &Path) -> Result<Vec<(u64, String)>> {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(Error::io(dir, e)),
    };
    let mut found: Vec<_> = entries
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter_map(|name| Some((timestamp(&name)?, name)))
        .collect();
    found.sort_unstable_by(|a, b| b.cmp(a));
    Ok(found)
}

pub(crate) fn list(dir: &Path) -> Result<Vec<Backup>> {
    Ok(scan(dir)?
        .into_iter()
        .filter_map(|(ms, name)| {
            // A file that disappears meanwhile is simply not listed.
            let (size, valid) = inspect(&dir.join(&name)).ok()?;
            Some(Backup { name, size, timestamp: format(ms, ["T", ":", ".", "Z"]), valid })
        })
        .collect())
}

/// Size, and whether the marker is present. Reads only the end of the file.
fn inspect(path: &Path) -> io::Result<(u64, bool)> {
    let mut file = fs::File::open(path)?;
    let size = file.metadata()?.len();
    file.seek(SeekFrom::Start(size.saturating_sub(512)))?;
    let mut tail = Vec::with_capacity(512);
    file.take(512).read_to_end(&mut tail)?;
    Ok((size, tail.windows(11).any(|w| w == b"<!-- saved:")))
}

/// Keep everything from the last hour, then the newest per hour for 7 days, then the
/// newest per day until day 30. The newest backup always stays.
pub(crate) fn rotate(dir: &Path, now: SystemTime) -> Result<()> {
    let now = millis(now) / 1000;
    let mut hours = HashSet::new();
    let mut days = HashSet::new();
    for (i, (ms, name)) in scan(dir)?.into_iter().enumerate() {
        let time = ms / 1000;
        let age = now.saturating_sub(time);
        let first_of_hour = hours.insert(time / HOUR);
        let first_of_day = days.insert(time / DAY);
        let keep = i == 0
            || age <= HOUR
            || (age <= 7 * DAY && first_of_hour)
            || (age <= 30 * DAY && first_of_day);
        if !keep {
            let path = dir.join(name);
            fs::remove_file(&path).map_err(|e| Error::io(&path, e))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn s4_names_and_dates() {
        assert_eq!(file_name(0), "backlog_1970-01-01_00-00-00-000.md");
        // Known value: 2024-02-29T12:34:56Z.
        assert_eq!(timestamp("backlog_2024-02-29_12-34-56.md"), Some(1_709_210_096_000));
        assert_eq!(timestamp("backlog_2024-02-29-12-34-56-007.md"), Some(1_709_210_096_007));
        for day in 0..80_000 {
            let ms = day * DAY * 1000 + 45_296_789;
            assert_eq!(timestamp(&file_name(ms)), Some(ms));
        }
        for bad in [
            "backlog.md", "backlog_.md", "backlog_2024-02-29.md", "backlog_2024-13-01_00-00-00.md",
            "backlog_2024-02-29_12-34-56.md.bak", "backlog_../../../etc/passwd.md",
            "backlog_2024-02-29_12-34-56-7.md", "backlog_ééééééééééééé.md", "x_2024-02-29_12-34-56.md",
        ] {
            assert_eq!(timestamp(bad), None, "{bad}");
        }
    }

    #[test]
    fn s4_rotation() {
        let dir = tempfile::tempdir().unwrap();
        let now = 20_000 * DAY + 12 * HOUR;
        let touch = |age: u64| fs::write(dir.path().join(file_name((now - age) * 1000)), "x").unwrap();
        // One backup every 10 minutes for 40 days.
        (0..40 * 24 * 6).for_each(|i| touch(i * 600));
        fs::write(dir.path().join("backlog_mine.md"), "x").unwrap();
        fs::write(dir.path().join("notes.txt"), "x").unwrap();
        let rotate_now = || rotate(dir.path(), UNIX_EPOCH + Duration::from_secs(now)).unwrap();
        rotate_now();

        let ages: Vec<u64> = scan(dir.path()).unwrap().iter().map(|(ms, _)| now - ms / 1000).collect();
        assert_eq!(ages.iter().filter(|a| **a <= HOUR).count(), 7, "all from the last hour");
        let hourly = ages.iter().filter(|a| **a > HOUR && **a <= 7 * DAY).count();
        assert!((166..=168).contains(&hourly), "one per hour: {hourly}");
        let daily = ages.iter().filter(|a| **a > 7 * DAY).count();
        assert!((22..=24).contains(&daily), "one per day: {daily}");
        assert!(ages.iter().all(|a| *a <= 30 * DAY));
        assert!(dir.path().join("backlog_mine.md").exists() && dir.path().join("notes.txt").exists());

        let before = scan(dir.path()).unwrap();
        rotate_now();
        assert_eq!(scan(dir.path()).unwrap(), before, "a second run changes nothing");
    }

    #[test]
    fn s4_the_newest_backup_always_stays() {
        let dir = tempfile::tempdir().unwrap();
        for ms in [1000, 2000] {
            fs::write(dir.path().join(file_name(ms)), "x").unwrap();
        }
        rotate(dir.path(), SystemTime::now()).unwrap();
        assert_eq!(scan(dir.path()).unwrap(), vec![(2000, file_name(2000))]);
    }
}
