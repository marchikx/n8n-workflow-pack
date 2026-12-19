// The probe: a separate n8n workflow that calls Xero with the run's own "Xero OAuth2 API" credential, so the checks
// use the same token n8n refreshes for workflow 03 and the scripts never hold a Xero token.
// Webhook (Header Auth, key in DPAPI) -> HTTP Request (predefined Xero credential) -> Respond. Called on 127.0.0.1 only;
// the proxy passes Shopify trigger paths alone, so the tunnel cannot reach it.
//   node probe.mjs setup              creates the header-auth credential and the probe workflow, publishes it
//   node probe.mjs check              step 3 checks -> evidence/xero-setup.json (cleaned) and the Settings values -> state.json
//   node probe.mjs get <url> [tenant] one call, prints status and the start of the body
//   node probe.mjs teardown           unpublishes and deletes the probe and its header-auth credential
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadState, updateState, readSecret, writeSecret, deleteSecret } from "./state.mjs";
import { N8N, api } from "./n8n.mjs";
import { sanitize } from "./sanitize.mjs";

const HEADER = "X-Probe-Key";
const XERO_ORIGIN = "https://api.xero.com";

function xeroCredential() {
  const id = loadState().xero?.credentialId;
  if (!id) throw new Error("state.xero.credentialId is not set: the Xero OAuth2 API credential comes first");
  return { id, name: loadState().xero.credentialName };
}

function nodes(path, authCred) {
  return [
    { id: randomUUID(), name: "Probe call", type: "n8n-nodes-base.webhook", typeVersion: 2, position: [0, 0], webhookId: path,
      parameters: { httpMethod: "POST", path, authentication: "headerAuth", responseMode: "responseNode", options: {} },
      credentials: { httpHeaderAuth: authCred } },
    { id: randomUUID(), name: "Xero", type: "n8n-nodes-base.httpRequest", typeVersion: 4.2, position: [220, 0], onError: "continueRegularOutput",
      parameters: {
        // The Xero token goes only to Xero: any other address is swapped for one Xero answers 404.
        method: "={{ $json.body.method }}", url: `={{ String($json.body.url).startsWith('${XERO_ORIGIN}/') ? $json.body.url : '${XERO_ORIGIN}/not-a-xero-url' }}`,
        authentication: "predefinedCredentialType", nodeCredentialType: "xeroOAuth2Api",
        sendHeaders: true, specifyHeaders: "json", jsonHeaders: "={{ JSON.stringify($json.body.headers ?? {}) }}",
        sendBody: "={{ $json.body.body !== undefined }}", contentType: "json", specifyBody: "json", jsonBody: "={{ JSON.stringify($json.body.body ?? {}) }}",
        options: { response: { response: { fullResponse: true, neverError: true, responseFormat: "json" } } } },
      credentials: { xeroOAuth2Api: xeroCredential() } },
    { id: randomUUID(), name: "Answer", type: "n8n-nodes-base.respondToWebhook", typeVersion: 1.1, position: [440, 0],
      parameters: { respondWith: "json", options: {},
        responseBody: "={{ JSON.stringify({ status: $json.statusCode ?? null, headers: $json.headers ?? null, body: $json.body ?? null, error: $json.error ?? null }) }}" } },
  ];
}

export async function setup() {
  const known = loadState().probe;
  if (known?.workflowId) return `probe already set up (${known.workflowId})`;
  const key = randomBytes(24).toString("base64url");
  writeSecret("probe-key", key);
  const auth = await api("POST", "/credentials", { name: "wf03-probe (header auth)", type: "httpHeaderAuth", data: { name: HEADER, value: key } });
  const path = randomUUID();
  const list = nodes(path, { id: auth.id, name: auth.name });
  const connections = { "Probe call": { main: [[{ node: "Xero", type: "main", index: 0 }]] }, Xero: { main: [[{ node: "Answer", type: "main", index: 0 }]] } };
  const wf = await api("POST", "/workflows", { name: "probe (wf03 live)", nodes: list, connections,
    settings: { executionOrder: "v1", saveDataSuccessExecution: "all", saveDataErrorExecution: "all" } });
  await api("POST", `/workflows/${wf.id}/activate`);
  updateState({ probe: { workflowId: wf.id, authCredentialId: auth.id, path, at: new Date().toISOString() } });
  return `probe ${wf.id} published`;
}

