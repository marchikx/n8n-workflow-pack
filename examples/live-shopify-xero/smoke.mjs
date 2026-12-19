// Step 2 smoke test: does the stock n8n Shopify trigger register and receive webhooks on a real store today?
//   node smoke.mjs setup        reader credential + a 3-trigger workflow, published; checks the subscriptions
//   node smoke.mjs order <n>    one test order through wf03-driver; waits for its orders/create delivery
//   node smoke.mjs compare      fields that delivery 1 (reader, level 1) lacks and delivery 2 (level 2) has
//   node smoke.mjs teardown     unpublishes; the reader's subscriptions to the tunnel must drop to 0
// Results go, cleaned by sanitize.mjs, to evidence/smoke.json. Tokens stay in memory.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { STATE_DIR, loadState, updateState, readSecret } from "./state.mjs";
import { api, writeProxyPaths } from "./n8n.mjs";
import { clientCredentialsToken, gql, rest, subscriptions, shopDomain } from "./shopify.mjs";
import { sanitize } from "./sanitize.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EVIDENCE = path.join(HERE, "evidence", "smoke.json");
const TOPICS = ["orders/create", "orders/updated", "refunds/create"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ctx() {
  const s = loadState();
  return { shopDomain: s.shop.domain, shopName: s.shop.name, tunnelHost: new URL(s.tunnelUrl).host, emails: [readSecret("owner-email")] };
}
function note(step, data) {
  const all = fs.existsSync(EVIDENCE) ? JSON.parse(fs.readFileSync(EVIDENCE, "utf8")) : [];
  all.push(sanitize({ step, at: new Date().toISOString(), ...data }, ctx()));
  fs.mkdirSync(path.dirname(EVIDENCE), { recursive: true });
  fs.writeFileSync(EVIDENCE, JSON.stringify(all, null, 2) + "\n");
}
const tunnelSubs = async (token) => (await subscriptions(token)).filter((x) => x.uri?.includes(new URL(loadState().tunnelUrl).host));

// A credential with a fresh reader token, and the 3-trigger workflow (made once, reused on a retry).
async function prepare(reader) {
  const data = { shopSubdomain: shopDomain().replace(/\.myshopify\.com$/, ""), accessToken: reader.access_token, appSecretKey: readSecret("reader-secret") };
  const known = loadState().smoke;
  if (known?.workflowId) {
    await api("PATCH", `/credentials/${known.credentialId}`, { name: "wf03-reader (smoke)", type: "shopifyAccessTokenApi", data });
    return { id: known.workflowId };
  }
  const cred = await api("POST", "/credentials", { name: "wf03-reader (smoke)", type: "shopifyAccessTokenApi", data });
  const nodes = TOPICS.map((topic, i) => ({ id: randomUUID(), name: `Smoke: ${topic}`, type: "n8n-nodes-base.shopifyTrigger", typeVersion: 1,
    position: [0, i * 200], webhookId: randomUUID(), parameters: { authentication: "accessToken", topic },
    credentials: { shopifyAccessTokenApi: { id: cred.id, name: cred.name } } }));
  const wf = await api("POST", "/workflows", { name: "smoke (wf03 live)", nodes, connections: {},
    settings: { executionOrder: "v1", saveDataSuccessExecution: "all", saveDataErrorExecution: "all" } });
  updateState({ smoke: { workflowId: wf.id, credentialId: cred.id, webhookIds: nodes.map((n) => n.webhookId), at: new Date().toISOString() } });
  return wf;
}

async function setup() {
  const reader = await clientCredentialsToken("reader");
  const wf = await prepare(reader);
  let published;
  try { published = await api("POST", `/workflows/${wf.id}/activate`); } catch (e) { note("publish-failed", { error: e.message }); throw e; }
  const paths = await writeProxyPaths([wf.id]);
  const subs = await tunnelSubs(reader.access_token);
  const old = await rest(reader.access_token, "GET", "2024-07/webhooks.json");
  note("setup", { token: { expires_in: reader.expires_in, scope: reader.scope }, published: published?.active ?? null, proxyPaths: paths.length,
    subscriptions: subs.map((x) => ({ topic: x.topic, apiVersion: x.apiVersion?.handle, uri: x.uri, format: x.format })),
    rest202407: { status: old.status, servedVersion: old.headers["x-shopify-api-version"] ?? null, webhooks: safeCount(old.body) } });
  return { subscriptions: subs.length, topics: subs.map((x) => `${x.topic} @ ${x.apiVersion?.handle}`), rest202407: old.status, served: old.headers["x-shopify-api-version"] };
}
const safeCount = (body) => { try { return JSON.parse(body).webhooks?.length ?? null; } catch { return null; } };

const ADDRESS = (first) => ({ firstName: first, lastName: "Smoketest", address1: "1 Test Street", city: "Sydney", provinceCode: "NSW", countryCode: "AU", zip: "2000", phone: "+61200000000" });

async function order(n) {
  const driver = (await clientCredentialsToken("driver")).access_token;
  const email = `smoke-${n}-${Date.now()}@example.com`;
  const c = await gql(driver, `mutation($input: CustomerInput!) { customerCreate(input: $input) { customer { id } userErrors { field message } } }`,
    { input: { email, firstName: `Buyer${n}`, lastName: "Smoketest", addresses: [ADDRESS(`Buyer${n}`)] } });
  const customerId = c.data?.customerCreate?.customer?.id ?? null;
  const input = { email, tags: ["wf03-smoke"], shippingAddress: ADDRESS(`Buyer${n}`), billingAddress: ADDRESS(`Buyer${n}`),
    lineItems: [{ title: "Smoke test item", quantity: 1, taxable: true, originalUnitPriceWithCurrency: { amount: "20.00", currencyCode: loadState().shop.currency } }],
    ...(customerId ? { purchasingEntity: { customerId } } : {}) };
  const d = await gql(driver, `mutation($input: DraftOrderInput!) { draftOrderCreate(input: $input) { draftOrder { id } userErrors { field message } } }`, { input });
  const draftId = d.data?.draftOrderCreate?.draftOrder?.id;
  if (!draftId) { note(`order-${n}-failed`, { customer: c.errors ?? c.data, draft: d.errors ?? d.data }); throw new Error(`draftOrderCreate: ${JSON.stringify(d.errors ?? d.data).slice(0, 400)}`); }
  const done = await gql(driver, `mutation($id: ID!) { draftOrderComplete(id: $id) { draftOrder { order { id legacyResourceId name
    totalTaxSet { shopMoney { amount currencyCode } } customer { id } } } userErrors { field message } } }`, { id: draftId });
  const o = done.data?.draftOrderComplete?.draftOrder?.order;
  if (!o) throw new Error(`draftOrderComplete: ${JSON.stringify(done.errors ?? done.data).slice(0, 400)}`);
  const delivery = await waitForDelivery("orders/create", o.legacyResourceId, 120000);
  const exec = await lastExecution(loadState().smoke.workflowId);
  const fields = delivery ? presence(delivery.body) : null;
  updateState((s) => ({ ...s, smoke: { ...s.smoke, [`order${n}`]: { orderId: o.legacyResourceId, fields } } }));
  note(`order-${n}`, { customerCreate: customerId ? "ok" : (c.data?.customerCreate?.userErrors ?? c.errors), tax: o.totalTaxSet?.shopMoney, orderHasCustomer: !!o.customer,
    delivery: delivery && { topic: delivery.headers["x-shopify-topic"], apiVersion: delivery.headers["x-shopify-api-version"], upstreamStatus: delivery.upstreamStatus, latencyMs: delivery.latencyMs, body: delivery.body },
    execution: exec });
  return { order: o.name, tax: o.totalTaxSet?.shopMoney, customer: !!o.customer, delivered: !!delivery, apiVersion: delivery?.headers["x-shopify-api-version"], n8n: delivery?.upstreamStatus, execution: exec?.status };
}

async function waitForDelivery(topic, orderId, ms) {
  const dir = path.join(STATE_DIR, "raw");
  for (const end = Date.now() + ms; Date.now() < end; await sleep(3000)) {
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      const r = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      if (r.headers["x-shopify-topic"] !== topic) continue;
      const body = JSON.parse(Buffer.from(r.bodyB64, "base64").toString("utf8"));
      if (String(body.id) === String(orderId)) return { ...r, body };
    }
  }
  return null;
}

