// Local stand-in for the parts of the Google Sheets, Drive, Gmail, HubSpot and Xero APIs the workflows call.
// Same paths and response shapes as the real APIs; every call is recorded so the test can check what happened.
import { createServer } from "node:http";

export function createMock() {
  const s = {
    calls: [], urls: [], sheets: {}, files: {}, mails: [], contacts: [], notes: [], invoices: [], idem: {}, actions: [],
    fail: { sheetsAppend: 0, sheetsRead: 0, uploadNamesWith: "", hubspot: false, hubspotConflictOnce: false, xero: false, xeroReject: false, phoneIndex400: false, action: false, actionDelayMs: 0 },
    nextId: 1,
  };
  const reset = () => {
    Object.assign(s, { calls: [], urls: [], sheets: {}, files: {}, mails: [], contacts: [], notes: [], invoices: [], idem: {}, actions: [], nextId: 1 });
    s.fail = { sheetsAppend: 0, sheetsRead: 0, uploadNamesWith: "", hubspot: false, hubspotConflictOnce: false, xero: false, xeroReject: false, phoneIndex400: false, action: false, actionDelayMs: 0 };
  };
  const count = (re) => s.calls.filter((c) => re.test(c)).length;
  const tab = (name) => (s.sheets[name] ??= []);

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const u = new URL(req.url, "http://x");
      const p = decodeURIComponent(u.pathname);
      s.calls.push(`${req.method} ${p}`);
      s.urls.push(`${req.method} ${req.url}`);
      const json = (code, obj) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(obj));
      let body = {};
      try { if (raw.length && String(req.headers["content-type"]).includes("json")) body = JSON.parse(raw.toString("utf8")); } catch {}

      // ---- Google Sheets ----
      let m = p.match(/^\/v4\/spreadsheets\/([^/]+)\/values\/(.+?)(:append)?$/);
      if (m) {
        const tabName = m[2].split("!")[0].replace(/^'(.*)'$/, "$1").replace(/''/g, "'");
        if (m[3]) {
          if (s.fail.sheetsAppend > 0 && tabName !== "Errors") { s.fail.sheetsAppend--; return json(500, { error: { code: 500, message: "Internal error encountered.", status: "INTERNAL" } }); }
          tab(tabName).push(...(body.values ?? []));
          return json(200, { spreadsheetId: m[1], updates: { updatedRange: `${tabName}!A${tab(tabName).length}`, updatedRows: (body.values ?? []).length } });
        }
        if (s.fail.sheetsRead > 0) { s.fail.sheetsRead--; return json(503, { error: { code: 503, message: "The service is currently unavailable.", status: "UNAVAILABLE" } }); }
        return json(200, { range: m[2], majorDimension: "ROWS", values: tab(tabName).map((r) => [r[0]]) });
      }
      // ---- Google Drive ----
      if (req.method === "POST" && p === "/drive/v3/files") {
        // Real Drive: a file has exactly one parent; more than one is refused.
        if ((body.parents ?? []).length > 1) return json(403, { error: { code: 403, message: "Increasing the number of parents is not allowed." } });
        const id = `file${s.nextId++}`;
        s.files[id] = { id, bytes: 0, content: "", name: body.name ?? "Untitled", parents: [...(body.parents ?? [])] };
        return json(200, { id, name: s.files[id].name, webViewLink: `https://drive.google.com/file/d/${id}/view` });
      }
      m = p.match(/^\/upload\/drive\/v3\/files\/(.+)$/);
      if (m && req.method === "PATCH") {
        const f = s.files[m[1]];
        if (!f) return json(404, { error: { code: 404, message: `File not found: ${m[1]}.` } });
        const text = raw.toString("utf8");
        if (s.fail.uploadNamesWith && text.includes(s.fail.uploadNamesWith)) return json(500, { error: { code: 500, message: "Backend Error" } });
        Object.assign(f, { bytes: raw.length, content: text.slice(0, 60), mime: req.headers["content-type"] });
        return json(200, { id: f.id, name: f.name });
      }
      // ---- Gmail send ----
      if (req.method === "POST" && p === "/gmail/v1/users/me/messages/send") {
        const mime = Buffer.from(String(body.raw ?? "").replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
        const subjB64 = /Subject: =\?UTF-8\?B\?([^?]+)\?=/.exec(mime)?.[1];
        s.mails.push({ to: /To: (.*)/.exec(mime)?.[1]?.trim(), subject: subjB64 ? Buffer.from(subjB64, "base64").toString("utf8") : "", body: mime.split("\r\n\r\n").slice(1).join("\n") });
        return json(200, { id: `msg${s.nextId++}`, labelIds: ["SENT"] });
      }
      // ---- HubSpot ----
      if (p.startsWith("/crm/v3/")) {
        if (s.fail.hubspot) return json(503, { status: "error", message: "Service Unavailable" });
        if (req.method === "POST" && p === "/crm/v3/objects/contacts/search") {
          if (s.fail.phoneIndex400 && JSON.stringify(body).includes("hs_searchable_calculated_phone_number")) return json(400, { status: "error", message: "There was a problem with the request.", category: "VALIDATION_ERROR" });
          // hs_searchable_calculated_phone_number: HubSpot's digits-only phone index without the country code (approximated as the last 10 digits).
          const prop = (c, k) => (k === "hs_searchable_calculated_phone_number" ? String(c.properties.phone ?? "").replace(/\D/g, "").slice(-10) : String(c.properties[k] ?? ""));
          const hits = s.contacts.filter((c) => (body.filterGroups ?? []).some((g) => g.filters.every((f) => f.operator === "EQ" && prop(c, f.propertyName) === String(f.value))));
          return json(200, { total: hits.length, results: hits.map((c) => ({ id: c.id, properties: { ...c.properties } })) });
        }
        if (req.method === "POST" && p === "/crm/v3/objects/contacts") {
          const email = body.properties?.email;
          const dup = email && s.contacts.find((c) => c.properties.email === email);
          if (s.fail.hubspotConflictOnce && dup) { s.fail.hubspotConflictOnce = false; return json(409, { status: "error", message: `Contact already exists. Existing ID: ${dup.id}`, category: "CONFLICT" }); }
          if (dup) return json(409, { status: "error", message: `Contact already exists. Existing ID: ${dup.id}`, category: "CONFLICT" });
          const c = { id: String(1000 + s.nextId++), properties: { ...body.properties } };
          s.contacts.push(c);
          return json(201, { id: c.id, properties: c.properties });
        }
        m = p.match(/^\/crm\/v3\/objects\/contacts\/(\d+)$/);
        if (m) {
          const c = s.contacts.find((x) => x.id === m[1]);
          if (!c) return json(404, { status: "error", message: "resource not found" });
          if (req.method === "PATCH") Object.assign(c.properties, body.properties ?? {});
          return json(200, { id: c.id, properties: { ...c.properties } });
        }
        if (req.method === "POST" && p === "/crm/v3/objects/notes") {
          const n = { id: String(5000 + s.nextId++), body: body.properties?.hs_note_body, contact: body.associations?.[0]?.to?.id };
          s.notes.push(n);
          return json(201, { id: n.id });
        }
      }
      // ---- Xero ----
      if (p === "/api.xro/2.0/Invoices") {
        if (s.fail.xero) return json(503, { Title: "Service Unavailable" });
        if (!req.headers["xero-tenant-id"]) return json(403, { Title: "Forbidden", Detail: "xero-tenant-id header missing" });
        if (req.method === "GET") {
          const ref = /Reference=="(.*)"/.exec(u.searchParams.get("where") ?? "")?.[1];
          return json(200, { Invoices: s.invoices.filter((i) => i.Reference === ref) });
        }
        if (req.method === "PUT") {
          // Real Xero answer when an account code does not exist in the organisation.
          if (s.fail.xeroReject) return json(400, { ErrorNumber: 10, Type: "ValidationException", Message: "A validation exception occurred", Elements: [{ ValidationErrors: [{ Message: "Account code '200' is not a valid code for this document." }] }] });
          const key = req.headers["idempotency-key"];
          if (key && s.idem[key]) return json(200, s.idem[key]);
          const inv = body.Invoices[0];
          const r2 = (n) => Math.round(n * 100) / 100;
          const lines = inv.LineItems.map((l) => ({ ...l, LineAmount: r2(l.Quantity * l.UnitAmount - (l.DiscountAmount ?? 0)) }));
          const lineSum = r2(lines.reduce((a, l) => a + l.LineAmount, 0)), tax = r2(lines.reduce((a, l) => a + (l.TaxAmount ?? 0), 0));
          const Total = inv.LineAmountTypes === "Inclusive" ? lineSum : r2(lineSum + tax);
          const saved = { ...inv, LineItems: lines, InvoiceID: `inv-${s.nextId++}`, InvoiceNumber: `INV-${String(s.invoices.length + 1).padStart(4, "0")}`, SubTotal: r2(Total - tax), TotalTax: tax, Total };
          s.invoices.push(saved);
          const resp = { Status: "OK", Invoices: [saved] };
          if (key) s.idem[key] = resp;
          return json(200, resp);
        }
      }
      // ---- the one action of workflow 04 (a naive receiver: it does NOT de-duplicate, like most CRMs and messaging APIs) ----
      if (req.method === "POST" && p === "/action") {
        if (s.fail.action) return json(503, { error: "Service Unavailable" });
        const done = () => { s.actions.push({ key: req.headers["idempotency-key"], body }); json(200, { ok: true, n: s.actions.length }); };
        return s.fail.actionDelayMs ? setTimeout(done, s.fail.actionDelayMs) : done();
      }
      json(404, { error: `mock: no route for ${req.method} ${p}` });
    });
  });
  return { state: s, reset, count, listen: (port) => new Promise((r) => server.listen(port, "127.0.0.1", r)), close: () => server.close() };
}
