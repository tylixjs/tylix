export interface DatabaseConfig {
    driver: 'sqlite' | 'postgres' | 'cockroach' | 'mysql' | 'mariadb' | 'mongodb' | (string & {});
    /** PostgreSQL / CockroachDB: DATABASE_URL. */
    connectionString?: string;
    /** Every server database except MongoDB: DATABASE_SSL. */
    ssl?: boolean | string | Record<string, unknown>;
    /** MySQL / MariaDB: DATABASE_SSL_CA, the CA certificate file. Turns TLS on. */
    sslCa?: string;
    /** MySQL / MariaDB without TLS: DATABASE_ALLOW_PUBLIC_KEY_RETRIEVAL. Default: only on loopback hosts. */
    allowPublicKeyRetrieval?: boolean;
    /** MySQL / MariaDB without TLS: the server's public key (PEM). */
    serverPublicKey?: string;
    filename?: string;
    host?: string;
    port?: number;
    user?: string;
    password?: string;
    database?: string;
    /** DATABASE_POOL_MAX: the most connections the app opens. Default 10. */
    poolMax?: number;
    /** DATABASE_QUERY_TIMEOUT_MS: the database stops a statement that runs longer (SELECTs only on MySQL). Default 0, no limit. */
    queryTimeoutMs?: number;
    /** DATABASE_REPLICA_HOSTS: the read replicas replica() reads from. */
    replicas?: Array<{ host: string; port?: number }>;
    url?: string;
    [key: string]: unknown;
}

export interface AuthConfig {
    secret: string;
    /** Access-token lifetime in seconds (default 15 minutes, capped at 1 hour). */
    tokenExpiresInSeconds: number;
    /** Refuse passwords found in public breaches (env AUTH_CHECK_BREACHED_PASSWORDS). */
    checkBreachedPasswords?: boolean;
}

export interface MailConfig {
    driver: string;
    from: string;
    host: string;
    port: number;
    user: string;
    password: string;
    secure: boolean;
}

export type FrontendDriver = 'tylix' | 'react' | 'svelte' | 'vue' | 'angular';

export interface FrontendConfig {
    /** Which frontend renders pages. Default "tylix" (native .tyx pages). */
    driver: FrontendDriver;
    /** Server-side rendering, for hosted frontends. Default false. */
    ssr: boolean;
    /** Page paths guests are redirected away from, e.g. ["/dashboard/**"]. */
    protected: string[];
    /** Where those guests are sent, with ?next=. Default "/login". */
    loginPath: string;
    /**
     * Who routes a hosted frontend. "tylix": @tylix/router, with pages from
     * app/views/pages (the server reads them too: protected paths from a
     * page's `meta`, 404s with router.strictNotFound). Default "own".
     */
    router: "own" | "tylix";
    /** Extra Vite config for hosted frontends, merged last. */
    vite: Record<string, unknown>;
}

export interface AppConfig {
    /** APP_NAME. Default "Tylix". */
    name: string;
    /** APP_ENV, else NODE_ENV. Default "development". */
    env: string;
    /** True when env is "production" or NODE_ENV=production. */
    production: boolean;
    /** APP_DEBUG: detailed error pages. Never in production. */
    debug: boolean;
    /** APP_URL: the public address, e.g. https://example.com. */
    url?: string;
}

export type CspMode = 'off' | 'report-only' | 'enforce';

