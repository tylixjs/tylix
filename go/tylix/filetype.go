package tylix

import (
	"regexp"
	"slices"
	"strings"
)

// What an uploaded file is, from its first bytes (contract/http/uploads.md,
// "The type of a file"). The Node and Rust servers have the same table.

const (
	sniffBytes  = 512
	unknownType = "application/octet-stream"
)

// The extension a stored file gets, by type.
var fileExtensions = map[string]string{
	"image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp", "image/avif": ".avif",
	"image/heic": ".heic", "image/bmp": ".bmp", "image/tiff": ".tiff", "image/x-icon": ".ico",
	"application/pdf": ".pdf", "application/zip": ".zip", "application/gzip": ".gz",
	"video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm",
	"audio/mpeg": ".mp3", "audio/wav": ".wav", "audio/ogg": ".ogg", "audio/flac": ".flac",
	"text/plain": ".txt", "text/csv": ".csv", "text/markdown": ".md", "application/json": ".json", "application/epub+zip": ".epub",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document":   ".docx",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":         ".xlsx",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
	"application/vnd.oasis.opendocument.text":                                   ".odt",
	"application/vnd.oasis.opendocument.spreadsheet":                            ".ods",
	"application/vnd.oasis.opendocument.presentation":                           ".odp",
}

// Types known by their bytes: a file that claims one without having them
// isn't one.
var signedTypes = []string{
	"image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/heic", "image/bmp", "image/tiff", "image/x-icon",
	"application/pdf", "application/zip", "application/gzip", "video/mp4", "video/quicktime", "video/webm",
	"audio/mpeg", "audio/wav", "audio/ogg", "audio/flac", "text/html", "image/svg+xml",
}

var (
	zippedType = regexp.MustCompile(`^application/(?:vnd\.openxmlformats-officedocument\.|vnd\.oasis\.opendocument\.|epub\+zip$)`)
	mimeType   = regexp.MustCompile(`^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$`)
	// Before a document's first tag: comments, an XML declaration.
	beforeMarkup = regexp.MustCompile(`^(?:<\?xml[^>]*>|<!--(?s:.*?)-->|<!doctype svg[^>]*>)[ \t\r\n]*`)
	svgTag       = regexp.MustCompile(`^<svg[ \t\r\n>/]`)
	markupTag    = regexp.MustCompile(`^<(?:!doctype html|html|head|body|script|iframe|style|title)[ \t\r\n>/]`)
)

func fileSignature(head []byte) string {
	at := func(offset int, text string) bool {
		return len(head) >= offset+len(text) && string(head[offset:offset+len(text)]) == text
	}
	switch {
	case at(0, "\x89PNG\r\n\x1a\n"):
		return "image/png"
	case at(0, "\xff\xd8\xff"):
		return "image/jpeg"
	case at(0, "GIF87a"), at(0, "GIF89a"):
		return "image/gif"
	case at(0, "RIFF") && at(8, "WEBP"):
		return "image/webp"
	case at(0, "RIFF") && at(8, "WAVE"):
		return "audio/wav"
	case at(4, "ftyp"):
		switch string(head[8:min(12, len(head))]) {
		case "avif", "avis":
			return "image/avif"
		case "heic", "heix", "heim", "heis", "mif1", "msf1":
			return "image/heic"
		case "qt  ":
			return "video/quicktime"
		}
		return "video/mp4"
	case at(0, "BM") && at(6, "\x00\x00\x00\x00"):
		return "image/bmp"
	case at(0, "II*\x00"), at(0, "MM\x00*"):
		return "image/tiff"
	case at(0, "\x00\x00\x01\x00"):
		return "image/x-icon"
	case at(0, "%PDF-"):
		return "application/pdf"
	case at(0, "PK\x03\x04"), at(0, "PK\x05\x06"):
		return "application/zip"
	case at(0, "\x1f\x8b"):
		return "application/gzip"
	case at(0, "\x1aE\xdf\xa3"):
		return "video/webm"
	case at(0, "ID3"), at(0, "\xff\xfb"), at(0, "\xff\xf3"), at(0, "\xff\xf2"):
		return "audio/mpeg"
	case at(0, "OggS"):
		return "audio/ogg"
	case at(0, "fLaC"):
		return "audio/flac"
	}
	// Markup, by its first tag: past a byte order mark, spaces, comments
	// and an XML declaration.
	text := strings.TrimLeft(strings.TrimPrefix(asciiLower(head), "\xef\xbb\xbf"), " \t\r\n")
	for {
		skipped := beforeMarkup.FindString(text)
		if skipped == "" {
			break
		}
		text = text[len(skipped):]
	}
	switch {
	case svgTag.MatchString(text):
		return "image/svg+xml"
	case markupTag.MatchString(text):
		return "text/html"
	}
	return ""
}

// asciiLower lowers A-Z and leaves every other byte alone.
func asciiLower(b []byte) string {
	out := slices.Clone(b)
	for i, c := range out {
		if c >= 'A' && c <= 'Z' {
			out[i] = c + 32
		}
	}
	return string(out)
}

func fileType(head []byte, claimed string) string {
	said, _, _ := strings.Cut(claimed, ";")
	said = strings.ToLower(strings.TrimSpace(said))
	found := fileSignature(head)
	zipped := zippedType.MatchString(said)
	switch {
	case found == "application/zip" && zipped:
		return said
	case found != "":
		return found
	case mimeType.MatchString(said) && !slices.Contains(signedTypes, said) && !zipped:
		return said
	}
	return unknownType
}

func typeAllowed(kind string, types []string) bool {
	return len(types) == 0 || slices.ContainsFunc(types, func(t string) bool {
		return t == kind || t == "*/*" || strings.HasSuffix(t, "/*") && strings.HasPrefix(kind, t[:len(t)-1])
	})
}

func extensionOf(kind string) string {
	if ext, ok := fileExtensions[kind]; ok {
		return ext
	}
	return ".bin"
}
