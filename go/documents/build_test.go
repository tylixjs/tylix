package documents

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.tylix.dev/ordered"
)

var vectorDate = time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)

func row(pairs ...any) *ordered.Object { return ordered.New(pairs...) }

var orderRows = []any{
	row("name", "Design", "qty", 2, "price", 1250, "due", "2026-02-01", "paid", true),
	row("name", "Hosting (12 months)", "qty", 1, "price", 240.5, "due", "2026-03-15", "paid", false),
	row("name", "Support – “priority”", "qty", 10, "price", 0.99, "due", "2026-04-30", "paid", false),
}

const (
	pixel2 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg=="
	pixel1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
	logo   = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60" viewBox="0 0 120 60"><rect x="2" y="2" width="116" height="56" rx="8" fill="#0034ca"/><circle cx="30" cy="30" r="14" fill="#ffffff"/><path d="M60 15 L100 30 L60 45 Z" fill="#ffc46b" stroke="#17151c" stroke-width="2"/></svg>`
)

func pdfOf() *PDF { return NewPDF().Compress(false) }

func fixed(p *PDF, id string) *PDF { return p.ID(id).CreatedAt(vectorDate) }

// The D0 vectors (contract/documents/vectors.json) written with the
// builders: the same description gives the same bytes, so a builder that
// writes the vector's description renders the vector's document.
func builtPDFs() map[string]*PDF {
	return map[string]*PDF{
		"pdf.minimal": fixed(pdfOf().Add("Hello"), "pdf.minimal"),
		"pdf.text": fixed(pdfOf().Title("Text").
			H1("Heading one").
			Add(H2("Heading two").Set("outline", false),
				Text([]any{"Plain, ", Span("bold").Bold(), ", ", Span("italic").Italic(), " and ", Span("a link").Link("https://tylix.dev"), "."}),
				Text("Right aligned, grey").Align("right").Color("#666666"),
				Text("Ünïcödé in a standard font: café, naïve, €"),
				HR(),
				Text(strings.Repeat("Lorem ipsum dolor sit amet, consectetur adipiscing elit. ", 12)).Align("justify")), "pdf.text"),
		"pdf.invoice": fixed(pdfOf().Title("Invoice #1042").Author("Acme").PageNumbers().Currency("EUR").
			Add(Columns(Stack(H1("Invoice #1042"), "Acme Ltd", "1 Main Street"), QR("https://acme.dev/pay/1042", 72).Align("right"))).
			Table(Table(orderRows).Col("Item", "name").
				Add(Column("Qty", "qty").Format(Integer).Align("right"), Column("Price", "price").Format(Currency).Align("right")).
				ColFmt("Due", "due", Date).Zebra()).
			Add(Barcode("TYLIX-1042", "code128").Set("height", 40)), "pdf.invoice"),
		"pdf.lists": fixed(pdfOf().Add(
			UL("One", "Two", UL("Two A", "Two B").Set("type", "dash"), "Three"),
			OL("First", "Second", "Third").Set("type", "upper-roman").Set("start", 4),
			UL("Done", "Also done").Set("type", "check")), "pdf.lists"),
		"pdf.pages": fixed(pdfOf().Size("A5").Landscape().Header(Text("Report").Align("right").Size(8)).
			PageNumbersFormat("{page} / {pages}", "right").Watermark("DRAFT").
			Add(TOC(), H1("Chapter one"), Text(strings.Repeat("Text on page two. ", 40)), PageBreak(), H1("Chapter two"), H2("Section"),
				Text(strings.Repeat("More text. ", 200))), "pdf.pages"),
		"pdf.graphics": fixed(pdfOf().Add(
			SVG(logo),
			Image(pixel2).Set("fit", []any{40, 40}),
			Image(pixel1).Set("fit", []any{20, 20}).Align("center"),
			Box("Boxed text").Background("#f3f2f6").Padding(8).Border(1).BorderColor("#dedbe6"),
			Barcode("4006381333931", "ean13")), "pdf.graphics"),
		"pdf.html": fixed(pdfOf().Add(HTML(`<h2>From HTML</h2><p>A <b>bold</b> word, an <i>italic</i> one and a <a href="https://tylix.dev">link</a>.</p><ul><li>one</li><li>two</li></ul><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>`)), "pdf.html"),
	}
}