async function lastExecution(workflowId) {
  await sleep(3000);
  const e = (await api("GET", `/executions?workflowId=${workflowId}&limit=1`)).data?.[0];
  return e ? { id: e.id, status: e.status, mode: e.mode } : null;
}

// path -> "value" | "null" | "empty" for every key of the delivery body (arrays collapse to []).
function presence(body, prefix = "", out = {}) {
  if (Array.isArray(body)) body.forEach((v) => presence(v, `${prefix}[]`, out));
  else if (body && typeof body === "object") for (const [k, v] of Object.entries(body)) {
    const p = `${prefix}.${k}`;
    if (out[p] !== "value") out[p] = v === null ? "null" : v === "" ? "empty" : "value";
    if (typeof v === "object" && v !== null) presence(v, p, out);
  }
  return out;
}

function compare() {
  const { order1, order2 } = loadState().smoke ?? {};
  if (!order1?.fields || !order2?.fields) throw new Error("need deliveries of order 1 and order 2 first");
  const lacking = Object.keys(order2.fields).filter((p) => order2.fields[p] === "value" && order1.fields[p] !== "value").sort();
  note("compare", { lackingWithoutLevel2: lacking, onlyInLevel1: Object.keys(order1.fields).filter((p) => !(p in order2.fields)) });
  return { lackingWithoutLevel2: lacking };
}

