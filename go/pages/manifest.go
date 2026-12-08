package pages

import (
	"encoding/json"
	"fmt"
)

// BundleVersion is the bundle format version this package reads.
const BundleVersion = 1

// Manifest is .tylix/pages/manifest.json. Fields only a server next to the
// sources needs (fingerprint, inputs) are ignored.
type Manifest struct {
	Version     int                  `json:"version"`
	Slot        string               `json:"slot"`
	Stylesheets []string             `json:"stylesheets"`
	Pages       []PageEntry          `json:"pages"`
	NotFound    []NotFoundEntry      `json:"notFound"`
	Errors      map[string]string    `json:"errors"`
	Files       map[string]FileEntry `json:"files"`
	// PWA is the installable-app files, when the app has them.
	PWA *PWAFiles `json:"pwa"`
}

// PageEntry is a page route, in priority order.
type PageEntry struct {
	Route  string   `json:"route"`
	File   string   `json:"file"`
	Params []string `json:"params"`
}

// NotFoundEntry is a _not-found page and the folder it covers.
type NotFoundEntry struct {
	Prefix string `json:"prefix"`
	File   string `json:"file"`
}

// FileEntry is a compiled HTML file: the byte offset of its props slot.
type FileEntry struct {
	Slot   int    `json:"slot"`
	Source string `json:"source"`
}

// PWAFiles are the installable-app files `tylix build` wrote next to the
// pages.
type PWAFiles struct {
	// Manifest is the bundle file served at /manifest.webmanifest.
	Manifest string `json:"manifest"`
	// Worker is the bundle file served at WorkerURL.
	Worker    string `json:"worker"`
	WorkerURL string `json:"workerUrl"`
	Scope     string `json:"scope"`
	// Offline is the built-in offline page served at /_tylix/offline,
	// when the app has no public/offline.html of its own.
	Offline string `json:"offline"`
}

func parseManifest(data []byte) (*Manifest, error) {
	var version struct {
		Version *int `json:"version"`
	}
	if err := json.Unmarshal(data, &version); err != nil || version.Version == nil {
		if err == nil {
			err = fmt.Errorf("no version")
		}
		return nil, &BundleError{Kind: ManifestError, Detail: err.Error()}
	}
	if *version.Version != BundleVersion {
		return nil, &BundleError{Kind: VersionError, Version: *version.Version}
	}
	var m Manifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, &BundleError{Kind: ManifestError, Detail: err.Error()}
	}
	if m.Slot == "" {
		return nil, &BundleError{Kind: ManifestError, Detail: "no slot"}
	}
	return &m, nil
}
