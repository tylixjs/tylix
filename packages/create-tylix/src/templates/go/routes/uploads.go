package routes

// POST /api/uploads: a cover image for a post (multipart/form-data, the
// field "image"). Saved under a random name: to public/uploads, or to a
// bucket with STORAGE_DRIVER=s3 in .env.

import "go.tylix.dev/tylix"

func uploadRoutes(r *tylix.Router) {
	// The type is checked by the file's bytes. No SVG: it can carry scripts.
	tylix.Post(r, "/api/uploads", storeUpload).Auth().Upload(tylix.UploadRules{
		MaxBytes: 2 << 20,
		MaxFiles: 1,
		Types:    []string{"image/png", "image/jpeg", "image/webp", "image/gif"},
	})
}

// Uploaded is where the image is served.
type Uploaded struct {
	URL string `json:"url"`
}

func storeUpload(c *tylix.Ctx) (Uploaded, error) {
	image := c.File("image")
	if image == nil {
		return Uploaded{}, tylix.Invalid("image", "Choose an image.")
	}
	stored, err := image.Store("images")
	if err != nil {
		return Uploaded{}, err
	}
	c.Status(201)
	return Uploaded{URL: stored.URL}, nil
}