async function teardown() {
  const { workflowId } = loadState().smoke;
  await api("POST", `/workflows/${workflowId}/deactivate`);
  const reader = (await clientCredentialsToken("reader")).access_token;
  const left = await tunnelSubs(reader);
  note("teardown", { subscriptionsLeft: left.length, left: left.map((x) => x.topic) });
  return { subscriptionsLeft: left.length };
}

// When publishing fails: the trigger's own REST calls (2024-07) and the GraphQL way (2026-10), answers recorded in full.
// Anything this creates is deleted again.
async function probe() {
  const token = (await clientCredentialsToken(arg ?? "reader")).access_token;
  const address = `${loadState().tunnelUrl}/webhook/${loadState().smoke?.webhookIds?.[0] ?? randomUUID()}/webhook`;
  const out = { app: arg ?? "reader" };
  const short = (r) => ({ status: r.status, servedVersion: r.headers["x-shopify-api-version"] ?? null, body: r.body.slice(0, 1500) });
  out.restList = short(await rest(token, "GET", "2024-07/webhooks.json?topic=orders/create"));
  const created = await rest(token, "POST", "2024-07/webhooks.json", { webhook: { topic: "orders/create", address, format: "json" } });
  out.restCreate = short(created);
  try { const id = JSON.parse(created.body).webhook?.id; if (id) out.restDelete = (await rest(token, "DELETE", `2024-07/webhooks/${id}.json`)).status; } catch { /* not created */ }
  const g = await gql(token, `mutation($topic: WebhookSubscriptionTopic!, $sub: WebhookSubscriptionInput!) { webhookSubscriptionCreate(topic: $topic, webhookSubscription: $sub) {
    webhookSubscription { id apiVersion { handle } } userErrors { field message } } }`, { topic: "ORDERS_CREATE", sub: { callbackUrl: address, format: "JSON" } });
  out.graphqlCreate = { status: g.status, errors: g.errors ?? null, data: g.data ?? null };
  const gid = g.data?.webhookSubscriptionCreate?.webhookSubscription?.id;
  if (gid) out.graphqlDelete = (await gql(token, `mutation($id: ID!) { webhookSubscriptionDelete(id: $id) { deletedWebhookSubscriptionId } }`, { id: gid })).data;
  note(`probe-${out.app}`, out);
  return out;
}

const [cmd, arg] = process.argv.slice(2);
const run = { setup, order: () => order(Number(arg)), compare, teardown, probe }[cmd];
if (!run) console.log("usage: node smoke.mjs setup | order <n> | compare | teardown | probe [reader|driver]");
else console.log(JSON.stringify(await run(), null, 1));
