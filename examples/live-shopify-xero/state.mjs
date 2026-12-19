// The live run's state folder (outside the repo): state.json plus DPAPI-encrypted secrets (Windows only).
// Secrets are read into memory through PowerShell and never written to the console, a log or the repo.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const STATE_DIR = process.env.WF03_STATE ?? path.join(os.homedir(), "wf03-live");
const STATE_FILE = path.join(STATE_DIR, "state.json");

export function loadState() {
  if (!fs.existsSync(STATE_FILE)) return {};
  return JSON.parse(fs.readFileSync(STATE_FILE, "utf8").replace(/^\uFEFF/, ""));
}

/** Merges `patch` into state.json (written to a temp file first, then renamed). Returns the new state. */
/** patch: fields to merge, or a function (current state) => whole new state for nested changes. */
export function updateState(patch) {
  const cur = loadState();
  const next = { ...(typeof patch === "function" ? patch(cur) : { ...cur, ...patch }), updatedAt: new Date().toISOString() };
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, STATE_FILE);
  return next;
}

function powershell(script, input) {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { input, encoding: "utf8", windowsHide: true });
}

const secretFile = (name) => {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`bad secret name: ${name}`);
  return path.join(STATE_DIR, "secrets", `${name}.dpapi`);
};

export const hasSecret = (name) => fs.existsSync(secretFile(name));

export function readSecret(name) {
  const file = secretFile(name);
  if (!fs.existsSync(file)) throw new Error(`secret ${name} is not saved yet`);
  const r = powershell(`$ErrorActionPreference='Stop'; $s = Get-Content -Raw '${file}' | ConvertTo-SecureString; $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }`);
  if (r.status !== 0 || !r.stdout) throw new Error(`cannot read secret ${name} (DPAPI)`);
  return r.stdout;
}

export function writeSecret(name, value) {
  const file = secretFile(name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const r = powershell(`$ErrorActionPreference='Stop'; $v = [Console]::In.ReadToEnd(); $s = ConvertTo-SecureString $v -AsPlainText -Force; [IO.File]::WriteAllText('${file}', (ConvertFrom-SecureString $s), (New-Object Text.UTF8Encoding $false))`, value);
  if (r.status !== 0) throw new Error(`cannot save secret ${name} (DPAPI)`);
  return value.length;
}

export function deleteSecret(name) {
  fs.rmSync(secretFile(name), { force: true });
}
