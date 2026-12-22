//! Builders for the descriptions `renderPdf` and `renderXlsx` take (step
//! D2 of `docs/roadmap/BACKENDS.md` §3). Each writes the same JSON a Node
//! app writes by hand, keys in the same order, so a description built here
//! renders to the same bytes:
//!
//! ```ignore
//! let pdf = Pdf::new().title("Invoice #1042").page_numbers()
//!     .h1("Invoice #1042")
//!     .add(table(&items)
//!         .col("Item", "name")
//!         .add(column("Price", "price").format(Format::Currency).align("right"))
//!         .zebra())
//!     .add(qr("https://acme.dev/pay/1042", 72.0));
//! ctx.download(&pdf, "invoice.pdf").await
//! ```
//!
//! Anything without a method of its own goes through `set`, on the
//! document and on every node, with the key and value of the description.
//! Mixed content (text and nodes) goes in [`items!`](crate::items):
//! `stack(items!["Acme Ltd", h2("Invoice")])`.

use serde::Serialize;
use serde_json::{Map, Value};

/// Mixed content as a list: `items!["text", h1("Title"), table(&rows)]`.
#[macro_export]
macro_rules! items {
    ($($item:expr),* $(,)?) => {
        ::std::vec![$(::serde_json::Value::from($item)),*]
    };
}

/// What a document is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Pdf,
    Xlsx,
}

impl Kind {
    /// `"pdf"` or `"xlsx"`.
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Pdf => "pdf",
            Kind::Xlsx => "xlsx",
        }
    }
}

/// A PDF or a workbook to render: [`Pdf`] and [`Workbook`].
pub trait Document {
    fn kind(&self) -> Kind;
    /// The JSON `renderPdf` / `renderXlsx` takes.
    fn description(&self) -> Value;
}

/// Table and column formats (`TableColumn.format`). Any other workbook
/// format (`"percent1"`, ...) is a plain string: `.format("percent1")`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Number,
    Integer,
    Decimal,
    Currency,
    Percent,
    Date,
    DateTime,
    Time,
}

impl Format {
    pub fn as_str(self) -> &'static str {
        match self {
            Format::Number => "number",
            Format::Integer => "integer",
            Format::Decimal => "decimal",
            Format::Currency => "currency",
            Format::Percent => "percent",
            Format::Date => "date",
            Format::DateTime => "datetime",
            Format::Time => "time",
        }
    }
}

impl From<Format> for Value {
    fn from(f: Format) -> Self {
        Value::from(f.as_str())
    }
}

// Rows and other data as JSON, keys in field order.
//
// Panics when `value` has no JSON form (a map whose keys aren't strings
// or numbers): rows are data the app built, so that is a bug in it.
fn json_of(value: &(impl Serialize + ?Sized)) -> Value {
    serde_json::to_value(value).unwrap_or_else(|e| panic!("documents: the rows are not JSON: {e}"))
}

// A number as JS writes it: 72, not 72.0.
fn js_number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9_007_199_254_740_992.0 {
        Value::from(n as i64)
    } else {
        Value::from(n)
    }
}

fn one_or_many(names: &[&str]) -> Value {
    if names.len() == 1 {
        Value::from(names[0])
    } else {
        Value::from(names.to_vec())
    }
}

// ---- nodes ------------------------------------------------------------------

/// One piece of PDF content (a block, a span, a list, ...): an object
/// whose first key says what it is.
#[derive(Debug, Clone, PartialEq)]
pub struct Node(Map<String, Value>);

impl From<Node> for Value {
    fn from(n: Node) -> Self {
        Value::Object(n.0)
    }
}

impl Serialize for Node {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        self.0.serialize(s)
    }
}

fn node(key: &str, value: impl Into<Value>) -> Node {
    let mut map = Map::new();
    map.insert(key.into(), value.into());
    Node(map)
}

