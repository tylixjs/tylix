package pages

import (
	"encoding/json"
	"fmt"

	"go.tylix.dev/router"
)

// BundleVersion is the newest bundle format version this package reads.
const BundleVersion = 2

// MinBundleVersion is the oldest one it still reads. Version 2 added
// Assets.
const MinBundleVersion = 1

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
	// Assets are the shared script files every page loads (format 2), by
	// the URL path they are served at (/_tylix/assets/runtime.<hash>.js).
	Assets map[string]AssetEntry `json:"assets"`
	// PWA is the installable-app files, when the app has them.
	PWA *PWAFiles `json:"pwa"`
	// SSR: pages are rendered on the server too (ssr in tylix.config), by
	// page render workers (contract/pages/render.md).
	SSR bool `json:"ssr"`
	// BuiltWith is the package versions that built the bundle: a page
	// render worker must run the same compiler.
	BuiltWith BuiltWith `json:"builtWith"`
	// Redirects are router.redirects from tylix.config, route IDs already
	// turned into paths (contract/router/README.md, "Redirects"). Bundles
	// built after 2.6.0.
	Redirects []router.Redirect `json:"redirects"`
	// PermissionsEnforced: the app has roles and permissions
	// (app/permissions), so a page's `permissions` block is checked on
	// client navigation (contract/pages/guards.md). Bundles built after
	// 2.6.0.
	PermissionsEnforced bool `json:"permissionsEnforced"`
	// LocalePrefix: i18n.prefix, page URLs may start with a locale
	// (contract/router/README.md, "Locale prefixes"). Bundles built after
	// 2.6.0.
	LocalePrefix *router.LocalePrefix `json:"localePrefix,omitempty"`
	// CSP: the inline scripts the pages have, for a Content-Security-Policy
	// without 'unsafe-inline'. Bundles built after 3.1; nil before, when the
	// pages still have an inline page script the strict policy would block.
	CSP *CSPEntry `json:"csp,omitempty"`
}

// CSPEntry is the manifest's csp: scriptHashes, sorted 'sha256-…' sources.
type CSPEntry struct {
	ScriptHashes []string `json:"scriptHashes"`
}

// BuiltWith is the manifest's builtWith.
type BuiltWith struct {
	Compiler string `json:"compiler"`
	CLI      string `json:"cli"`
}

// PageEntry is a page route, in priority order.
type PageEntry struct {
	Route  string   `json:"route"`
	File   string   `json:"file"`
	Params []string `json:"params"`
	// Permissions is the page's `permissions` block
	// (contract/router/manifest.md).
	Permissions []string `json:"permissions"`
	// Prerendered is the page as `tylix build` rendered it, when it is the
	// same for every visitor: a document per locale, the default first (one
	// with an empty locale without translations).
	Prerendered []Prerendered `json:"prerendered"`
}

// Prerendered is a document `tylix build` rendered.
type Prerendered struct {
	Locale string `json:"locale"`
	File   string `json:"file"`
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

// AssetEntry is a shared script file: the bundle file, and copies
// compressed with brotli and gzip when the build made them.
type AssetEntry struct {
	File string `json:"file"`
	Br   string `json:"br"`
	Gzip string `json:"gzip"`
}

// Files are every bundle file of this asset.
func (a AssetEntry) Files() []string {
	out := []string{a.File}
	for _, f := range []string{a.Br, a.Gzip} {
		if f != "" {
			out = append(out, f)
		}
	}
	return out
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
	if *version.Version < MinBundleVersion || *version.Version > BundleVersion {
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
