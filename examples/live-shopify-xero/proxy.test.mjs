// node --test examples/live-shopify-xero/proxy.test.mjs
// A fake n8n behind the proxy records what reaches it; the proxy must let through only Shopify webhooks on the trigger paths.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProxy, MAX_BODY } from "./proxy.mjs";

const TRIGGER = "/webhook/b3000000-0000-4000-8000-000000000001/webhook";
const PROBE = "/webhook/wf03-probe";
const state = fs.mkdtempSync(path.join(os.tmpdir(), "wf03-proxy-test-"));
const reached = [];
let upstream, proxy, base;

const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
const send = async (p, { method = "POST", headers = {}, body = '{"id":1}' } = {}) => {
  const r = await fetch(base + p, { method, headers: { "content-type": "application/json", ...headers }, body: method === "GET" ? undefined : body });
  return { status: r.status, text: await r.text() };
};
const shopify = { "x-shopify-hmac-sha256": "c2lnbmF0dXJl", "x-shopify-topic": "orders/create", "x-shopify-webhook-id": "wh-1", "x-shopify-api-version": "2026-10", "x-shopify-shop-domain": "example-shop.myshopify.com" };

before(async () => {
  upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => { reached.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.writeHead(200, { "content-type": "application/json" }); res.end('{"message":"Workflow was started"}'); });
  });
  const upPort = await listen(upstream);
  fs.writeFileSync(path.join(state, "paths.json"), JSON.stringify({ paths: [TRIGGER] }));
  proxy = createProxy({ upstream: `http://127.0.0.1:${upPort}`, stateDir: state });
  base = `http://127.0.0.1:${await listen(proxy)}`;
});
after(() => { proxy.close(); upstream.close(); fs.rmSync(state, { recursive: true, force: true }); });

test("n8n login, the probe and the editor are not reachable", async () => {
  const n = reached.length;
  assert.equal((await send("/rest/login", { headers: shopify })).status, 404);
  assert.equal((await send(PROBE, { headers: { ...shopify, "x-probe-key": "k" } })).status, 404);
  assert.equal((await send("/", { method: "GET" })).status, 404);
  assert.equal((await send("/api/v1/workflows", { method: "GET", headers: shopify })).status, 404);
  assert.equal(reached.length, n);
});

test("a trigger path without the Shopify signature header gets 404", async () => {
  const n = reached.length;
  const { "x-shopify-hmac-sha256": _, ...noHmac } = shopify;
  assert.equal((await send(TRIGGER, { headers: noHmac })).status, 404);
  assert.equal(reached.length, n);
});

test("GET on a trigger path and a path with a query get 404", async () => {
  const n = reached.length;
  assert.equal((await send(TRIGGER, { method: "GET", headers: shopify })).status, 404);
  assert.equal((await send(TRIGGER + "?x=1", { headers: shopify })).status, 404);
  assert.equal(reached.length, n);
});

test("a body over 1 MB gets 404 and is not forwarded", async () => {
  const n = reached.length;
  const big = JSON.stringify({ pad: "x".repeat(MAX_BODY) });
  const r = await send(TRIGGER, { headers: shopify, body: big }).catch((e) => ({ status: 404, err: e.message }));
  assert.equal(r.status, 404);
  assert.equal(reached.length, n);
});

test("a Shopify webhook is forwarded byte for byte with its headers, and recorded", async () => {
  const body = '{"id": 6123, "name":"#1001",  "note":"wf03-L1"}';
  const r = await send(TRIGGER, { headers: shopify, body });
  assert.equal(r.status, 200);
  const got = reached.at(-1);
  assert.equal(got.url, TRIGGER);
  assert.equal(got.body.toString("utf8"), body);
  assert.equal(got.headers["x-shopify-hmac-sha256"], shopify["x-shopify-hmac-sha256"]);
  assert.equal(got.headers["x-shopify-shop-domain"], shopify["x-shopify-shop-domain"]);
  const files = fs.readdirSync(path.join(state, "raw"));
  const rec = JSON.parse(fs.readFileSync(path.join(state, "raw", files.at(-1)), "utf8"));
  assert.equal(Buffer.from(rec.bodyB64, "base64").toString("utf8"), body);
  assert.equal(rec.upstreamStatus, 200);
  assert.equal(typeof rec.latencyMs, "number");
  assert.equal(rec.headers["x-shopify-topic"], "orders/create");
});

test("an order marked for dropping is answered 200 and not forwarded", async () => {
  fs.writeFileSync(path.join(state, "control.json"), JSON.stringify({ dropMarker: "wf03-drop", dropOrderIds: ["777"] }));
  const n = reached.length;
  assert.equal((await send(TRIGGER, { headers: shopify, body: '{"id":5,"note":"wf03-L3 wf03-drop"}' })).status, 200);
  assert.equal((await send(TRIGGER, { headers: { ...shopify, "x-shopify-topic": "refunds/create" }, body: '{"id":9,"order_id":777}' })).status, 200);
  assert.equal(reached.length, n);
  assert.equal((await send(TRIGGER, { headers: shopify, body: '{"id":6,"note":"wf03-L1"}' })).status, 200);
  assert.equal(reached.length, n + 1);
  fs.rmSync(path.join(state, "control.json"));
});

test("paths.json is re-read: a new trigger path works without a restart", async () => {
  const NEW = "/webhook/b3000000-0000-4000-8000-000000000009/webhook";
  assert.equal((await send(NEW, { headers: shopify })).status, 404);
  fs.writeFileSync(path.join(state, "paths.json"), JSON.stringify({ paths: [TRIGGER, NEW] }));
  assert.equal((await send(NEW, { headers: shopify })).status, 200);
});
