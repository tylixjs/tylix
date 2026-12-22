//! D1 and D2 for Rust (docs/roadmap/BACKENDS.md §3): the builders write
//! the D0 vectors' descriptions (contract/documents/vectors.json), and
//! documents rendered through the Node worker are the bytes Node renders
//! in-process.

// 3.14159 is a vector's value; descriptions compare as text, for key order.
#![allow(clippy::approx_constant, clippy::cmp_owned)]

use std::path::{Path, PathBuf};
use std::time::Duration;

use chrono::{TimeZone, Utc};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tylix::documents::*;
use tylix::items;

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn vectors() -> Value {
    let text = std::fs::read_to_string(root().join("contract/documents/vectors.json"))
        .expect("contract/documents/vectors.json");
    serde_json::from_str(&text).unwrap()
}

fn vector_date() -> chrono::DateTime<Utc> {
    Utc.with_ymd_and_hms(2026, 1, 2, 3, 4, 5).unwrap()
}

fn order_rows() -> Value {
    json!([
        { "name": "Design", "qty": 2, "price": 1250, "due": "2026-02-01", "paid": true },
        { "name": "Hosting (12 months)", "qty": 1, "price": 240.5, "due": "2026-03-15", "paid": false },
        { "name": "Support – “priority”", "qty": 10, "price": 0.99, "due": "2026-04-30", "paid": false },
    ])
}

const PIXEL2: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==";
const PIXEL1: &str = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const LOGO: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60" viewBox="0 0 120 60"><rect x="2" y="2" width="116" height="56" rx="8" fill="#0034ca"/><circle cx="30" cy="30" r="14" fill="#ffffff"/><path d="M60 15 L100 30 L60 45 Z" fill="#ffc46b" stroke="#17151c" stroke-width="2"/></svg>"##;

fn fixed(p: Pdf, id: &str) -> Pdf {
    p.id(id).created_at(vector_date())
}

