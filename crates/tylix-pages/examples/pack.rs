//! Packs an app's page bundle and public/ files into one file.
//!
//!   cargo run --release -p tylix-pages --example pack -- <app dir> <out file> [level]
//!
//! Then reads every page back and reports sizes and read times.

use std::path::PathBuf;
use std::time::Instant;

use tylix_pages::pack::{PackOptions, write_pack};
use tylix_pages::{Bundle, Pack, Props};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let (Some(app), Some(out)) = (args.next(), args.next()) else {
        eprintln!("usage: pack <app dir> <out file> [level]");
        std::process::exit(2);
    };
    let mut options = PackOptions::default();
    if let Some(level) = args.next() {
        options.level = level.parse()?;
    }
    let started = Instant::now();
    let summary = write_pack(&PathBuf::from(&app), &PathBuf::from(&out), &options)?;
    println!(
        "packed {} pages + {} files: {} KB -> {} KB in {:.1}s (level {})",
        summary.pages,
        summary.files - summary.pages,
        summary.raw_bytes / 1024,
        summary.packed_bytes / 1024,
        started.elapsed().as_secs_f64(),
        options.level
    );

    let started = Instant::now();
    let pack = Pack::from_vec(std::fs::read(&out)?)?;
    let bundle = Bundle::from_pack(pack)?.ok_or("no pages in the pack")?;
    println!("opened in {:.1} ms", started.elapsed().as_secs_f64() * 1000.0);
    let started = Instant::now();
    let files: Vec<String> = bundle.manifest().files.keys().cloned().collect();
    let mut bytes = 0;
    for file in &files {
        bytes += bundle.render(file, &Props::new())?.len();
    }
    let elapsed = started.elapsed().as_secs_f64() * 1000.0;
    println!(
        "read {} pages ({} KB) in {:.0} ms, {:.2} ms a page",
        files.len(),
        bytes / 1024,
        elapsed,
        elapsed / files.len() as f64
    );
    Ok(())
}