impl Node {
    /// Sets any property of the node.
    pub fn set(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.0.insert(key.into(), value.into());
        self
    }
    pub fn align(self, a: &str) -> Self {
        self.set("align", a)
    }
    pub fn color(self, c: impl Into<Value>) -> Self {
        self.set("color", c)
    }
    pub fn size(self, s: impl Into<Value>) -> Self {
        self.set("size", s)
    }
    pub fn font(self, f: &str) -> Self {
        self.set("font", f)
    }
    pub fn bold(self) -> Self {
        self.set("bold", true)
    }
    pub fn italic(self) -> Self {
        self.set("italics", true)
    }
    pub fn underline(self) -> Self {
        self.set("underline", true)
    }
    pub fn link(self, url: &str) -> Self {
        self.set("link", url)
    }
    pub fn style(self, names: &[&str]) -> Self {
        self.set("style", one_or_many(names))
    }
    pub fn margin(self, m: impl Into<Value>) -> Self {
        self.set("margin", m)
    }
    pub fn padding(self, p: impl Into<Value>) -> Self {
        self.set("padding", p)
    }
    pub fn background(self, c: impl Into<Value>) -> Self {
        self.set("background", c)
    }
    pub fn border(self, b: impl Into<Value>) -> Self {
        self.set("border", b)
    }
    pub fn border_color(self, c: impl Into<Value>) -> Self {
        self.set("borderColor", c)
    }
    pub fn width(self, w: impl Into<Value>) -> Self {
        self.set("width", w)
    }
    pub fn id(self, id: &str) -> Self {
        self.set("id", id)
    }
    pub fn page_break_before(self) -> Self {
        self.set("pageBreak", "before")
    }
    pub fn page_break_after(self) -> Self {
        self.set("pageBreak", "after")
    }
    pub fn unbreakable(self) -> Self {
        self.set("unbreakable", true)
    }
}

/// A paragraph: a string, a [`span`], or `items![...]` of both.
pub fn text(inline: impl Into<Value>) -> Node {
    node("text", inline)
}

/// Styled text inside a paragraph: `text(items!["a ", span("b").bold()])`.
pub fn span(text: impl Into<Value>) -> Node {
    node("text", text)
}

/// Headings (bookmarked, and listed by a [`toc`]).
pub fn h1(text: impl Into<Value>) -> Node {
    node("h1", text)
}
pub fn h2(text: impl Into<Value>) -> Node {
    node("h2", text)
}
pub fn h3(text: impl Into<Value>) -> Node {
    node("h3", text)
}
pub fn h4(text: impl Into<Value>) -> Node {
    node("h4", text)
}
pub fn h5(text: impl Into<Value>) -> Node {
    node("h5", text)
}
pub fn h6(text: impl Into<Value>) -> Node {
    node("h6", text)
}

/// Content one below the other.
pub fn stack(items: Vec<Value>) -> Node {
    node("stack", items)
}

/// Content with a background, border or padding.
pub fn boxed(items: Vec<Value>) -> Node {
    node("box", items)
}

/// Side-by-side content.
pub fn columns(items: Vec<Value>) -> Node {
    node("columns", items)
}

/// A bulleted list (`.set("type", "dash" | "check" | ...)`).
pub fn ul(items: Vec<Value>) -> Node {
    node("ul", items)
}

/// A numbered list (`.set("type", "upper-roman").set("start", 4)`).
pub fn ol(items: Vec<Value>) -> Node {
    node("ol", items)
}

/// An image from a [`data_url`](super::data_url) (or a name from
/// [`Pdf::named_image`]).
pub fn image(source: &str) -> Node {
    node("image", source)
}

/// An SVG drawing.
pub fn svg(svg: &str) -> Node {
    node("svg", svg)
}

/// A QR code of `data`, `size` points wide (0: the default).
pub fn qr(data: &str, size: f64) -> Node {
    let n = node("qr", data);
    if size > 0.0 { n.set("size", js_number(size)) } else { n }
}

/// A barcode (`"code128"`, `"ean13"`, `"upca"`, `"ean8"`, `"code39"`; `""`
/// for the default).
pub fn barcode(data: &str, kind: &str) -> Node {
    let n = node("barcode", data);
    if kind.is_empty() { n } else { n.set("type", kind) }
}

/// A horizontal line.
pub fn hr() -> Node {
    node("hr", true)
}

