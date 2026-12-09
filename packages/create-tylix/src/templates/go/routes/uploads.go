package routes

// POST /api/uploads: a cover image for a post, sent as a data URL. Saved to
// public/uploads/<32 hex>.<ext>, which the server serves.

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"

	"github.com/tylixjs/tylix/go/tylix"
)

const maxUploadBytes = 2 << 20

func uploadRoutes(r *tylix.Router) {
	tylix.PostJSON(r, "/api/uploads", storeUpload).Auth()
}

// UploadInput is the image as a data URL: "data:image/png;base64,...".
type UploadInput struct {
	Data string `json:"data"`
}

// Uploaded is where the image is served.
type Uploaded struct {
	URL string `json:"url"`
}

var imageExtensions = map[string]string{"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif"}

// The file really is the image type it claims to be.
func hasImageSignature(mime string, b []byte) bool {
	switch mime {
	case "image/png":
		return len(b) > 8 && b[0] == 0x89 && string(b[1:4]) == "PNG"
	case "image/jpeg":
		return len(b) > 3 && bytes.Equal(b[:3], []byte{0xff, 0xd8, 0xff})
	case "image/gif":
		return len(b) > 6 && string(b[:4]) == "GIF8"
	case "image/webp":
		return len(b) > 12 && string(b[:4]) == "RIFF" && string(b[8:12]) == "WEBP"
	}
	return false
}

func storeUpload(c *tylix.Ctx, in UploadInput) (Uploaded, error) {
	notAnImage := tylix.Invalid("image", "Upload a PNG, JPEG, WebP or GIF image.")
	mime, encoded, ok := strings.Cut(strings.TrimPrefix(in.Data, "data:"), ";base64,")
	extension := imageExtensions[mime]
	if !strings.HasPrefix(in.Data, "data:") || !ok || extension == "" {
		return Uploaded{}, notAnImage
	}
	data, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return Uploaded{}, notAnImage
	}
	if len(data) > maxUploadBytes {
		return Uploaded{}, tylix.Abort(413, "Image must be 2 MB or smaller.")
	}
	if !hasImageSignature(mime, data) {
		return Uploaded{}, tylix.Invalid("image", "That file isn't a valid image.")
	}
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return Uploaded{}, err
	}
	name := hex.EncodeToString(id[:]) + "." + extension
	dir := filepath.Join("public", "uploads")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return Uploaded{}, err
	}
	if err := os.WriteFile(filepath.Join(dir, name), data, 0o644); err != nil {
		return Uploaded{}, err
	}
	c.Status(201)
	return Uploaded{URL: "/uploads/" + name}, nil
}