/** One Xero call through n8n. Returns { status, headers, body, error } as Xero answered (non-2xx is not thrown). */
export async function xero(method, url, { tenantId, headers = {}, body } = {}) {
  const { path } = loadState().probe ?? {};
  if (!path) throw new Error("no probe: run node probe.mjs setup");
  const h = { Accept: "application/json", ...(tenantId ? { "xero-tenant-id": tenantId } : {}), ...headers };
  const payload = JSON.stringify({ method, url, headers: h, ...(body !== undefined ? { body } : {}) });
  const { status, text } = await post(`/webhook/${path}`, payload);
  if (status !== 200) throw new Error(`probe webhook -> ${status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// A fresh connection per call (agent: false): a pooled keep-alive socket that n8n has just closed gave ECONNRESET once,
// and a probe call must never be retried behind the caller's back (L20 counts every PUT).
function post(p, payload) {
  const u = new URL(p, N8N);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: "POST", agent: false,
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), [HEADER]: readSecret("probe-key") } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (c) => { text += c; }).on("end", () => resolve({ status: res.statusCode, text }));
    });
    req.on("error", reject).end(payload);
  });
}

const API = `${XERO_ORIGIN}/api.xro/2.0`;
// n8n 2.34.4, n8n-nodes-base/dist/credentials/XeroOAuth2Api.credentials.js (granular scopes, no accounting.transactions).
const N8N_XERO_SCOPES = ["offline_access", "accounting.invoices", "accounting.payments", "accounting.banktransactions",
  "accounting.manualjournals", "accounting.attachments", "accounting.settings", "accounting.contacts"];

/** Step 3 checks: the connection, the organisation, the account and tax codes for Settings, and a page of invoices. */
export async function check() {
  const conn = await xero("GET", `${XERO_ORIGIN}/connections`);
  const orgs = (conn.body ?? []).filter((c) => c.tenantType === "ORGANISATION");
  if (conn.status !== 200 || orgs.length !== 1) throw new Error(`connections -> ${conn.status}, ${orgs.length} organisations`);
  const tenantId = orgs[0].tenantId;
  const get = async (p) => { const r = await xero("GET", `${API}${p}`, { tenantId }); return { status: r.status, body: r.body, limits: limits(r.headers) }; };
  const [org, accounts, taxRates, invoices, contacts, creditNotes] = await sequence(
    ["/Organisation", "/Accounts", "/TaxRates", "/Invoices?page=1", "/Contacts?page=1", "/CreditNotes?page=1"], get);
  const o = org.body?.Organisations?.[0] ?? {};
  const revenue = (accounts.body?.Accounts ?? []).filter((a) => a.Class === "REVENUE" && a.Status === "ACTIVE");
  const sales = revenue.find((a) => a.Type === "REVENUE");
  const tax = (taxRates.body?.TaxRates ?? []).find((t) => t.Status === "ACTIVE" && t.CanApplyToRevenue && t.EffectiveRate > 0 && t.TaxType === sales?.TaxType);
  const shopCurrency = loadState().shop?.currency;
  const result = {
    connection: { tenantId, tenantName: orgs[0].tenantName, tenantType: orgs[0].tenantType, createdDateUtc: orgs[0].createdDateUtc },
    status: { connections: conn.status, organisation: org.status, accounts: accounts.status, taxRates: taxRates.status, invoicesPage1: invoices.status, contactsPage1: contacts.status, creditNotesPage1: creditNotes.status },
    organisation: { Name: o.Name, BaseCurrency: o.BaseCurrency, CountryCode: o.CountryCode, Class: o.Class, IsDemoCompany: o.IsDemoCompany, SalesTaxBasis: o.SalesTaxBasis },
    revenueAccounts: revenue.map((a) => ({ Code: a.Code, Name: a.Name, Type: a.Type, TaxType: a.TaxType })),
    settings: { xeroTenantId: tenantId, salesAccountCode: sales?.Code ?? null, shippingAccountCode: sales?.Code ?? null, taxType: tax?.TaxType ?? null, taxRate: tax?.EffectiveRate ?? null },
    currencyMatchesShop: o.BaseCurrency === shopCurrency, shopCurrency,
    counts: { invoices: invoices.body?.Invoices?.length ?? null, contacts: contacts.body?.Contacts?.length ?? null, creditNotes: creditNotes.body?.CreditNotes?.length ?? null },
    limitsAfter: invoices.limits,
    // The consent screen lists what the credential asks for; the owner saw it. The asked list is fixed in n8n's own
    // XeroOAuth2Api credential; the 200s above show which of those Xero actually granted.
    scopes: { askedByN8n: N8N_XERO_SCOPES, statusByScope: { "accounting.settings": org.status, "accounting.invoices": invoices.status, "accounting.contacts": contacts.status } },
  };
  return { result, secretIds: [orgs[0].id, orgs[0].authEventId].filter(Boolean) };
}
const sequence = async (items, fn) => { const out = []; for (const x of items) out.push(await fn(x)); return out; };
const limits = (h = {}) => Object.fromEntries(Object.entries(h).filter(([k]) => /^x-(app)?(min|day)limit-remaining$/i.test(k)));

export async function teardown() {
  const p = loadState().probe;
  if (!p) return "no probe";
  await api("POST", `/workflows/${p.workflowId}/deactivate`).catch(() => {});
  await api("DELETE", `/workflows/${p.workflowId}`);
  await api("DELETE", `/credentials/${p.authCredentialId}`);
  deleteSecret("probe-key");
  updateState((s) => { const { probe, ...rest } = s; return rest; });
  return "probe deleted";
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [cmd, url, tenantId] = process.argv.slice(2);
  if (cmd === "setup") console.log(await setup());
  else if (cmd === "teardown") console.log(await teardown());
  else if (cmd === "check") {
    const { result, secretIds } = await check();
    const s = loadState();
    const ctx = { shopDomain: s.shop.domain, shopName: s.shop.name, tunnelHost: new URL(s.tunnelUrl).host, tenantId: result.connection.tenantId, emails: [readSecret("owner-email")], extra: secretIds };
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "evidence", "xero-setup.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(sanitize({ step: "3-xero", at: new Date().toISOString(), ...result }, ctx), null, 2) + "\n");
    updateState((cur) => ({ ...cur, xero: { ...cur.xero, tenantId: result.connection.tenantId, settings: result.settings, checkedAt: new Date().toISOString() } }));
    console.log(JSON.stringify({ status: result.status, settings: { ...result.settings, xeroTenantId: "(in state.json)" }, currency: [result.organisation.BaseCurrency, result.shopCurrency], limitsAfter: result.limitsAfter }));
  }
  else if (cmd === "get" && url) {
    const r = await xero("GET", url, { tenantId });
    console.log(r.status, r.error ? JSON.stringify(r.error).slice(0, 400) : JSON.stringify(r.body).slice(0, 600));
  } else console.log("usage: node probe.mjs setup | get <url> [tenantId] | teardown");
}
