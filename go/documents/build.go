package documents

import (
	"context"
	"time"

	"go.tylix.dev/ordered"
)

// Builders for the descriptions renderPdf and renderXlsx take (step D2 of
// docs/roadmap/BACKENDS.md §3). Each builds the same JSON a Node app
// writes by hand, so a description built here renders to the same bytes:
//
//	pdf := documents.NewPDF().Title("Invoice #1042").PageNumbers().
//		H1("Invoice #1042").
//		Add(documents.Table(items).
//			Col("Item", "name").
//			Add(documents.Column("Price", "price").Format(documents.Currency).Align("right")).
//			Zebra()).
//		QR("https://acme.dev/pay/1042", 72)
//	return c.Download(pdf, "invoice.pdf")
//
// Anything without a method of its own goes through Set, on the document
// and on every node, with the key and value of the description.

// Document is a PDF or a workbook to render: *PDF and *Workbook.
type Document interface {
	// Kind is "pdf" or "xlsx".
	Kind() string
	// Description is the JSON renderPdf / renderXlsx takes.
	Description() *ordered.Object
}

// Table and column formats (TableColumn.format).
const (
	Number   = "number"
	Integer  = "integer"
	Decimal  = "decimal"
	Currency = "currency"
	Percent  = "percent"
	Date     = "date"
	DateTime = "datetime"
	Time     = "time"
)

// Render renders a document with r.
func (r *Renderer) Render(ctx context.Context, doc Document) ([]byte, error) {
	if doc.Kind() == "xlsx" {
		return r.XLSX(ctx, doc.Description())
	}
	return r.PDF(ctx, doc.Description())
}

// ---- nodes ----

// Node is one piece of PDF content (a block, a span, a table, ...): an
// object whose first key says what it is.
type Node struct{ o *ordered.Object }

// MarshalJSON writes the node as the description has it.
func (n *Node) MarshalJSON() ([]byte, error) { return ordered.Marshal(n.o) }

// Object is the node's JSON object.
func (n *Node) Object() *ordered.Object { return n.o }

func node(key string, value any) *Node { return &Node{ordered.New(key, value)} }

// Set sets any property of the node.
func (n *Node) Set(key string, value any) *Node { n.o.Set(key, value); return n }

func (n *Node) Align(a string) *Node        { return n.Set("align", a) }
func (n *Node) Color(c any) *Node           { return n.Set("color", c) }
func (n *Node) Size(s any) *Node            { return n.Set("size", s) }
func (n *Node) Font(f string) *Node         { return n.Set("font", f) }
func (n *Node) Bold() *Node                 { return n.Set("bold", true) }
func (n *Node) Italic() *Node               { return n.Set("italics", true) }
func (n *Node) Underline() *Node            { return n.Set("underline", true) }
func (n *Node) Link(url string) *Node       { return n.Set("link", url) }
func (n *Node) Style(names ...string) *Node { return n.Set("style", oneOrMany(names)) }
func (n *Node) Margin(m any) *Node          { return n.Set("margin", m) }
func (n *Node) Padding(p any) *Node         { return n.Set("padding", p) }
func (n *Node) Background(c any) *Node      { return n.Set("background", c) }
func (n *Node) Border(b any) *Node          { return n.Set("border", b) }
func (n *Node) BorderColor(c any) *Node     { return n.Set("borderColor", c) }
func (n *Node) Width(w any) *Node           { return n.Set("width", w) }
func (n *Node) ID(id string) *Node          { return n.Set("id", id) }
func (n *Node) PageBreakBefore() *Node      { return n.Set("pageBreak", "before") }
func (n *Node) PageBreakAfter() *Node       { return n.Set("pageBreak", "after") }
func (n *Node) Unbreakable() *Node          { return n.Set("unbreakable", true) }

func oneOrMany(names []string) any {
	if len(names) == 1 {
		return names[0]
	}
	out := make([]any, len(names))
	for i, n := range names {
		out[i] = n
	}
	return out
}

func list(items []any) []any {
	if items == nil {
		return []any{}
	}
	return items
}

// Text is a paragraph. inline is a string, a Span, or a []any of both.
func Text(inline any) *Node { return node("text", inline) }

