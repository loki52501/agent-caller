// Fills a workspace's vault.json from vault.example.json, replacing each NAME placeholder
// with the value of the env var of the same name. vault.json is ignored by git.
//   node --env-file=.env scripts/make-vault.mjs demo/parabank
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("usage: make-vault.mjs <workspace dir>");
const missing = [];
const filled = readFileSync(join(dir, "vault.example.json"), "utf8").replace(/"([A-Z][A-Z0-9_]{3,})"/g, (whole, name) => {
  if (process.env[name] === undefined) {
    missing.push(name);
    return whole;
  }
  return JSON.stringify(process.env[name]);
});
if (missing.length) throw new Error(`missing in .env: ${missing.join(", ")}`);
writeFileSync(join(dir, "vault.json"), filled);
console.log(`wrote ${join(dir, "vault.json")}`);