export interface ServerConfig {
    /** PORT. Default 3000. */
    port: number;
    /** AUTO_PORT: try the next port when taken. Default on outside production. */
    autoPort: boolean;
    /** PORT_ATTEMPTS. Default 10. */
    portAttempts: number;
    /** TRUST_PROXY: believe X-Forwarded-* headers. Default false. */
    trustProxy: boolean;
    /** TRUSTED_ORIGINS (comma separated): other origins allowed to send writes. */
    trustedOrigins: string[];
    /** WORKERS: processes "tylix start" runs, sharing the port; "auto" is one per CPU core. Default 1. */
    workers: number | 'auto';
    /** MAX_BODY_BYTES. Default 1 MB. */
    maxBodyBytes: number;
    /** BODY_TIMEOUT_MS: how long a request's body may take to arrive; slower ones get a 408. Default 60000. */
    bodyTimeoutMs: number;
    /** KEEP_ALIVE_TIMEOUT_MS: idle keep-alive connections close after this; keep it above your load balancer's idle timeout. Default 65000. */
    keepAliveTimeoutMs: number;
    /** MAX_HEADER_BYTES: request line and headers together; bigger gets a 431. Default 16384. */
    maxHeaderBytes: number;
    /** MAX_IN_FLIGHT: requests answered at the same time per process; more get a 503 with Retry-After. Default 0, no limit. */
    maxInFlight: number;
    /** SHED_LOOP_DELAY_MS: requests get a 503 while the event loop stays this late. Default 1000 in production, 0 (not watched) otherwise. */
    shedLoopDelayMs: number;
    /** SHUTDOWN_DELAY_MS: after SIGTERM, keep accepting requests this long while /ready answers 503. Default 0. */
    shutdownDelayMs: number;
    /** SHUTDOWN_TIMEOUT_MS: after that, how long open requests may take to finish. Default 10000. */
    shutdownTimeoutMs: number;
    csp: {
        /** CSP_MODE. Default report-only in production, off otherwise. */
        mode: CspMode;
        /** CSP_POLICY. Unset: the built-in policy. */
        policy?: string;
        /** CSP_STRICT: how the policy without inline scripts is sent. Default enforce. */
        strict: 'enforce' | 'report' | 'off';
        /** CSP_TRUSTED_TYPES: the browser refuses plain strings as markup and script URLs. Default false. */
        trustedTypes: boolean;
    };
    /** Strict-Transport-Security, sent over HTTPS only. */
    hsts: {
        /** HSTS_INCLUDE_SUBDOMAINS: every subdomain must answer over HTTPS too. Default false. */
        includeSubDomains: boolean;
        /** HSTS_PRELOAD: allow browsers' built-in list (implies includeSubDomains). Default false. */
        preload: boolean;
    };
    /** CROSS_ORIGIN_RESOURCE_POLICY: which sites may load the app's files. Default same-origin. */
    resourcePolicy: 'same-origin' | 'same-site' | 'cross-origin' | 'off';
}

export interface ObservabilityConfig {
    /** LOG_LEVEL. Default info. */
    logLevel: 'debug' | 'info' | 'notice' | 'warn' | 'warning' | 'error' | 'critical' | 'alert' | 'emergency' | 'silent';
    /** LOG_FORMAT. Default json in production, pretty otherwise. */
    logFormat: 'json' | 'pretty';
    /** ACCESS_LOG: one line per request; "api" logs only /api/. Default true in production, "api" otherwise. */
    accessLog: boolean | 'api';
    /** SLOW_REQUEST_MS: slower requests are logged as warnings; 0 turns it off. Default 1000. */
    slowRequestMs: number;
    /** SLOW_QUERY_MS: slower SQL is logged as a warning; 0 turns it off. Default 200. */
    slowQueryMs: number;
    /** METRICS: Prometheus metrics at /metrics. Default false. */
    metrics: boolean;
    /** METRICS_TOKEN: required as a bearer token for /metrics when set. */
    metricsToken?: string;
}

export type LogChannelConfig =
    | { driver: 'stack'; channels: string[]; level?: string }
    | { driver: 'single'; path?: string; level?: string; format?: 'line' | 'json' }
    | { driver: 'daily'; path?: string; days?: number; level?: string; format?: 'line' | 'json' }
    | { driver: 'console'; stream?: 'stdout' | 'stderr'; level?: string }
    | { driver: 'null' }
    | { driver: 'custom'; via: (config: any, context: { baseDir: string; environment: string }) => unknown; level?: string; [key: string]: unknown }
    | { driver: string; level?: string; [key: string]: unknown };

export interface LoggingConfig {
    /** LOG_CHANNEL. Default "stack". */
    default: string;
    /** Named channels; stack, single, daily, console, stderr and null always exist. stack.channels is LOG_STACK (default console,daily); daily.days is LOG_DAILY_DAYS (default 14). */
    channels: Record<string, LogChannelConfig>;
}