// Span is styled text inside a paragraph (Text([]any{"a ", Span("b").Bold()})).
func Span(text any) *Node { return node("text", text) }

// H1 to H6 are headings (bookmarked, and listed by a TOC).
func H1(text any) *Node { return node("h1", text) }
func H2(text any) *Node { return node("h2", text) }
func H3(text any) *Node { return node("h3", text) }
func H4(text any) *Node { return node("h4", text) }
func H5(text any) *Node { return node("h5", text) }
func H6(text any) *Node { return node("h6", text) }

// Stack is content one below the other.
func Stack(items ...any) *Node { return node("stack", list(items)) }

// Box is content with a background, border or padding.
func Box(items ...any) *Node { return node("box", list(items)) }

// Columns are side-by-side content.
func Columns(items ...any) *Node { return node("columns", list(items)) }

// UL is a bulleted list (Set("type", "dash" | "check" | ...)).
func UL(items ...any) *Node { return node("ul", list(items)) }

// OL is a numbered list (Set("type", "upper-roman"), Set("start", 4)).
func OL(items ...any) *Node { return node("ol", list(items)) }

// Image is an image from a DataURL (or a name from PDF.Image).
func Image(source string) *Node { return node("image", source) }

// SVG is an SVG drawing.
func SVG(svg string) *Node { return node("svg", svg) }

// QR is a QR code of data, size points wide (0: the default).
func QR(data string, size float64) *Node {
	n := node("qr", data)
	if size > 0 {
		n.Set("size", size)
	}
	return n
}

// Barcode is a barcode ("code128", "ean13", "upca", "ean8", "code39").
func Barcode(data, kind string) *Node {
	n := node("barcode", data)
	if kind != "" {
		n.Set("type", kind)
	}
	return n
}

// HR is a horizontal line.
func HR() *Node { return node("hr", true) }

// Spacer is blank space (points, or "1cm", ...).
func Spacer(length any) *Node { return node("spacer", length) }

// PageBreak starts a new page.
func PageBreak() *Node { return node("pageBreak", true) }

// TOC is a table of contents of the headings.
func TOC() *Node { return node("toc", true) }

// HTML is content from simple HTML.
func HTML(html string) *Node { return node("html", html) }

// Chart is a @tylix/charts chart (type "bar", "line", ...).
func Chart(kind string, data any) *Node { return node("chart", kind).Set("data", data) }

// ---- tables and columns ----

// ColumnSpec is one column of a PDF table or a workbook sheet.
type ColumnSpec struct{ o *ordered.Object }

// MarshalJSON writes the column as the description has it.
func (c *ColumnSpec) MarshalJSON() ([]byte, error) { return ordered.Marshal(c.o) }

// Column is a column showing each row's key under header.
func Column(header, key string) *ColumnSpec {
	return &ColumnSpec{ordered.New("header", header, "key", key)}
}

// Set sets any property of the column.
func (c *ColumnSpec) Set(key string, value any) *ColumnSpec { c.o.Set(key, value); return c }

// Format is how values show: Integer, Currency, Date, ... ("percent1" and
// other workbook formats too).
func (c *ColumnSpec) Format(f string) *ColumnSpec { return c.Set("format", f) }
func (c *ColumnSpec) Align(a string) *ColumnSpec  { return c.Set("align", a) }
func (c *ColumnSpec) Width(w any) *ColumnSpec     { return c.Set("width", w) }

// Total adds a totals row entry in a workbook ("sum", "average", ...).
func (c *ColumnSpec) Total(fn string) *ColumnSpec { return c.Set("total", fn) }

// CellStyle styles the column's cells.
func (c *ColumnSpec) CellStyle(style any) *ColumnSpec { return c.Set("style", style) }

// TableNode is a PDF table.
type TableNode struct {
	n       *Node
	t       *ordered.Object
	columns []any
}

// MarshalJSON writes the table node.
func (t *TableNode) MarshalJSON() ([]byte, error) {
	// columns first, as a table reads in JS.
	table := ordered.New()
	if len(t.columns) > 0 {
		table.Set("columns", t.columns)
	}
	for _, f := range t.t.Fields() {
		table.Set(f.Key, f.Value)
	}
	out := ordered.New()
	for _, f := range t.n.o.Fields() {
		if f.Key == "table" {
			out.Set("table", table)
		} else {
			out.Set(f.Key, f.Value)
		}
	}
	return ordered.Marshal(out)
}

