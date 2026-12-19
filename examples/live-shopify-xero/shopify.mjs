// Shopify Admin API for the live run: tokens of the two Dev Dashboard apps and GraphQL calls.
//   wf03-reader  the app a buyer would use: read_orders only; its token goes into n8n
//   wf03-driver  this run's own scripts: creates, edits, pays and refunds test orders
// Client secrets come from the DPAPI files written by secret-in.ps1; tokens stay in memory
// (the one exception, the reader token issued at T0, is saved by DPAPI for the L14 check).
//   node shopify.mjs token reader|driver     prints only expires_in and scope
import { pathToFileURL } from "node:url";
import { loadState, readSecret, hasSecret } from "./state.mjs";

export const API_VERSION = "2026-10";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function shopDomain() {
  const d = loadState().shop?.domain;
  if (!d) throw new Error("state.json has no shop.domain yet");
  return d;
}

/** Client credentials grant (same-organisation stores only). Returns { access_token, scope, expires_in }. */
export async function clientCredentialsToken(app) {
  // The client id sits on the same Dev Dashboard page as the secret, so the owner enters it with secret-in.ps1 too.
  const clientId = loadState().apps?.[app]?.clientId ?? (hasSecret(`${app}-client-id`) ? readSecret(`${app}-client-id`) : null);
  if (!clientId) throw new Error(`no client id for ${app}: run secret-in.ps1 -Name ${app}-client-id`);
  const body = new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: readSecret(`${app}-secret`) });
  const r = await fetch(`https://${shopDomain()}/admin/oauth/access_token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body });
  const text = await r.text();
  if (!r.ok) throw Object.assign(new Error(`token for ${app} -> ${r.status} ${text.slice(0, 300)}`), { status: r.status, body: text });
  return JSON.parse(text);
}

/** GraphQL Admin call. Waits and retries when Shopify answers THROTTLED. Returns { data, errors, extensions, status }. */
export async function gql(token, query, variables = {}, { version = API_VERSION, tries = 6 } = {}) {
  for (let i = 1; ; i++) {
    const r = await fetch(`https://${shopDomain()}/admin/api/${version}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "X-Shopify-Access-Token": token }, body: JSON.stringify({ query, variables }),
    });
    const text = await r.text();
    let json;
    try { json = JSON.parse(text); } catch { json = { errors: [{ message: text.slice(0, 300) }] }; }
    const throttled = r.status === 429 || (json.errors ?? []).some((e) => e.extensions?.code === "THROTTLED");
    if (throttled && i < tries) { await sleep(2000 * i); continue; }
    return { status: r.status, data: json.data, errors: json.errors, extensions: json.extensions };
  }
}

/** Plain REST call (used only to see what the n8n trigger's REST calls get). */
export async function rest(token, method, path, body) {
  const r = await fetch(`https://${shopDomain()}/admin/api/${path}`, {
    method, headers: { "content-type": "application/json", accept: "application/json", "X-Shopify-Access-Token": token }, body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  return { status: r.status, headers: Object.fromEntries(r.headers), body: text };
}

/** The app's webhook subscriptions (asked with that app's token: each app sees only its own). */
export async function subscriptions(token) {
  const q = `{ webhookSubscriptions(first: 50) { nodes { id topic uri apiVersion { handle } createdAt updatedAt format } } }`;
  const r = await gql(token, q);
  if (r.errors) throw new Error(`webhookSubscriptions -> ${JSON.stringify(r.errors).slice(0, 300)}`);
  return r.data.webhookSubscriptions.nodes;
}

export async function deleteSubscription(token, id) {
  const r = await gql(token, `mutation($id: ID!) { webhookSubscriptionDelete(id: $id) { deletedWebhookSubscriptionId userErrors { field message } } }`, { id });
  return r.data?.webhookSubscriptionDelete ?? r;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [cmd, app] = process.argv.slice(2);
  if (cmd === "token" && (app === "reader" || app === "driver")) {
    const t = await clientCredentialsToken(app);
    console.log(JSON.stringify({ app, expires_in: t.expires_in, scope: t.scope, token_type: t.token_type ?? null }));
  } else console.log("usage: node shopify.mjs token reader|driver");
}
