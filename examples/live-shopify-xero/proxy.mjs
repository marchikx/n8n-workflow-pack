// The only thing the public tunnel reaches. Lets through exactly one kind of request: a Shopify webhook
// (POST, an exact trigger path of the published workflow, an X-Shopify-Hmac-Sha256 header, a body up to 1 MB).
// Everything else - the n8n editor, /rest/login, the probe workflow, other methods - gets 404 and never reaches n8n.
// Each request let through is written to rawDir: raw body bytes, headers, n8n's status and how long n8n took.
//
//   node proxy.mjs --listen 5692 --upstream http://127.0.0.1:5690 --state <folder with paths.json, control.json, raw/>
//
// paths.json   {"paths": ["/webhook/<webhookId>/webhook", ...]}  written from GET /api/v1/workflows/{id}; re-read per request
// control.json {"dropMarker": "wf03-drop", "dropOrderIds": []}   optional; a matching order is answered 200 and not forwarded
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

export const MAX_BODY = 1024 * 1024;
const HOP = new Set(["host", "connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "te", "trailer"]);

const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return fallback; } };

function notFound(res) {
  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
}

// Reads at most MAX_BODY bytes; resolves null when the body is larger (the rest is not read).
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > max) { req.pause(); resolve(null); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// An order this run wants Shopify to believe was delivered (L3): marked in its note/tags, or listed by id.
function isDropped(raw, control) {
  if (!control.dropMarker && !(control.dropOrderIds ?? []).length) return false;
  let body;
  try { body = JSON.parse(raw.toString("utf8")); } catch { return false; }
  const ids = (control.dropOrderIds ?? []).map(String);
  const marker = control.dropMarker;
  if (ids.includes(String(body.id)) || ids.includes(String(body.order_id))) return true;
  return !!marker && [body.note, body.tags].some((v) => typeof v === "string" && v.includes(marker));
}

function forward(upstream, req, raw) {
  const u = new URL(req.url, upstream);
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP.has(k)));
  headers["content-length"] = String(raw.length);
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const up = http.request(u, { method: "POST", headers }, (r) => {
      const chunks = [];
      r.on("data", (c) => chunks.push(c));
      r.on("end", () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks), ms: Number(process.hrtime.bigint() - started) / 1e6 }));
    });
    up.on("error", (e) => resolve({ status: 502, headers: {}, body: Buffer.from("upstream error"), ms: Number(process.hrtime.bigint() - started) / 1e6, error: e.code ?? e.message }));
    up.end(raw);
  });
}

function record(rawDir, req, raw, result) {
  const at = new Date();
  const id = req.headers["x-shopify-webhook-id"] ?? "no-id";
  const file = path.join(rawDir, `${at.toISOString().replace(/[:.]/g, "-")}-${String(id).replace(/[^A-Za-z0-9-]/g, "")}.json`);
  fs.mkdirSync(rawDir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    at: at.toISOString(), path: req.url, headers: req.headers, bodyB64: raw.toString("base64"),
    bodySha256: createHash("sha256").update(raw).digest("hex"), ...result,
  }));
  return file;
}

/** Creates the proxy server (not listening yet). */
export function createProxy({ upstream, stateDir, rawDir = path.join(stateDir, "raw"), log = () => {} }) {
  const pathsFile = path.join(stateDir, "paths.json");
  const controlFile = path.join(stateDir, "control.json");
  return http.createServer(async (req, res) => {
    try {
      const allowed = new Set(readJson(pathsFile, { paths: [] }).paths ?? []);
      const ok = req.method === "POST" && allowed.has(req.url) && typeof req.headers["x-shopify-hmac-sha256"] === "string";
      if (!ok) { log({ pass: false, method: req.method, path: String(req.url).slice(0, 120) }); notFound(res); return; }
      const raw = await readBody(req, MAX_BODY);
      if (raw === null) { log({ pass: false, method: req.method, path: req.url, reason: "body over 1 MB" }); notFound(res); req.destroy(); return; }
      if (isDropped(raw, readJson(controlFile, {}))) {
        record(rawDir, req, raw, { dropped: true, upstreamStatus: null, latencyMs: null });
        log({ pass: true, dropped: true, path: req.url, topic: req.headers["x-shopify-topic"] });
        res.writeHead(200, { "content-type": "text/plain" }); res.end("ok");
        return;
      }
      const r = await forward(upstream, req, raw);
      record(rawDir, req, raw, { dropped: false, upstreamStatus: r.status, latencyMs: Math.round(r.ms), upstreamBody: r.body.toString("utf8").slice(0, 500), upstreamError: r.error });
      log({ pass: true, path: req.url, topic: req.headers["x-shopify-topic"], status: r.status, ms: Math.round(r.ms) });
      res.writeHead(r.status, { "content-type": r.headers["content-type"] ?? "text/plain" });
      res.end(r.body);
    } catch (e) {
      log({ error: String(e?.message ?? e) });
      if (!res.headersSent) { res.writeHead(502); res.end("proxy error"); }
    }
  });
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const stateDir = arg("state", process.env.WF03_STATE);
  if (!stateDir) throw new Error("--state <folder> is required");
  const port = Number(arg("listen", "5692"));
  const logFile = path.join(stateDir, "logs", "proxy.log");
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const log = (e) => fs.appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ...e }) + "\n");
  createProxy({ upstream: arg("upstream", "http://127.0.0.1:5690"), stateDir, log }).listen(port, "127.0.0.1", () => log({ listening: `127.0.0.1:${port}` }));
}
