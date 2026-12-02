import { test } from "node:test";
import assert from "node:assert/strict";
import { Router } from "../router/Router.js";
import { Server } from "./Server.js";
import { HttpError, abort, describeStatus, isHttpError } from "./HttpError.js";

const quiet = { error() {}, warn() {}, info() {}, child() { return quiet; } };

async function serve(router, options = {}) {
  const server = new Server(router, { logger: quiet, accessLog: false, ...options });
  const httpServer = server.listen(0);
  await new Promise((r) => httpServer.once("listening", r));
  const { port } = httpServer.address();
  return { url: `http://localhost:${port}`, close: () => httpServer.close() };
}

test("abort() throws an HttpError with the status", () => {
  assert.throws(() => abort(403, "nope"), (err) => isHttpError(err) && err.status === 403 && err.message === "nope");
  assert.equal(new HttpError(999).status, 500, "out-of-range statuses become 500");
  assert.equal(new HttpError(404).expose, true);
  assert.equal(new HttpError(503).expose, false);
});

test("describeStatus falls back to the status family", () => {
  assert.equal(describeStatus(404).title, "Page not found");
  assert.equal(describeStatus(418).title, "Bad request");
  assert.equal(describeStatus(599).title, "Something went wrong");
  assert.equal(describeStatus(403, "Owners only").message, "Owners only");
});

test("an HttpError answers API calls with its status and message", async () => {
  const router = new Router();
  router.get("/api/x", () => abort(403, "Owners only"));
  router.get("/api/y", () => abort(500, "db password is hunter2"));
  const app = await serve(router);
  try {
    const x = await fetch(`${app.url}/api/x`);
    assert.equal(x.status, 403);
    assert.deepEqual(await x.json(), { error: "Owners only" });

    // A 5xx message is not exposed unless asked for.
    const y = await fetch(`${app.url}/api/y`);
    assert.equal(y.status, 500);
    assert.deepEqual(await y.json(), { error: "Something went wrong" });
  } finally {
    app.close();
  }
});

test("browser errors use the errorPage hook, with headers and props", async () => {
  const router = new Router();
  router.get("/maint", () => abort(503, undefined, { headers: { "Retry-After": "60" } }));
  router.get("/crash", () => {
    throw new Error("internal detail");
  });
  const calls = [];
  const app = await serve(router, {
    debug: false,
    errorPage: async (req, status, info) => {
      calls.push({ status, info });
      return `<p>custom ${status}</p>`;
    },
  });
  try {
    const html = { headers: { Accept: "text/html" } };
    const maint = await fetch(`${app.url}/maint`, html);
    assert.equal(maint.status, 503);
    assert.equal(maint.headers.get("retry-after"), "60");
    assert.equal(await maint.text(), "<p>custom 503</p>");

    const crash = await fetch(`${app.url}/crash`, html);
    assert.equal(crash.status, 500);
    assert.equal(await crash.text(), "<p>custom 500</p>");

    const missing = await fetch(`${app.url}/nope?x=1`, html);
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), "<p>custom 404</p>");

    assert.equal(calls[1].info.requestId.length > 0, true, "5xx pages get the request id");
    assert.equal(calls[2].info.path, "/nope", "the path has no query string");
    assert.equal(calls[1].info.message.includes("internal detail"), false);
  } finally {
    app.close();
  }
});

test("a failing or empty errorPage falls back to the built-in page", async () => {
  const router = new Router();
  router.get("/a", () => abort(403));
  router.get("/b", () => abort(404));
  let n = 0;
  const app = await serve(router, {
    errorPage: async () => {
      n++;
      if (n === 1) throw new Error("broken error page");
      return null;
    },
  });
  try {
    const html = { headers: { Accept: "text/html" } };
    const a = await fetch(`${app.url}/a`, html);
    assert.equal(a.status, 403);
    assert.match(await a.text(), /Access denied/);
    const b = await fetch(`${app.url}/b`, html);
    assert.equal(b.status, 404);
    assert.match(await b.text(), /Page not found/);
  } finally {
    app.close();
  }
});

test("abort(503) still renders its page with APP_DEBUG on; crashes get the debug page", async () => {
  const router = new Router();
  router.get("/maint", () => abort(503));
  router.get("/crash", () => {
    throw new Error("boom");
  });
  const app = await serve(router, { debug: true, errorPage: async (_req, s) => `custom ${s}` });
  try {
    const html = { headers: { Accept: "text/html" } };
    assert.equal(await (await fetch(`${app.url}/maint`, html)).text(), "custom 503");
    assert.match(await (await fetch(`${app.url}/crash`, html)).text(), /boom/);
  } finally {
    app.close();
  }
});
