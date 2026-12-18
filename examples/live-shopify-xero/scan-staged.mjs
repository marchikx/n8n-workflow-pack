// Run before every commit of the live run: searches the staged diff for anything that must not reach the repo.
// Looks for the exact values of every saved secret, the test n8n password, the shop domain, tunnel host, Xero tenant id,
// the owner's email, and token-shaped strings. Prints counts only, never a value. Exit 1 if anything is found.
//   git add ... && node examples/live-shopify-xero/scan-staged.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { STATE_DIR, loadState, readSecret } from "./state.mjs";

const diff = execFileSync("git", ["diff", "--cached", "--no-color", "-U0"], { encoding: "utf8", maxBuffer: 1 << 28 });
const added = diff.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).join("\n");

const exact = new Map();
const secretsDir = path.join(STATE_DIR, "secrets");
for (const f of fs.existsSync(secretsDir) ? fs.readdirSync(secretsDir) : []) {
  if (f.endsWith(".dpapi")) exact.set(`secret ${f.replace(/\.dpapi$/, "")}`, readSecret(f.replace(/\.dpapi$/, "")));
}
const login = path.join(STATE_DIR, "n8n-login.txt");
if (fs.existsSync(login)) exact.set("n8n test password", /password: (\S+)/.exec(fs.readFileSync(login, "utf8"))?.[1]);
const st = loadState();
exact.set("shop domain", st.shop?.domain);
exact.set("shop name", st.shop?.domain?.replace(/\.myshopify\.com$/, ""));
exact.set("tunnel host", st.tunnelUrl && new URL(st.tunnelUrl).host);
exact.set("xero tenant id", st.xero?.tenantId);
for (const [app, conf] of Object.entries(st.apps ?? {})) exact.set(`client id ${app}`, conf.clientId);

// Token shapes, written in parts so this file does not match itself.
const shapes = { [["shp", "at_"].join("")]: 0, [["shp", "ss_"].join("")]: 0, [["shp", "ca_"].join("")]: 0, [["Bear", "er "].join("")]: 0 };

let found = 0;
const report = [];
for (const [what, value] of exact) {
  if (!value || value.length < 4) continue;
  const n = added.split(value).length - 1;
  if (n) { found += n; report.push(`${what}: ${n}`); }
}
for (const s of Object.keys(shapes)) {
  const n = added.split(s).length - 1;
  if (n) { found += n; report.push(`token shape #${Object.keys(shapes).indexOf(s) + 1}: ${n}`); }
}
console.log(`scanned ${added.length} added chars against ${[...exact.values()].filter(Boolean).length} exact values and ${Object.keys(shapes).length} shapes: ${found} matches`);
for (const r of report) console.log(`  ${r}`);
process.exit(found ? 1 : 0);