/// Blank space (points, or `"1cm"`, ...).
pub fn spacer(length: impl Into<Value>) -> Node {
    node("spacer", length)
}

/// Starts a new page.
pub fn page_break() -> Node {
    node("pageBreak", true)
}

/// A table of contents of the headings.
pub fn toc() -> Node {
    node("toc", true)
}

/// Content from simple HTML.
pub fn html(html: &str) -> Node {
    node("html", html)
}

/// A `@tylix/charts` chart (type `"bar"`, `"line"`, ...).
pub fn chart(kind: &str, data: impl Into<Value>) -> Node {
    node("chart", kind).set("data", data)
}

// ---- tables and columns -----------------------------------------------------

/// One column of a PDF table or a workbook sheet.
#[derive(Debug, Clone, PartialEq)]
pub struct Column(Map<String, Value>);

impl From<Column> for Value {
    fn from(c: Column) -> Self {
        Value::Object(c.0)
    }
}

/// A column showing each row's `key` under `header`.
pub fn column(header: &str, key: &str) -> Column {
    let mut map = Map::new();
    map.insert("header".into(), header.into());
    map.insert("key".into(), key.into());
    Column(map)
}

impl Column {
    /// Sets any property of the column.
    pub fn set(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.0.insert(key.into(), value.into());
        self
    }
    /// How values show: [`Format::Currency`], `"percent1"`, ...
    pub fn format(self, f: impl Into<Value>) -> Self {
        self.set("format", f)
    }
    pub fn align(self, a: &str) -> Self {
        self.set("align", a)
    }
    pub fn width(self, w: impl Into<Value>) -> Self {
        self.set("width", w)
    }
    /// A totals row entry in a workbook (`"sum"`, `"average"`, ...).
    pub fn total(self, f: &str) -> Self {
        self.set("total", f)
    }
    /// Styles the column's cells.
    pub fn cell_style(self, style: impl Into<Value>) -> Self {
        self.set("style", style)
    }
}

/// A PDF table.
#[derive(Debug, Clone, PartialEq)]
pub struct Table {
    // The block around the table ({ "table": ..., margin, ... }).
    block: Map<String, Value>,
    table: Map<String, Value>,
    columns: Vec<Value>,
}

/// A table of `rows`: structs or maps (by key), or arrays.
///
/// # Panics
///
/// When the rows have no JSON form (a map whose keys aren't strings).
pub fn table(rows: &(impl Serialize + ?Sized)) -> Table {
    let mut t = Map::new();
    t.insert("rows".into(), json_of(rows));
    Table::with(t)
}

impl Table {
    fn with(table: Map<String, Value>) -> Self {
        let mut block = Map::new();
        block.insert("table".into(), Value::Null);
        Self {
            block,
            table,
            columns: Vec::new(),
        }
    }

    /// A table without rows yet ([`Table::rows`]).
    pub fn empty() -> Self {
        Self::with(Map::new())
    }

    /// Replaces the rows.
    pub fn rows(self, rows: &(impl Serialize + ?Sized)) -> Self {
        let rows = json_of(rows);
        self.set("rows", rows)
    }

    /// A column showing `key` under `header`.
    pub fn col(self, header: &str, key: &str) -> Self {
        self.add(column(header, key))
    }

    /// A formatted column.
    pub fn col_fmt(self, header: &str, key: &str, format: impl Into<Value>) -> Self {
        self.add(column(header, key).format(format))
    }

    /// Adds a column.
    #[allow(clippy::should_implement_trait)] // as the Go and JS builders name it
    pub fn add(mut self, column: Column) -> Self {
        self.columns.push(column.into());
        self
    }

    /// Shades every other row.
    pub fn zebra(self) -> Self {
        self.set("zebra", true)
    }

    /// `"horizontal"`, `"grid"`, `"all"`, `"outer"` or `"none"`.
    pub fn borders(self, b: &str) -> Self {
        self.set("borders", b)
    }

    /// The footer row(s).
    pub fn footer(self, cells: impl Into<Value>) -> Self {
        self.set("footer", cells)
    }

