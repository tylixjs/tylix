//! A small bundle written by hand, read from disk and from a pack.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::json;
use tylix_pages::pack::{PackOptions, pack_app};
use tylix_pages::{Assets, Bundle, BundleError, PROPS_SLOT, Pack, Props};

struct App(PathBuf);

impl Drop for App {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn page(title: &str, extra: &str) -> (String, usize) {
    // Every page carries the same big "runtime", as real ones do.
    let runtime = "function runtime(){/* shared */}\n".repeat(2000);
    let before = format!("<!DOCTYPE html><title>{title}</title><p>{extra}</p><script>{runtime}const props = ");
    (format!("{before}{PROPS_SLOT};mount(props)</script>"), before.len())
}

fn write_app(name: &str) -> App {
    let dir = std::env::temp_dir().join(format!("tylix-pages-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    let pages = dir.join(".tylix/pages");
    let mut files = serde_json::Map::new();
    for (file, title, extra) in [
        ("Home.html", "Home", ""),
        ("posts/[id].html", "Post", ""),
        // A page that prints the marker itself, before its real slot.
        ("Marker.html", "Marker", PROPS_SLOT),
        ("docs/_not-found.html", "No doc", ""),
        ("errors/404.html", "404", ""),
        ("errors/5xx.html", "5xx", ""),
    ] {
        let (html, slot) = page(title, extra);
        let path = pages.join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, html).unwrap();
        files.insert(
            file.into(),
            json!({ "slot": slot, "source": format!("app/pages/{file}") }),
        );
    }
    fs::create_dir_all(pages.join("_pwa")).unwrap();
    fs::write(pages.join("_pwa/sw.js"), "self.addEventListener('fetch', () => {})").unwrap();
    fs::create_dir_all(pages.join("_assets")).unwrap();
    fs::write(pages.join("_assets/runtime.abc.js"), "function runtime(){}").unwrap();
    fs::write(pages.join("_assets/runtime.abc.js.br"), "BR").unwrap();
    fs::write(pages.join("_assets/runtime.abc.js.gz"), "GZ").unwrap();
    let manifest = json!({
        "version": 2,
        "slot": PROPS_SLOT,
        "stylesheets": ["/tailwind.css?v=1"],
        "pages": [
            { "route": "/home", "file": "Home.html", "params": [] },
            { "route": "/marker", "file": "Marker.html", "params": [] },
            { "route": "/posts/:id", "file": "posts/[id].html", "params": ["id"] },
            { "route": "/", "file": "Home.html", "params": [] }
        ],
        "notFound": [{ "prefix": "/docs", "file": "docs/_not-found.html" }],
        "errors": { "404": "errors/404.html", "5xx": "errors/5xx.html" },
        "files": files,
        "assets": { "/_tylix/assets/runtime.abc.js": {
            "file": "_assets/runtime.abc.js",
            "br": "_assets/runtime.abc.js.br",
            "gzip": "_assets/runtime.abc.js.gz"
        } },
    });
    fs::write(
        pages.join("manifest.json"),
        serde_json::to_vec_pretty(&manifest).unwrap(),
    )
    .unwrap();
    fs::create_dir_all(dir.join("public/nested")).unwrap();
    fs::create_dir_all(dir.join("public/uploads")).unwrap();
    fs::write(dir.join("public/tailwind.css"), "body{margin:0}").unwrap();
    fs::write(dir.join("public/nested/data.json"), "{\"a\":1}").unwrap();
    fs::write(dir.join("public/logo.png"), [0x89, b'P', b'N', b'G']).unwrap();
    fs::write(dir.join("public/uploads/user.png"), [1, 2, 3]).unwrap();
    App(dir)
}

fn props(pairs: &[(&str, &str)]) -> Props {
    pairs.iter().map(|(k, v)| (k.to_string(), json!(v))).collect()
}

fn check_bundle(bundle: &Bundle, dir: &Path) {
    let m = bundle.match_page("/posts/a%20b").unwrap().unwrap();
    assert_eq!(m.file, "posts/[id].html");
    let html = bundle.render(&m.file, &m.props).unwrap();
    let text = String::from_utf8(html).unwrap();
    assert!(text.contains(r#"const props = {"id":"a b"};mount(props)"#));
    assert!(!text.contains(PROPS_SLOT));

    // The marker the page prints is left alone; only the slot is filled.
    let marker = String::from_utf8(bundle.render("Marker.html", &props(&[("x", "</script>")])).unwrap()).unwrap();
    assert!(marker.contains(&format!("<p>{PROPS_SLOT}</p>")));
    assert!(marker.contains(r#"const props = {"x":"\u003c/script>"};"#));

    // Unfilled, a page is the file as built.
    let raw = fs::read(dir.join(".tylix/pages/Home.html")).unwrap();
    let filled = bundle.render("Home.html", &Props::new()).unwrap();
    assert_eq!(filled.len(), raw.len() - PROPS_SLOT.len() + 2);

    assert_eq!(bundle.match_page("/").unwrap().unwrap().file, "Home.html");
    assert!(bundle.match_page("/posts/%E0%A4%A").is_err());
    assert_eq!(bundle.not_found_for("/docs/missing"), Some("docs/_not-found.html"));
    assert_eq!(bundle.not_found_for("/other"), None);
    assert_eq!(bundle.error_page_for(404), Some("errors/404.html"));
    assert_eq!(bundle.error_page_for(503), Some("errors/5xx.html"));
    assert_eq!(bundle.error_page_for(403), None);
    assert!(bundle.read_file("_pwa/sw.js").unwrap().is_some());
    let asset = |accept: &str| bundle.asset("/_tylix/assets/runtime.abc.js", accept).unwrap().unwrap();
    assert_eq!(asset(""), (b"function runtime(){}".to_vec(), None));
    assert_eq!(asset("gzip, deflate, br"), (b"BR".to_vec(), Some("br")));
    assert_eq!(asset("gzip"), (b"GZ".to_vec(), Some("gzip")));
    assert_eq!(asset("brotli"), (b"function runtime(){}".to_vec(), None));
    assert!(bundle.asset("/_tylix/assets/app.abc.js", "").unwrap().is_none());
    // Only through the manifest, never by file name.
    assert!(bundle.asset("_assets/runtime.abc.js", "").unwrap().is_none());
}

#[test]
fn from_dir() {
    let app = write_app("dir");
    let bundle = Bundle::from_dir(app.0.join(".tylix/pages")).unwrap();
    check_bundle(&bundle, &app.0);
    let assets = Assets::from_app_dir(&app.0);
    assert_eq!(assets.get("/tailwind.css").unwrap().content_type, "text/css");
    assert_eq!(assets.get("/nested/data.json").unwrap().bytes, b"{\"a\":1}");
    assert!(assets.get("/nested").is_none());
    assert!(assets.get("/../Cargo.toml").is_none());
    assert!(assets.get("/uploads/user.png").is_some());
}

#[test]
fn from_pack_is_the_same() {
    let app = write_app("pack");
    let (bytes, summary) = pack_app(
        &app.0,
        &PackOptions {
            level: 3,
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(summary.pages, 6);
    assert!(summary.packed_bytes < summary.raw_bytes / 10, "{summary:?}");
    let pack = Pack::from_vec(bytes).unwrap();
    assert!(!pack.contains("public/uploads/user.png"), "uploads are never packed");
    let bundle = Bundle::from_pack(pack.clone()).unwrap().unwrap();
    check_bundle(&bundle, &app.0);
    let from_dir = Bundle::from_dir(app.0.join(".tylix/pages")).unwrap();
    for file in bundle.manifest().files.keys() {
        let p = props(&[("id", "7")]);
        assert_eq!(
            bundle.render(file, &p).unwrap(),
            from_dir.render(file, &p).unwrap(),
            "{file}"
        );
    }

    // Embedded files first, then public/ on disk.
    let assets = Assets::from_pack(pack.clone(), Some(app.0.join("public")));
    assert_eq!(assets.get("/logo.png").unwrap().bytes, [0x89, b'P', b'N', b'G']);
    assert!(assets.get("/uploads/user.png").is_some());
    assert!(Assets::from_pack(pack, None).get("/uploads/user.png").is_none());
}

#[test]
fn broken_bundles_fail_at_startup() {
    let app = write_app("broken");
    let pages = app.0.join(".tylix/pages");
    fs::write(pages.join("errors/404.html"), "no slot here").unwrap();
    assert!(matches!(Bundle::from_dir(&pages), Err(BundleError::Slot { .. })));
    assert!(pack_app(&app.0, &PackOptions::default()).is_err());
    fs::remove_file(pages.join("errors/404.html")).unwrap();
    assert!(matches!(Bundle::from_dir(&pages), Err(BundleError::Missing(_))));

    let manifest = fs::read_to_string(pages.join("manifest.json")).unwrap();
    fs::write(
        pages.join("manifest.json"),
        manifest.replace("\"version\": 2", "\"version\": 3"),
    )
    .unwrap();
    assert!(matches!(Bundle::from_dir(&pages), Err(BundleError::Version(3))));
}

#[test]
fn a_missing_asset_fails_at_startup() {
    let app = write_app("noasset");
    let pages = app.0.join(".tylix/pages");
    fs::remove_file(pages.join("_assets/runtime.abc.js.br")).unwrap();
    assert!(matches!(Bundle::from_dir(&pages), Err(BundleError::Missing(_))));
}

#[test]
fn format_1_bundles_still_read() {
    let app = write_app("v1");
    let pages = app.0.join(".tylix/pages");
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(pages.join("manifest.json")).unwrap()).unwrap();
    manifest["version"] = json!(1);
    manifest.as_object_mut().unwrap().remove("assets");
    fs::write(pages.join("manifest.json"), serde_json::to_vec(&manifest).unwrap()).unwrap();
    let bundle = Bundle::from_dir(&pages).unwrap();
    assert!(bundle.manifest().assets.is_empty());
    assert!(bundle.render("Home.html", &Props::new()).is_ok());
    assert!(pack_app(&app.0, &PackOptions::default()).is_ok());
}

#[test]
fn a_pack_without_pages_has_no_bundle() {
    let app = write_app("nopages");
    let (bytes, _) = pack_app(
        &app.0,
        &PackOptions {
            include_pages: false,
            ..Default::default()
        },
    )
    .unwrap();
    let pack: Arc<Pack> = Pack::from_vec(bytes).unwrap();
    assert!(Bundle::from_pack(pack).unwrap().is_none());
}