// Table is a table of rows: maps or structs (by key), or []any rows.
func Table(rows any) *TableNode {
	t := ordered.New()
	n := node("table", t)
	if rows != nil {
		t.Set("rows", rows)
	}
	return &TableNode{n: n, t: t}
}

// Col adds a column showing key under header.
func (t *TableNode) Col(header, key string) *TableNode { return t.Add(Column(header, key)) }

// ColFmt adds a formatted column.
func (t *TableNode) ColFmt(header, key, format string) *TableNode {
	return t.Add(Column(header, key).Format(format))
}

// Add adds columns.
func (t *TableNode) Add(cols ...*ColumnSpec) *TableNode {
	for _, c := range cols {
		t.columns = append(t.columns, c)
	}
	return t
}

// Zebra shades every other row.
func (t *TableNode) Zebra() *TableNode { t.t.Set("zebra", true); return t }

// Borders is "horizontal", "grid", "all", "outer" or "none".
func (t *TableNode) Borders(b string) *TableNode { t.t.Set("borders", b); return t }

// Footer is the footer row(s).
func (t *TableNode) Footer(cells any) *TableNode { t.t.Set("footer", cells); return t }

// Set sets any property of the table (Table in index.d.ts).
func (t *TableNode) Set(key string, value any) *TableNode { t.t.Set(key, value); return t }

// Block sets a property of the block around the table (margin, ...).
func (t *TableNode) Block(key string, value any) *TableNode { t.n.Set(key, value); return t }

// ---- the PDF ----

// PDF is a PDF description.
type PDF struct {
	o       *ordered.Object
	info    *ordered.Object
	content []any
}

// NewPDF is an empty PDF.
func NewPDF() *PDF { return &PDF{o: ordered.New()} }

// Kind is "pdf".
func (p *PDF) Kind() string { return "pdf" }

// Description is the definition renderPdf takes.
func (p *PDF) Description() *ordered.Object {
	out := p.o.Clone()
	var content any = list(p.content)
	if len(p.content) == 1 {
		if s, ok := p.content[0].(string); ok {
			content = s
		}
	}
	// content goes where Node writes it: after the settings made before
	// the first content, which is how the description reads in JS.
	keys := p.o.Keys()
	ordered := ordered.New()
	placed := false
	for _, k := range keys {
		if k == "content" {
			continue
		}
		if k == "\x00content" {
			ordered.Set("content", content)
			placed = true
			continue
		}
		v, _ := out.Get(k)
		ordered.Set(k, v)
	}
	if !placed {
		ordered.Set("content", content)
	}
	if p.info != nil {
		ordered.Set("info", p.info)
	}
	return ordered
}

// MarshalJSON writes the description.
func (p *PDF) MarshalJSON() ([]byte, error) { return ordered.Marshal(p.Description()) }

// Set sets any setting of the PDF (PdfDefinition in index.d.ts).
func (p *PDF) Set(key string, value any) *PDF { p.o.Set(key, value); return p }

func (p *PDF) Title(s string) *PDF       { return p.Set("title", s) }
func (p *PDF) Author(s string) *PDF      { return p.Set("author", s) }
func (p *PDF) Subject(s string) *PDF     { return p.Set("subject", s) }
func (p *PDF) Keywords(s ...string) *PDF { return p.Set("keywords", oneOrMany(s)) }
func (p *PDF) Lang(s string) *PDF        { return p.Set("lang", s) }

// Size is the page size: "A4", "LETTER", ... or [width, height].
func (p *PDF) Size(s any) *PDF { return p.Set("size", s) }

// Landscape turns the pages.
func (p *PDF) Landscape() *PDF    { return p.Set("orientation", "landscape") }
func (p *PDF) Margins(m any) *PDF { return p.Set("margins", m) }

// PageNumbers puts "Page {page} of {pages}" in the footer.
func (p *PDF) PageNumbers() *PDF { return p.Set("pageNumbers", true) }