    /// Sets any property of the table (`Table` in index.d.ts).
    pub fn set(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.table.insert(key.into(), value.into());
        self
    }

    /// Sets a property of the block around the table (margin, ...).
    pub fn block(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.block.insert(key.into(), value.into());
        self
    }
}

impl From<Table> for Value {
    fn from(t: Table) -> Self {
        // columns first, as a table reads in JS.
        let mut table = Map::new();
        if !t.columns.is_empty() {
            table.insert("columns".into(), Value::Array(t.columns));
        }
        table.extend(t.table);
        let mut block = t.block;
        block.insert("table".into(), Value::Object(table));
        Value::Object(block)
    }
}

// ---- the PDF ----------------------------------------------------------------

/// A PDF description.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Pdf {
    settings: Map<String, Value>,
    content: Vec<Value>,
    info: Option<Map<String, Value>>,
}

impl Pdf {
    /// An empty PDF.
    pub fn new() -> Self {
        Self::default()
    }

    /// Sets any setting (`PdfDefinition` in index.d.ts).
    pub fn set(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.settings.insert(key.into(), value.into());
        self
    }

    pub fn title(self, s: &str) -> Self {
        self.set("title", s)
    }
    pub fn author(self, s: &str) -> Self {
        self.set("author", s)
    }
    pub fn subject(self, s: &str) -> Self {
        self.set("subject", s)
    }
    pub fn keywords(self, s: &[&str]) -> Self {
        self.set("keywords", one_or_many(s))
    }
    pub fn lang(self, s: &str) -> Self {
        self.set("lang", s)
    }
    /// The page size: `"A4"`, `"LETTER"`, ... or `[width, height]`.
    pub fn size(self, s: impl Into<Value>) -> Self {
        self.set("size", s)
    }
    pub fn landscape(self) -> Self {
        self.set("orientation", "landscape")
    }
    pub fn margins(self, m: impl Into<Value>) -> Self {
        self.set("margins", m)
    }
    /// "Page {page} of {pages}" in the footer.
    pub fn page_numbers(self) -> Self {
        self.set("pageNumbers", true)
    }
    /// Page numbers with this text (`"{page} / {pages}"`) and alignment
    /// (`""` for the default).
    pub fn page_numbers_format(self, format: &str, align: &str) -> Self {
        let mut o = Map::new();
        o.insert("format".into(), format.into());
        if !align.is_empty() {
            o.insert("align".into(), align.into());
        }
        self.set("pageNumbers", o)
    }
    /// On every page; strings may use `{page}`, `{pages}`.
    pub fn header(self, content: impl Into<Value>) -> Self {
        self.set("header", content)
    }
    pub fn footer(self, content: impl Into<Value>) -> Self {
        self.set("footer", content)
    }
    /// Text across every page.
    pub fn watermark(self, text: &str) -> Self {
        self.set("watermark", text)
    }
    /// For table formats.
    pub fn currency(self, c: &str) -> Self {
        self.set("currency", c)
    }
    pub fn locale(self, l: &str) -> Self {
        self.set("locale", l)
    }
    pub fn time_zone(self, z: &str) -> Self {
        self.set("timeZone", z)
    }
    /// Stream compression off or on (default on).
    pub fn compress(self, on: bool) -> Self {
        self.set("compress", on)
    }

    fn entry(mut self, key: &str, name: &str, source: &str) -> Self {
        let slot = self
            .settings
            .entry(key.to_string())
            .or_insert_with(|| Value::Object(Map::new()));
        if !slot.is_object() {
            *slot = Value::Object(Map::new());
        }
        if let Value::Object(map) = slot {
            map.insert(name.into(), source.into());
        }
        self
    }

    /// A TrueType font by family name (a [`data_url`](super::data_url)).
    pub fn font_file(self, family: &str, source: &str) -> Self {
        self.entry("fonts", family, source)
    }

    /// An image usable as `image(name)`.
    pub fn named_image(self, name: &str, source: &str) -> Self {
        self.entry("images", name, source)
    }

    /// Fixes the document id, so one description always gives the same
    /// bytes (with [`Pdf::created_at`]).
    pub fn id(mut self, id: &str) -> Self {
        self.info.get_or_insert_with(Map::new).insert("id".into(), id.into());
        self
    }

