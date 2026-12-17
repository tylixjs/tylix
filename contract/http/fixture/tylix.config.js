// The app the HTTP conformance module (contract/http) runs against. The
// runner writes its .env; nothing here may depend on a database.
export default {
  // The manifest, service worker and offline page are part of the module.
  pwa: { name: 'Conformance', themeColor: '#0034CA' },
  // Locale prefixes (contract/router, "Locale prefixes"): http.locales.*.
  i18n: { default: 'en', prefix: true },
  // sitemap.xml and robots.txt (contract/router, "Sitemap"): http.sitemap.*.
  sitemap: { baseUrl: 'https://conformance.example', exclude: ['/marker'] },
  export: { paths: { 'posts.$id': [1, 'a b'] } },
  // router.redirects (contract/router, "Redirects"): http.redirects.*.
  // router.rules (contract/router, "Route rules"): http.rules.*.
  router: {
    rules: [
      { path: '/api/conformance/upload', methods: ['POST'], bodyLimit: '8kb' },
      { path: '/about', cache: 'public, max-age=60' },
      { path: '/api/conformance/big/', methods: 'GET', cache: 'private, max-age=5' },
      // No route lives here: the limit answers before the 404.
      { path: ['/limited/**', '/limited-too'], rateLimit: '2/1h' },
    ],
    redirects: [
      { from: '/old-posts/:id', to: 'posts.$id', status: 301 },
      { from: '/legacy', to: '/about' },
      { from: '/go/:to', to: '/:to', status: 308 },
      // Under the API's /conformance/* routes: those still answer first.
      { from: '/conformance/:name', to: '/docs', status: 307 },
    ],
  },
}
