// The app the HTTP conformance module (contract/http) runs against. The
// runner writes its .env; nothing here may depend on a database.
export default {
  // The manifest, service worker and offline page are part of the module.
  pwa: { name: 'Conformance', themeColor: '#0034CA' },
  // router.redirects (contract/router, "Redirects"): http.redirects.*.
  router: {
    redirects: [
      { from: '/old-posts/:id', to: 'posts.$id', status: 301 },
      { from: '/legacy', to: '/about' },
      { from: '/go/:to', to: '/:to', status: 308 },
      // Under the API's /conformance/* routes: those still answer first.
      { from: '/conformance/:name', to: '/docs', status: 307 },
    ],
  },
}