// PageNumbersFormat sets their text ("{page} / {pages}") and alignment.
func (p *PDF) PageNumbersFormat(format, align string) *PDF {
	o := ordered.New("format", format)
	if align != "" {
		o.Set("align", align)
	}
	return p.Set("pageNumbers", o)
}

// Header and Footer are on every page; strings may use {page}, {pages}.
func (p *PDF) Header(content any) *PDF { return p.Set("header", content) }
func (p *PDF) Footer(content any) *PDF { return p.Set("footer", content) }

// Watermark is text across every page.
func (p *PDF) Watermark(text string) *PDF { return p.Set("watermark", text) }

// Currency, Locale and TimeZone are for table formats.
func (p *PDF) Currency(c string) *PDF { return p.Set("currency", c) }
func (p *PDF) Locale(l string) *PDF   { return p.Set("locale", l) }
func (p *PDF) TimeZone(z string) *PDF { return p.Set("timeZone", z) }

// Compress turns stream compression off or on (default on).
func (p *PDF) Compress(on bool) *PDF { return p.Set("compress", on) }

// FontFile adds a TrueType font by family name (a DataURL).
func (p *PDF) FontFile(family, source string) *PDF {
	fonts, _ := p.o.Get("fonts")
	o, ok := fonts.(*ordered.Object)
	if !ok {
		o = ordered.New()
		p.o.Set("fonts", o)
	}
	o.Set(family, source)
	return p
}

// NamedImage adds an image usable as Image(name).
func (p *PDF) NamedImage(name, source string) *PDF {
	images, _ := p.o.Get("images")
	o, ok := images.(*ordered.Object)
	if !ok {
		o = ordered.New()
		p.o.Set("images", o)
	}
	o.Set(name, source)
	return p
}

// ID fixes the document id, so one description always gives the same
// bytes (with CreatedAt).
func (p *PDF) ID(id string) *PDF {
	p.infoObject().Set("id", id)
	return p
}

// CreatedAt sets the creation date (default: now).
func (p *PDF) CreatedAt(t time.Time) *PDF {
	p.infoObject().Set("creationDate", t.UTC().Format("2006-01-02T15:04:05Z"))
	return p
}

func (p *PDF) infoObject() *ordered.Object {
	if p.info == nil {
		p.info = ordered.New()
	}
	return p.info
}

// Add adds content: strings, nodes, tables.
func (p *PDF) Add(content ...any) *PDF {
	if !p.o.Has("\x00content") && len(p.content) == 0 {
		p.o.Set("\x00content", nil)
	}
	p.content = append(p.content, content...)
	return p
}

func (p *PDF) H1(text any) *PDF   { return p.Add(H1(text)) }
func (p *PDF) H2(text any) *PDF   { return p.Add(H2(text)) }
func (p *PDF) H3(text any) *PDF   { return p.Add(H3(text)) }
func (p *PDF) Text(text any) *PDF { return p.Add(Text(text)) }

// Table adds a table.
func (p *PDF) Table(t *TableNode) *PDF { return p.Add(t) }

// QR adds a QR code.
func (p *PDF) QR(data string, size float64) *PDF { return p.Add(QR(data, size)) }

// ---- workbooks ----

// SheetSpec is one sheet of a workbook.
type SheetSpec struct {
	o       *ordered.Object
	columns []any
}

// MarshalJSON writes the sheet.
func (s *SheetSpec) MarshalJSON() ([]byte, error) {
	out := s.o.Clone()
	if len(s.columns) > 0 {
		cols := ordered.New()
		for _, k := range s.o.Keys() {
			v, _ := s.o.Get(k)
			if k == "\x00columns" {
				cols.Set("columns", s.columns)
				continue
			}
			cols.Set(k, v)
		}
		if !s.o.Has("\x00columns") {
			cols.Set("columns", s.columns)
		}
		out = cols
	}
	out.Delete("\x00columns")
	return ordered.Marshal(out)
}

// NewSheet is a sheet named name.
func NewSheet(name string) *SheetSpec { return &SheetSpec{o: ordered.New("name", name)} }

// Set sets any option of the sheet (SheetOptions in index.d.ts).
func (s *SheetSpec) Set(key string, value any) *SheetSpec { s.o.Set(key, value); return s }

