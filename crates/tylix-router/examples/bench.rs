//! Matcher benchmarks (docs/roadmap/ROUTER.md, section 10), standard
//! library only: this Router against the in-order scan Rust pages used
//! before RT3. Tables and cases are the ones in bench/router/run.mjs.
//!
//!     cargo run --release -p tylix-router --example bench [runs]
//!
//! Median of `runs` (default 7), each timing enough lookups to take
//! ~200 ms. Prints nanoseconds per lookup (lower is better).

use std::hint::black_box;
use std::time::Instant;
use tylix_router::Router;

fn table(n: usize) -> Vec<String> {
    let mut routes = Vec::with_capacity(n + 3);
    let mut i = 0;
    while routes.len() < n {
        routes.push(format!("/r{i}/about"));
        routes.push(format!("/r{i}/posts/:id"));
        routes.push(format!("/api/v1/r{i}/:team/members/:id"));
        routes.push(format!("/r{i}/posts/:id/edit"));
        i += 1;
    }
    routes.truncate(n);
    routes
}

fn cases(n: usize) -> [(&'static str, String); 4] {
    let mid = n / 8;
    [
        ("static", format!("/r{mid}/about")),
        ("param", format!("/r{mid}/posts/42")),
        ("deep", format!("/api/v1/r{mid}/core/members/7")),
        ("miss", format!("/r{mid}/nothing/here")),
    ]
}

/// The page matcher before RT3: every pattern in order.
fn scan<'a>(routes: &'a [Vec<&'a str>], path: &str) -> Option<usize> {
    let parts: Vec<&str> = path.split('/').collect();
    'next: for (i, segs) in routes.iter().enumerate() {
        if segs.len() != parts.len() {
            continue;
        }
        for (s, p) in segs.iter().zip(&parts) {
            if s.starts_with(':') {
                if p.is_empty() {
                    continue 'next;
                }
            } else if s != p {
                continue 'next;
            }
        }
        return Some(i);
    }
    None
}

fn ns_per_op(mut f: impl FnMut()) -> f64 {
    for _ in 0..2000 {
        f();
    }
    let mut n: u64 = 1000;
    loop {
        let start = Instant::now();
        for _ in 0..n {
            f();
        }
        let elapsed = start.elapsed();
        if elapsed.as_millis() > 200 {
            return elapsed.as_nanos() as f64 / n as f64;
        }
        n *= 2;
    }
}

fn median(mut xs: Vec<f64>) -> f64 {
    xs.sort_by(|a, b| a.partial_cmp(b).unwrap());
    xs[xs.len() / 2]
}

fn main() {
    let runs: usize = std::env::args().nth(1).and_then(|s| s.parse().ok()).unwrap_or(7);
    println!("median of {runs} runs, ns per lookup\n");
    println!("routes\timplementation\tstatic\tparam\tdeep\tmiss\tbuild ms");
    for n in [100usize, 1000, 10000] {
        let routes = table(n);
        let start = Instant::now();
        let router = Router::new(routes.iter().cloned()).expect("valid table");
        let build = start.elapsed().as_secs_f64() * 1000.0;
        let split: Vec<Vec<&str>> = routes.iter().map(|r| r.split('/').collect()).collect();
        let cs = cases(n);
        let tylix: Vec<f64> = cs
            .iter()
            .map(|(_, p)| {
                median(
                    (0..runs)
                        .map(|_| {
                            ns_per_op(|| {
                                black_box(router.find(black_box(p)));
                            })
                        })
                        .collect(),
                )
            })
            .collect();
        let naive: Vec<f64> = cs
            .iter()
            .map(|(_, p)| {
                median(
                    (0..runs)
                        .map(|_| {
                            ns_per_op(|| {
                                black_box(scan(&split, black_box(p)));
                            })
                        })
                        .collect(),
                )
            })
            .collect();
        println!(
            "{n}\ttylix\t{:.0}\t{:.0}\t{:.0}\t{:.0}\t{build:.2}",
            tylix[0], tylix[1], tylix[2], tylix[3]
        );
        println!(
            "{n}\tscan\t{:.0}\t{:.0}\t{:.0}\t{:.0}\t-",
            naive[0], naive[1], naive[2], naive[3]
        );
    }
}