export interface StoreConfig {
    /** STORE_DRIVER: where rate limits, the cache and channel messages live. Default database. */
    driver: 'memory' | 'database' | 'redis';
    /** REDIS_URL. Default redis://127.0.0.1:6379. */
    redisUrl: string;
    /** STORE_PREFIX: put in front of every key. Default "<app name>:". */
    prefix: string;
}

export interface ChannelsConfig {
    /** CHANNELS_PORT. Default 6001. */
    port: number;
}

/** Where a setting's value came from. */
export interface SettingSource {
    from: 'default' | 'tylix.config' | 'environment' | string;
    /** The environment variable that sets it. */
    env?: string;
}

export interface TylixConfig {
    /** TYLIX_BACKEND. Which server runs the API. Default 'node'. */
    backend: 'node' | 'rust' | 'go';
    app: AppConfig;
    server: ServerConfig;
    channels: ChannelsConfig;
    observability: ObservabilityConfig;
    logging: LoggingConfig;
    store: StoreConfig;
    /** For app.*, server.*, channels.* and observability.* keys: where each value came from. */
    readonly sources: Record<string, SettingSource>;
    database: DatabaseConfig;
    auth: AuthConfig;
    mail: MailConfig;
    frontend: FrontendConfig;
    [key: string]: unknown;
}

