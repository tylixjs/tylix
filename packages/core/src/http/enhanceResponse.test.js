import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { enhanceResponse } from "./enhanceResponse.js";

function createMockResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(key, value) {
      this.headers[key] = value;
    },
    end(data) {
      this.body = data;
    },
  };
}

test("status() sets statusCode and returns res for chaining", () => {
  const res = enhanceResponse(createMockResponse());
  const result = res.status(404);
  assert.equal(res.statusCode, 404);
  assert.equal(result, res);
});

test("json() sets content-type and serializes body", () => {
  const res = enhanceResponse(createMockResponse());
  res.json({ hello: "world" });
  assert.equal(res.headers["Content-Type"], "application/json");
  assert.equal(res.body, JSON.stringify({ hello: "world" }));
});

test("status().json() chains correctly", () => {
  const res = enhanceResponse(createMockResponse());
  res.status(201).json({ id: 1 });
  assert.equal(res.statusCode, 201);
  assert.equal(res.body, JSON.stringify({ id: 1 }));
});

test("send() with no args ends the response with no body", () => {
  const res = enhanceResponse(createMockResponse());
  res.status(204).send();
  assert.equal(res.statusCode, 204);
  assert.equal(res.body, undefined);
});

test("download() sends bytes with a filename and inferred type", async () => {
  const res = enhanceResponse(createMockResponse());
  await res.download(Buffer.from("%PDF"), "Rapport été.pdf");
  assert.equal(res.headers["Content-Type"], "application/pdf");
  assert.equal(res.headers["Content-Length"], 4);
  assert.equal(
    res.headers["Content-Disposition"],
    "attachment; filename=\"Rapport _t_.pdf\"; filename*=UTF-8''Rapport%20%C3%A9t%C3%A9.pdf",
  );
  assert.equal(res.body.toString(), "%PDF");
});

test("download() renders documents with toBuffer() and can show inline", async () => {
  const res = enhanceResponse(createMockResponse());
  const doc = { toBuffer: async () => new Uint8Array([1, 2, 3]) };
  await res.download(doc, "orders.xlsx", { inline: true });
  assert.equal(res.headers["Content-Type"], "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  assert.match(res.headers["Content-Disposition"], /^inline; filename="orders.xlsx"/);
  assert.deepEqual([...res.body], [1, 2, 3]);
});

test("download() streams an async iterable without a length", async () => {
  let closed = false;
  async function* pieces() {
    try {
      yield "one,";
      yield new TextEncoder().encode("two");
    } finally {
      closed = true;
    }
  }
  const server = http.createServer(async (req, res) => {
    enhanceResponse(res);
    if (req.url === "/fails") {
      const failing = (async function* () {
        throw new Error("no such table");
      })();
      await res.download(failing, "x.csv").catch((error) => res.status(500).json({ error: error.message }));
      return;
    }
    if (req.url === "/web") return void (await res.download(new Blob(["web"]).stream(), "x.txt"));
    await res.download(pieces(), "rows.csv");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const ok = await fetch(`${base}/`);
    assert.equal(ok.headers.get("content-length"), null);
    assert.equal(ok.headers.get("content-type"), "text/csv; charset=utf-8");
    assert.equal(await ok.text(), "one,two");
    assert.equal(closed, true);

    const head = await fetch(`${base}/`, { method: "HEAD" });
    assert.match(head.headers.get("content-disposition"), /rows\.csv/);
    assert.equal(await (await fetch(`${base}/web`)).text(), "web");

    // A stream that fails at once can still be answered with an error.
    const failed = await fetch(`${base}/fails`);
    assert.equal(failed.status, 500);
    assert.equal(failed.headers.get("content-disposition"), null);
    assert.deepEqual(await failed.json(), { error: "no such table" });
  } finally {
    server.close();
  }
});

test("download() ends its source when the visitor leaves", async () => {
  let ended;
  const over = new Promise((resolve) => (ended = resolve));
  async function* endless() {
    try {
      for (;;) yield Buffer.alloc(64 * 1024);
    } finally {
      ended(true);
    }
  }
  const server = http.createServer((req, res) => void enhanceResponse(res).download(endless(), "big.bin"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const controller = new AbortController();
  const res = await fetch(`http://127.0.0.1:${server.address().port}/`, { signal: controller.signal });
  await res.body.getReader().read();
  controller.abort();
  assert.equal(await over, true);
  server.close();
});
