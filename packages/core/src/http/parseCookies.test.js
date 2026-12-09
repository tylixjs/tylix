import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCookies } from "./parseCookies.js";

const req = (cookie) => ({ headers: cookie === undefined ? {} : { cookie } });

test("returns an empty object without a Cookie header", () => {
  assert.deepEqual(parseCookies(req()), {});
  assert.deepEqual(parseCookies(req("")), {});
});

test("parses pairs, trims and decodes; the last value of a name wins", () => {
  assert.deepEqual(parseCookies(req("theme=dark; flag; =x;  name = a%20b ; theme=light")), {
    theme: "light",
    name: "a b",
  });
});

test("keeps a value that isn't valid percent-encoding as sent", () => {
  assert.deepEqual(parseCookies(req("bad=%E0%A4%A; ok=%41")), { bad: "%E0%A4%A", ok: "A" });
});