func builtWorkbooks() map[string]*Workbook {
	book := func() *Workbook { return NewWorkbook().Compress(false).Dates(vectorDate, vectorDate) }
	return map[string]*Workbook{
		"xlsx.minimal": book().Sheet(NewSheet("Sheet1").Rows([]any{[]any{"a", 1}, []any{"b", 2}})),
		"xlsx.orders": book().Title("Orders").Creator("Acme").Currency("EUR").
			Sheet(NewSheet("Orders").
				Add(Column("Item", "name").Width(28), Column("Qty", "qty").Format(Integer).Total("sum"), Column("Price", "price").Format(Currency).Total("sum"),
					Column("Due", "due").Format(Date), Column("Paid", "paid")).
				Rows(orderRows).Table("Orders", "TableStyleMedium2").TabColor("#0034ca")).
			Sheet(NewSheet("Notes").Rows([]any{[]any{"Exported for the contract"}, []any{"Second line"}}).Merge("A1:C1").Set("gridLines", false).
				Set("print", row("orientation", "landscape", "paper", "A4", "fitToWidth", true))).
			Name("Prices", "Orders!$C$2:$C$4"),
		"xlsx.styles": book().Sheet(NewSheet("Styled").HeaderStyle(row("fill", "#17151c", "color", "#ffffff", "bold", true)).
			Add(Column("Percent", "p").Format("percent1"), Column("Decimal", "d").Format(Decimal).CellStyle(row("italic", true)), Column("When", "w").Format(DateTime)).
			Rows([]any{row("p", 0.125, "d", 3.14159, "w", "2026-05-06T07:08:09Z"), row("p", 1, "d", -2, "w", "2026-12-31")}).
			Freeze("B2").AutoFilter().Set("zoom", 120)),
		"xlsx.protected": book().Sheet(NewSheet("Prices").
			Add(Column("Item", "name"), Column("Price", "price").Set("locked", false)).
			Rows([]any{row("name", "Oak table", "price", 1200)}).
			Comment("A1", "Set by the warehouse").Comment("B2", "Yours to change").
			Protect("", "sort", "formatCells")),
	}
}

func TestBuildersWriteTheVectors(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "contract", "documents", "vectors.json"))
	if err != nil {
		t.Skip("contract/documents isn't next to go/")
	}
	var vectors struct {
		PDF []struct {
			ID  string
			Doc json.RawMessage
		} `json:"pdf"`
		XLSX []struct {
			ID  string
			Doc json.RawMessage
		} `json:"xlsx"`
	}
	if err := json.Unmarshal(raw, &vectors); err != nil {
		t.Fatal(err)
	}
	same := func(id string, doc Document, want json.RawMessage) {
		t.Helper()
		expected, _ := ordered.Decode(want)
		wantText, _ := ordered.MarshalString(expected)
		got, err := ordered.MarshalString(doc.Description())
		if err != nil {
			t.Fatal(err)
		}
		if got != wantText {
			t.Errorf("%s:\n got %s\nwant %s", id, got, wantText)
		}
	}
	pdfs, books := builtPDFs(), builtWorkbooks()
	for _, v := range vectors.PDF {
		p, ok := pdfs[v.ID]
		if !ok {
			t.Errorf("no builder test for %s", v.ID)
			continue
		}
		same(v.ID, p, v.Doc)
	}
	for _, v := range vectors.XLSX {
		w, ok := books[v.ID]
		if !ok {
			t.Errorf("no builder test for %s", v.ID)
			continue
		}
		same(v.ID, w, v.Doc)
	}
}