    /// The creation date (default: now).
    pub fn created_at(mut self, at: chrono::DateTime<chrono::Utc>) -> Self {
        self.info.get_or_insert_with(Map::new).insert(
            "creationDate".into(),
            at.format("%Y-%m-%dT%H:%M:%SZ").to_string().into(),
        );
        self
    }

    /// Adds content: a string, a node, a table.
    #[allow(clippy::should_implement_trait)] // as the Go and JS builders name it
    pub fn add(mut self, content: impl Into<Value>) -> Self {
        // content goes where Node writes it: after the settings made
        // before the first content.
        if self.content.is_empty() && !self.settings.contains_key("content") {
            self.settings.insert("content".into(), Value::Null);
        }
        self.content.push(content.into());
        self
    }

    /// Adds several pieces of content (`items![...]`).
    pub fn extend(mut self, content: Vec<Value>) -> Self {
        for item in content {
            self = self.add(item);
        }
        self
    }

    pub fn h1(self, text: impl Into<Value>) -> Self {
        self.add(h1(text))
    }
    pub fn h2(self, text: impl Into<Value>) -> Self {
        self.add(h2(text))
    }
    pub fn h3(self, text: impl Into<Value>) -> Self {
        self.add(h3(text))
    }
    pub fn text(self, inline: impl Into<Value>) -> Self {
        self.add(text(inline))
    }
    pub fn table(self, t: Table) -> Self {
        self.add(t)
    }
    pub fn qr(self, data: &str, size: f64) -> Self {
        self.add(qr(data, size))
    }
}

impl Document for Pdf {
    fn kind(&self) -> Kind {
        Kind::Pdf
    }

    fn description(&self) -> Value {
        let content = match self.content.as_slice() {
            [Value::String(s)] => Value::from(s.as_str()),
            items => Value::Array(items.to_vec()),
        };
        let mut out = self.settings.clone();
        match out.get_mut("content") {
            // Content set with set("content", ...) and nothing added.
            Some(slot) if self.content.is_empty() && !slot.is_null() => {}
            Some(slot) => *slot = content,
            None => {
                out.insert("content".into(), content);
            }
        }
        if let Some(info) = &self.info {
            out.insert("info".into(), Value::Object(info.clone()));
        }
        Value::Object(out)
    }
}

impl Serialize for Pdf {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        self.description().serialize(s)
    }
}

// ---- workbooks --------------------------------------------------------------

/// One sheet of a workbook.
#[derive(Debug, Clone, PartialEq)]
pub struct SheetSpec {
    options: Map<String, Value>,
    columns: Vec<Value>,
}

/// A sheet named `name`.
pub fn sheet(name: &str) -> SheetSpec {
    let mut options = Map::new();
    options.insert("name".into(), name.into());
    SheetSpec {
        options,
        columns: Vec::new(),
    }
}