fn built_pdf(id: &str) -> Option<Pdf> {
    let pdf = || Pdf::new().compress(false);
    let lorem = "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(12);
    Some(fixed(
        match id {
            "pdf.minimal" => pdf().add("Hello"),
            "pdf.text" => pdf()
                .title("Text")
                .h1("Heading one")
                .add(h2("Heading two").set("outline", false))
                .text(items!["Plain, ", span("bold").bold(), ", ", span("italic").italic(), " and ", span("a link").link("https://tylix.dev"), "."])
                .add(text("Right aligned, grey").align("right").color("#666666"))
                .text("Ünïcödé in a standard font: café, naïve, €")
                .add(hr())
                .add(text(lorem).align("justify")),
            "pdf.invoice" => pdf()
                .title("Invoice #1042")
                .author("Acme")
                .page_numbers()
                .currency("EUR")
                .add(columns(items![
                    stack(items![h1("Invoice #1042"), "Acme Ltd", "1 Main Street"]),
                    qr("https://acme.dev/pay/1042", 72.0).align("right"),
                ]))
                .table(
                    table(&order_rows())
                        .col("Item", "name")
                        .add(column("Qty", "qty").format(Format::Integer).align("right"))
                        .add(column("Price", "price").format(Format::Currency).align("right"))
                        .col_fmt("Due", "due", Format::Date)
                        .zebra(),
                )
                .add(barcode("TYLIX-1042", "code128").set("height", 40)),
            "pdf.lists" => pdf().extend(items![
                ul(items!["One", "Two", ul(items!["Two A", "Two B"]).set("type", "dash"), "Three"]),
                ol(items!["First", "Second", "Third"]).set("type", "upper-roman").set("start", 4),
                ul(items!["Done", "Also done"]).set("type", "check"),
            ]),
            "pdf.pages" => pdf()
                .size("A5")
                .landscape()
                .header(text("Report").align("right").size(8))
                .page_numbers_format("{page} / {pages}", "right")
                .watermark("DRAFT")
                .extend(items![
                    toc(),
                    h1("Chapter one"),
                    text("Text on page two. ".repeat(40)),
                    page_break(),
                    h1("Chapter two"),
                    h2("Section"),
                    text("More text. ".repeat(200)),
                ]),
            "pdf.graphics" => pdf().extend(items![
                svg(LOGO),
                image(PIXEL2).set("fit", json!([40, 40])),
                image(PIXEL1).set("fit", json!([20, 20])).align("center"),
                boxed(items!["Boxed text"]).background("#f3f2f6").padding(8).border(1).border_color("#dedbe6"),
                barcode("4006381333931", "ean13"),
            ]),
            "pdf.html" => pdf().add(html(r#"<h2>From HTML</h2><p>A <b>bold</b> word, an <i>italic</i> one and a <a href="https://tylix.dev">link</a>.</p><ul><li>one</li><li>two</li></ul><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>"#)),
            _ => return None,
        },
        id,
    ))
}

fn built_workbook(id: &str) -> Option<Workbook> {
    let book = || Workbook::new().compress(false).dates(vector_date(), vector_date());
    Some(match id {
        "xlsx.minimal" => book().sheet(sheet("Sheet1").rows(&json!([["a", 1], ["b", 2]]))),
        "xlsx.orders" => book()
            .title("Orders")
            .creator("Acme")
            .currency("EUR")
            .sheet(
                sheet("Orders")
                    .add(column("Item", "name").width(28))
                    .add(column("Qty", "qty").format(Format::Integer).total("sum"))
                    .add(column("Price", "price").format(Format::Currency).total("sum"))
                    .add(column("Due", "due").format(Format::Date))
                    .add(column("Paid", "paid"))
                    .rows(&order_rows())
                    .table("Orders", "TableStyleMedium2")
                    .tab_color("#0034ca"),
            )
            .sheet(
                sheet("Notes")
                    .rows(&json!([["Exported for the contract"], ["Second line"]]))
                    .merge("A1:C1")
                    .set("gridLines", false)
                    .set(
                        "print",
                        json!({ "orientation": "landscape", "paper": "A4", "fitToWidth": true }),
                    ),
            )
            .name("Prices", "Orders!$C$2:$C$4"),
        "xlsx.styles" => book().sheet(
            sheet("Styled")
                .header_style(json!({ "fill": "#17151c", "color": "#ffffff", "bold": true }))
                .add(column("Percent", "p").format("percent1"))
                .add(
                    column("Decimal", "d")
                        .format(Format::Decimal)
                        .cell_style(json!({ "italic": true })),
                )
                .add(column("When", "w").format(Format::DateTime))
                .rows(&json!([
                    { "p": 0.125, "d": 3.14159, "w": "2026-05-06T07:08:09Z" },
                    { "p": 1, "d": -2, "w": "2026-12-31" },
                ]))
                .freeze("B2")
                .auto_filter()
                .set("zoom", 120),
        ),
        "xlsx.protected" => book().sheet(
            sheet("Prices")
                .add(column("Item", "name"))
                .add(column("Price", "price").set("locked", false))
                .rows(&json!([{ "name": "Oak table", "price": 1200 }]))
                .comment("A1", "Set by the warehouse")
                .comment("B2", "Yours to change")
                .protect("", &["sort", "formatCells"]),
        ),
        _ => return None,
    })
}

#[test]
fn builders_write_the_vectors() {
    let v = vectors();
    let mut failures = Vec::new();
    for vector in v["pdf"].as_array().unwrap() {
        let id = vector["id"].as_str().unwrap();
        match built_pdf(id) {
            Some(doc) if doc.description().to_string() == vector["doc"].to_string() => {}
            Some(doc) => failures.push(format!("{id}:\n got {}\nwant {}", doc.description(), vector["doc"])),
            None => failures.push(format!("no builder test for {id}")),
        }
    }
    for vector in v["xlsx"].as_array().unwrap() {
        let id = vector["id"].as_str().unwrap();
        match built_workbook(id) {
            Some(doc) if doc.description().to_string() == vector["doc"].to_string() => {}
            Some(doc) => failures.push(format!("{id}:\n got {}\nwant {}", doc.description(), vector["doc"])),
            None => failures.push(format!("no builder test for {id}")),
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

// The worker in this checkout (packages/cli/renderer), TZ=UTC as the
// vectors are made; None without Node.
fn renderer(workers: usize, timeout: Duration) -> Option<Renderer> {
    if std::process::Command::new("node").arg("--version").output().is_err() {
        eprintln!("node is not installed: skipped");
        return None;
    }
    Some(Renderer::new(Options {
        worker: Some(root().join("packages/cli/renderer/worker.mjs")),
        workers,
        timeout,
        env: vec![("TZ".into(), "UTC".into())],
        ..Default::default()
    }))
}

fn sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

// D1's proof: documents rendered through the worker are the bytes Node
// renders in-process, several at once, from the builders.
#[tokio::test(flavor = "multi_thread")]
async fn vectors_through_the_worker() {
    let Some(r) = renderer(3, Duration::from_secs(60)) else {
        return;
    };
    let v = vectors();
    let mut tasks = Vec::new();
    for _round in 0..2 {
        for kind in ["pdf", "xlsx"] {
            for vector in v[kind].as_array().unwrap().clone() {
                let r = r.clone();
                tasks.push(tokio::spawn(async move {
                    let id = vector["id"].as_str().unwrap().to_string();
                    let out = if kind == "pdf" {
                        r.render(&built_pdf(&id).unwrap()).await
                    } else {
                        r.render(&built_workbook(&id).unwrap()).await
                    }
                    .unwrap_or_else(|e| panic!("{id}: {e}"));
                    assert_eq!(
                        (out.len() as u64, sha256(&out)),
                        (
                            vector["size"].as_u64().unwrap(),
                            vector["sha256"].as_str().unwrap().to_string()
                        ),
                        "{id}"
                    );
                }));
            }
        }
    }
    for task in tasks {
        task.await.unwrap();
    }
    r.close();
}

#[tokio::test(flavor = "multi_thread")]
async fn read_and_errors() {
    let Some(r) = renderer(1, Duration::from_secs(60)) else {
        return;
    };
    let book = r
        .render(&Workbook::new().sheet(sheet("People").rows(&json!([["Ada", 36], ["Grace", 45.5]]))))
        .await
        .unwrap();
    let sheets = r.read_xlsx(&book, None).await.unwrap();
    assert_eq!(
        serde_json::to_string(&sheets).unwrap(),
        r#"[{"name":"People","rows":[["Ada",36],["Grace",45.5]]}]"#
    );
    assert_eq!(
        r.read_xlsx(&book, Some("Nope")).await.unwrap_err(),
        DocumentError::Render(r#"No sheet "Nope" in this workbook (People)."#.into())
    );
    match r.render(&Pdf::new().add(image("logo.png"))).await {
        Err(DocumentError::Render(m)) if m.contains("pass bytes") => {}
        other => panic!("a file path: {other:?}"),
    }
    let bad = hex::decode("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63f8cfc0f01f0005000201ffb6a3b10000000049454e44ae426082").unwrap();
    match r.render(&Pdf::new().add(image(&data_url("bad.png", &bad)))).await {
        Err(DocumentError::Render(m)) if m.contains("damaged") => {}
        other => panic!("a damaged image: {other:?}"),
    }
    let out = r.render(&Pdf::new().add(image(PIXEL1))).await.unwrap();
    assert!(out.starts_with(b"%PDF-"));
    // A raw description works too.
    assert!(r.pdf(&json!({ "content": "raw" })).await.unwrap().starts_with(b"%PDF-"));
    r.close();
}

#[tokio::test(flavor = "multi_thread")]
async fn timeouts_and_close() {
    let Some(r) = renderer(1, Duration::from_millis(1)) else {
        return;
    };
    // Too short to even start Node.
    assert_eq!(
        r.render(&Pdf::new().add("one")).await.unwrap_err(),
        DocumentError::Timeout
    );
    let Some(r) = renderer(1, Duration::from_secs(30)) else {
        return;
    };
    r.render(&Pdf::new().add("two")).await.unwrap();
    r.render(&Pdf::new().add("three")).await.unwrap();
    r.close();
    assert_eq!(
        r.render(&Pdf::new().add("four")).await.unwrap_err(),
        DocumentError::Closed
    );
}

#[tokio::test]
async fn setup_errors() {
    let r = Renderer::new(Options {
        node: Some("no-such-node-binary".into()),
        ..Default::default()
    });
    match r.render(&Pdf::new().add("x")).await {
        Err(DocumentError::Setup(m)) if m.contains("needs Node") => {}
        other => panic!("no node: {other:?}"),
    }
    let dir = std::env::temp_dir().join(format!("tylix-docs-{}", std::process::id()));
    let nested = dir.join("node_modules/@tylix/cli/renderer");
    std::fs::create_dir_all(&nested).unwrap();
    std::fs::create_dir_all(dir.join("server")).unwrap();
    std::fs::write(nested.join("worker.mjs"), "").unwrap();
    assert_eq!(find_worker(&dir.join("server")).unwrap(), nested.join("worker.mjs"));
    std::fs::remove_dir_all(&dir).unwrap();
    match find_worker(&std::env::temp_dir().join("tylix-nowhere-xyz")) {
        Err(DocumentError::Setup(m)) if m.contains("npm install") => {}
        other => panic!("no worker: {other:?}"),
    }
    assert_eq!(data_url("a.PNG", &[1, 2]), "data:image/png;base64,AQI=");
}
