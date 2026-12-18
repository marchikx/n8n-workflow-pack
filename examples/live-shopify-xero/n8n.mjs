// The live run's own n8n on localhost: first-time owner + API key, then the public API.
//   node n8n.mjs setup     creates the test owner (generated login, saved in the state folder) and an API key (DPAPI)
import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { STATE_DIR, loadState, updateState, readSecret, writeSecret, hasSecret } from "./state.mjs";

export const N8N = `http://127.0.0.1:${loadState().ports?.n8n ?? 5690}`;
const LOGIN_FILE = path.join(STATE_DIR, "n8n-login.txt");

async function rest(method, p, { body, cookie, browserId } = {}) {
  const r = await fetch(`${N8N}/rest${p}`, { method, headers: { "content-type": "application/json", "browser-id": browserId, ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(`n8n ${method} /rest${p} -> ${r.status} ${text.slice(0, 300)}`);
  return { json: text ? JSON.parse(text) : null, cookie: (r.headers.get("set-cookie") ?? "").split(";")[0] };
}

/** Creates the owner of this test n8n (localhost only) and an API key with every scope the owner may have. */
export async function setup() {
  if (hasSecret("n8n-api-key")) return "already set up";
  const browserId = randomUUID();
  const email = "wf03-owner@example.com";
  const password = `${randomBytes(15).toString("base64url")}Aa1`;
  const owner = await rest("POST", "/owner/setup", { body: { email, firstName: "Live", lastName: "Run", password }, browserId });
  fs.writeFileSync(LOGIN_FILE, `n8n test login for http://localhost:5690 (this computer only; deleted at the end of the run)\nemail: ${email}\npassword: ${password}\n`);
  const scopes = (await rest("GET", "/api-keys/scopes", { cookie: owner.cookie, browserId })).json.data;
  const key = (await rest("POST", "/api-keys", { body: { label: "wf03 live run", scopes, expiresAt: null }, cookie: owner.cookie, browserId })).json.data;
  writeSecret("n8n-api-key", key.rawApiKey);
  updateState({ n8nOwner: email, n8nLoginFile: LOGIN_FILE, n8nApiKeyScopes: scopes.length });
  return `owner ${email}, API key with ${scopes.length} scopes`;
}

let apiKey;
/** Public API call (/api/v1). Throws with status and the start of the body when n8n refuses. */
export async function api(method, p, body) {
  apiKey ??= readSecret("n8n-api-key");
  const r = await fetch(`${N8N}/api/v1${p}`, { method, headers: { "content-type": "application/json", accept: "application/json", "X-N8N-API-KEY": apiKey }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) { const e = new Error(`n8n API ${method} ${p} -> ${r.status} ${text.slice(0, 400)}`); e.status = r.status; throw e; }
  return text ? JSON.parse(text) : null;
}

/** Trigger webhook paths of a published workflow, read from n8n (not from the file), written to paths.json for the proxy. */
export async function writeProxyPaths(workflowIds) {
  const paths = [];
  for (const id of workflowIds) {
    const wf = await api("GET", `/workflows/${id}`);
    const active = wf.activeVersion?.nodes ?? wf.nodes;
    for (const n of active) if (n.type === "n8n-nodes-base.shopifyTrigger" && n.webhookId) paths.push(`/webhook/${n.webhookId}/webhook`);
  }
  fs.writeFileSync(path.join(STATE_DIR, "paths.json"), JSON.stringify({ paths, from: workflowIds, at: new Date().toISOString() }, null, 2));
  return paths;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const cmd = process.argv[2];
  if (cmd === "setup") console.log(await setup());
  else console.log("usage: node n8n.mjs setup");
}