impl SheetSpec {
    /// Sets any option (`SheetOptions` in index.d.ts).
    pub fn set(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.options.insert(key.into(), value.into());
        self
    }
    /// A column showing each row's `key` under `header`.
    pub fn col(self, header: &str, key: &str) -> Self {
        self.add(column(header, key))
    }
    /// Adds a column.
    #[allow(clippy::should_implement_trait)] // as the Go and JS builders name it
    pub fn add(mut self, column: Column) -> Self {
        if self.columns.is_empty() && !self.options.contains_key("columns") {
            self.options.insert("columns".into(), Value::Null);
        }
        self.columns.push(column.into());
        self
    }
    /// The rows: structs or maps (by key), or arrays.
    ///
    /// # Panics
    ///
    /// When the rows have no JSON form (a map whose keys aren't strings).
    pub fn rows(self, rows: &(impl Serialize + ?Sized)) -> Self {
        let rows = json_of(rows);
        self.set("rows", rows)
    }
    /// Makes the rows an Excel table.
    pub fn table(self, name: &str, style: &str) -> Self {
        self.set("table", serde_json::json!({ "name": name, "style": style }))
    }
    pub fn header_style(self, style: impl Into<Value>) -> Self {
        self.set("headerStyle", style)
    }
    pub fn freeze(self, cell: &str) -> Self {
        self.set("freeze", cell)
    }
    pub fn auto_filter(self) -> Self {
        self.set("autoFilter", true)
    }
    pub fn tab_color(self, c: &str) -> Self {
        self.set("tabColor", c)
    }
    pub fn merge(self, range: &str) -> Self {
        self.set("merge", range)
    }
    /// A note on a cell (`"B2"`).
    pub fn comment(mut self, cell: &str, text: &str) -> Self {
        let notes = self
            .options
            .entry("comments")
            .or_insert_with(|| Value::Object(Map::new()));
        if let Value::Object(notes) = notes {
            notes.insert(cell.into(), text.into());
        }
        self
    }
    /// Locks the sheet against edits, except in columns with
    /// `.set("locked", false)`; `password` may be `""`. `allow` names what
    /// people may still do (`"sort"`, `"autoFilter"`, `"formatCells"`...).
    /// It prevents mistakes: the file isn't encrypted.
    pub fn protect(self, password: &str, allow: &[&str]) -> Self {
        let mut options = Map::new();
        if !password.is_empty() {
            options.insert("password".into(), password.into());
        }
        if !allow.is_empty() {
            options.insert("allow".into(), allow.to_vec().into());
        }
        self.set("protect", options)
    }
}

impl From<SheetSpec> for Value {
    fn from(s: SheetSpec) -> Self {
        let mut out = s.options;
        match out.get_mut("columns") {
            Some(slot) if slot.is_null() => {
                if s.columns.is_empty() {
                    out.shift_remove("columns");
                } else {
                    *slot = Value::Array(s.columns);
                }
            }
            Some(_) => {}
            None if !s.columns.is_empty() => {
                out.insert("columns".into(), Value::Array(s.columns));
            }
            None => {}
        }
        Value::Object(out)
    }
}

/// An Excel workbook description.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Workbook {
    options: Map<String, Value>,
    sheets: Vec<Value>,
    names: Vec<Value>,
}

impl Workbook {
    /// An empty workbook.
    pub fn new() -> Self {
        Self::default()
    }
    /// Sets any option (`WorkbookOptions` in index.d.ts).
    pub fn set(mut self, key: &str, value: impl Into<Value>) -> Self {
        self.options.insert(key.into(), value.into());
        self
    }
    pub fn title(self, s: &str) -> Self {
        self.set("title", s)
    }
    pub fn creator(self, s: &str) -> Self {
        self.set("creator", s)
    }
    pub fn currency(self, s: &str) -> Self {
        self.set("currency", s)
    }
    pub fn compress(self, on: bool) -> Self {
        self.set("compress", on)
    }
    /// Fixes the created and modified dates, so one description always
    /// gives the same bytes.
    pub fn dates(self, created: chrono::DateTime<chrono::Utc>, modified: chrono::DateTime<chrono::Utc>) -> Self {
        let iso = |t: chrono::DateTime<chrono::Utc>| t.format("%Y-%m-%dT%H:%M:%SZ").to_string();
        self.set("created", iso(created)).set("modified", iso(modified))
    }
    /// Adds a sheet.
    pub fn sheet(mut self, sheet: SheetSpec) -> Self {
        self.sheets.push(sheet.into());
        self
    }
    /// A defined name (`ref` like `"Orders!$C$2:$C$4"`).
    pub fn name(mut self, name: &str, reference: &str) -> Self {
        self.names.push(serde_json::json!({ "name": name, "ref": reference }));
        self
    }
}

impl Document for Workbook {
    fn kind(&self) -> Kind {
        Kind::Xlsx
    }

    fn description(&self) -> Value {
        let mut out = self.options.clone();
        out.insert("sheets".into(), Value::Array(self.sheets.clone()));
        if !self.names.is_empty() {
            out.insert("names".into(), Value::Array(self.names.clone()));
        }
        Value::Object(out)
    }
}

impl Serialize for Workbook {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        self.description().serialize(s)
    }
}