// Col adds a column showing each row's key under header.
func (s *SheetSpec) Col(header, key string) *SheetSpec { return s.Add(Column(header, key)) }

// Add adds columns.
func (s *SheetSpec) Add(cols ...*ColumnSpec) *SheetSpec {
	if len(s.columns) == 0 && !s.o.Has("\x00columns") {
		s.o.Set("\x00columns", nil)
	}
	for _, c := range cols {
		s.columns = append(s.columns, c)
	}
	return s
}

// Rows are the rows: maps or structs (by key) or []any.
func (s *SheetSpec) Rows(rows any) *SheetSpec { return s.Set("rows", rows) }

// Table makes the rows an Excel table.
func (s *SheetSpec) Table(name, style string) *SheetSpec {
	return s.Set("table", ordered.New("name", name, "style", style))
}

func (s *SheetSpec) HeaderStyle(style any) *SheetSpec { return s.Set("headerStyle", style) }
func (s *SheetSpec) Freeze(cell string) *SheetSpec    { return s.Set("freeze", cell) }
func (s *SheetSpec) AutoFilter() *SheetSpec           { return s.Set("autoFilter", true) }
func (s *SheetSpec) TabColor(c string) *SheetSpec     { return s.Set("tabColor", c) }
func (s *SheetSpec) Merge(ref string) *SheetSpec      { return s.Set("merge", ref) }

// Comment puts a note on a cell ("B2").
func (s *SheetSpec) Comment(cell, text string) *SheetSpec {
	notes := ordered.New()
	if v, ok := s.o.Get("comments"); ok {
		if o, ok := v.(*ordered.Object); ok {
			notes = o.Clone()
		}
	}
	notes.Set(cell, text)
	return s.Set("comments", notes)
}

// Protect locks the sheet against edits, except in columns with
// Set("locked", false); password may be "". allow names what people may
// still do ("sort", "autoFilter", "formatCells"...). It prevents mistakes:
// the file isn't encrypted.
func (s *SheetSpec) Protect(password string, allow ...string) *SheetSpec {
	o := ordered.New()
	if password != "" {
		o.Set("password", password)
	}
	if len(allow) > 0 {
		o.Set("allow", allow)
	}
	return s.Set("protect", o)
}

// Workbook is an Excel workbook description.
type Workbook struct {
	o      *ordered.Object
	sheets []any
	names  []any
}

// NewWorkbook is an empty workbook.
func NewWorkbook() *Workbook { return &Workbook{o: ordered.New()} }

// Kind is "xlsx".
func (w *Workbook) Kind() string { return "xlsx" }

// Description is the description renderXlsx takes.
func (w *Workbook) Description() *ordered.Object {
	out := w.o.Clone()
	out.Set("sheets", list(w.sheets))
	if len(w.names) > 0 {
		out.Set("names", w.names)
	}
	return out
}

// MarshalJSON writes the description.
func (w *Workbook) MarshalJSON() ([]byte, error) { return ordered.Marshal(w.Description()) }

// Set sets any workbook option (WorkbookOptions in index.d.ts).
func (w *Workbook) Set(key string, value any) *Workbook { w.o.Set(key, value); return w }

func (w *Workbook) Title(s string) *Workbook    { return w.Set("title", s) }
func (w *Workbook) Creator(s string) *Workbook  { return w.Set("creator", s) }
func (w *Workbook) Currency(s string) *Workbook { return w.Set("currency", s) }
func (w *Workbook) Compress(on bool) *Workbook  { return w.Set("compress", on) }

// Dates fixes the created and modified dates, so one description always
// gives the same bytes.
func (w *Workbook) Dates(created, modified time.Time) *Workbook {
	w.Set("created", created.UTC().Format("2006-01-02T15:04:05Z"))
	return w.Set("modified", modified.UTC().Format("2006-01-02T15:04:05Z"))
}

// Sheet adds a sheet.
func (w *Workbook) Sheet(s *SheetSpec) *Workbook { w.sheets = append(w.sheets, s); return w }

// Name adds a defined name (ref like "Orders!$C$2:$C$4").
func (w *Workbook) Name(name, ref string) *Workbook {
	w.names = append(w.names, ordered.New("name", name, "ref", ref))
	return w
}