/** What a tylix.config file may contain: every section is optional. */
export interface UserConfig {
    /**
     * Which server runs the API: 'node' (default), 'rust' (the app's
     * server/ crate) or 'go' (its server/ module, a preview). Pages,
     * migrations, the database and auth are shared.
     */
    backend?: 'node' | 'rust' | 'go';
    app?: Partial<Omit<AppConfig, 'production'>>;
    server?: Partial<Omit<ServerConfig, 'csp' | 'hsts'>> & { csp?: Partial<ServerConfig['csp']>; hsts?: Partial<ServerConfig['hsts']> };
    channels?: Partial<ChannelsConfig>;
    observability?: Partial<ObservabilityConfig>;
    logging?: Partial<LoggingConfig>;
    /** Defaults for queued jobs; each job may set its own. QUEUE_TRIES, QUEUE_BACKOFF, QUEUE_TIMEOUT, QUEUE_KEEP_DONE_DAYS, QUEUE_CONCURRENCY override. */
    queue?: {
        tries?: number;
        backoff?: number | number[] | 'exponential' | ((attempt: number) => number);
        maxBackoff?: number;
        timeout?: number;
        /** Finished jobs are deleted after this many days (default 7; 0 keeps them). Failed jobs are kept. */
        keepDoneDays?: number;
        /** Jobs a worker runs at the same time (default 1). tylix queue:work --concurrency overrides. */
        concurrency?: number;
    };
    /** Plugin objects, package names, file paths, or [specifier, options]. Falsy entries are skipped. */
    plugins?: unknown[];
    /** tylix export (static site generation). */
    export?: {
        /** Default dist/static. */
        outDir?: string;
        /**
         * Extra pages to export, e.g. ones with parameters: URLs, a function
         * giving them, or params per route ID or path, which the sitemap
         * uses too: `{ 'posts.$id': async () => [{ id: 1 }] }`.
         */
        paths?:
            | string[]
            | ((info: { pageRoutes: string[]; routes: Array<{ method: string; pattern: string }> }) => string[] | Promise<string[]>)
            | Record<
                  string,
                  | Array<Record<string, string | number> | string | number>
                  | ((info: { route: { id: string; path: string; params: string[] } }) => Array<Record<string, string | number> | string | number> | Promise<Array<Record<string, string | number> | string | number>>)
              >;
        /** Paths (and everything below them) or patterns to leave out. */
        exclude?: Array<string | RegExp>;
        /** Follow links found in pages. Default true. */
        crawl?: boolean;
    };
    /** `tylix build`: warn about pages that load more JavaScript than this many KB, compressed. Default 200; 0 turns it off. */
    build?: { budgetKb?: number };
    /** false: tylix dev doesn't write the typed API client. */
    typedRoutes?: boolean;
    /**
     * .tyx pages. "client": a link to another page of the app swaps the page
     * without a reload; a layout both pages share stays mounted. "document"
     * (the default): every link loads the page. The object form adds
     * `viewTransitions: true`: the swap animates with the View Transitions
     * API (style it with ::view-transition-* CSS). `engine`: "router"
     * (the default since 3.0) is the Tylix router's navigation engine
     * (@tylix/router/native): navigateTo() resolves to a status,
     * `router.block()` guards, focus moves to the new page, and
     * `tylix:navigateerror`. "classic" is the 2.x engine, kept through 3.x
     * so going back is one line. `prefetch`: "viewport" (the default) also
     * fetches pages whose links stay in view, at most 10 per page and none
     * with Save-Data or on 2G; "hover" only the link pointed at.
     */
    navigation?:
      | "client"
      | "document"
      | { mode: "client" | "document"; viewTransitions?: boolean; engine?: "classic" | "router"; prefetch?: "viewport" | "hover" };
    /**
     * .tyx pages: render each page's HTML on the server, so it shows before
     * the scripts run and crawlers see it; the browser then takes over that
     * HTML. Data reaches it through `needs`, `prefetch` and capability
     * `init`, not `onMount`. Rust and Go render through a Node worker.
     */
    ssr?: boolean;
    /** The Tylix router (contract/router). */
    router?: {
        /**
         * Applied on every backend to GET and HEAD requests no API route
         * took, before pages; the query string is kept. `to` is a path on
         * this site ("/posts/:id", params from `from` by name) or a page's
         * route ID ("posts.$id"). `status` is 302 unless given: 301 or 308
         * for a permanent move. `tylix make:redirect` adds one.
         */
        redirects?: Array<{ from: string; to: string; status?: 301 | 302 | 303 | 307 | 308 }>;
        /**
         * Hosted frontends with frontend.router "tylix": a URL no page has
         * answers 404 (the app still shows its _not-found page). Default false.
         */
        strictNotFound?: boolean;
        /**
         * Settings per route, applied by every backend: `cache`
         * (Cache-Control for 2xx GET/HEAD answers, or { server: "30s",
         * stale: "5m" } to keep server-rendered pages), `rateLimit` ("20/m",
         * per client), `bodyLimit` ("20mb", in place of MAX_BODY_BYTES).
         * For each setting the first rule that covers the request wins.
         */
        rules?: Array<{
            path: string | string[];
            methods?: string | string[];
            cache?: string | { server: string | number; stale?: string | number; control?: string };
            rateLimit?: string | { max: number; window: string | number };
            bodyLimit?: string | number;
        }>;
        /** The page routes as a table, in match order (contract/router, "Route table"). */
        routes?: unknown[];
    };
    /**
     * sitemap.xml and robots.txt from the public pages (and export.paths for
     * pages with params). Needs app.url, or `baseUrl`.
     */
    sitemap?: boolean | { baseUrl?: string; exclude?: Array<string | RegExp>; robots?: boolean | string };
    /**
     * .tyx pages: translations in app/lang/<locale>.json, used with t().
     * `default` is the locale others fall back to (default: "en" when there
     * is en.json, else the first file); `locales` limits and orders them
     * (default: every file).
     */
    i18n?: {
        default?: string;
        locales?: string[];
        /**
         * Page URLs carry the locale: `true` for /fr/about (the default
         * locale has no prefix), "all" for /en/about too.
         */
        prefix?: boolean | "all";
    };
    store?: Partial<StoreConfig>;
    database?: Partial<DatabaseConfig>;
    auth?: Partial<AuthConfig> & Record<string, unknown>;
    mail?: Partial<MailConfig>;
    frontend?: Partial<FrontendConfig>;
    [key: string]: unknown;
}

export declare const FRONTEND_DRIVERS: FrontendDriver[];

/** Fills in frontend defaults and validates every field; throws on a mistake. */
export declare function resolveFrontendConfig(frontend?: Partial<FrontendConfig>): FrontendConfig;

/** Types a tylix.config file: export default defineConfig({ ... }) */
export declare function defineConfig<T extends UserConfig>(config: T): T;

export declare function loadConfig(
    cwd?: string,
    language?: 'javascript' | 'typescript'
): Promise<TylixConfig>;