// The app the HTTP conformance module (contract/http) runs against. The
// runner writes its .env; nothing here may depend on a database.
export default {
  // The manifest, service worker and offline page are part of the module.
  pwa: { name: 'Conformance', themeColor: '#0034CA' },
}
