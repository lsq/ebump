#!/usr/bin/env node
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const packageJson = JSON.parse(
  readFileSync(path.join(root, "package.json"), "utf8"),
);
const expected = packageJson.devDependencies?.["smol-toml"];
if (!expected) {
  console.error("smol-toml is not listed in devDependencies");
  process.exit(1);
}

const source = path.join(root, "node_modules", "smol-toml");
const sourcePackage = path.join(source, "package.json");
if (
  !existsSync(path.join(source, "dist", "index.js")) ||
  !existsSync(sourcePackage)
) {
  console.error("node_modules/smol-toml is missing; run npm ci first");
  process.exit(1);
}

const installed = JSON.parse(readFileSync(sourcePackage, "utf8")).version;
const cleanExpected = expected.replace(/^[\^~]/, '');
if (installed !== cleanExpected) {
  console.error(`installed smol-toml ${installed}, expected ${cleanExpected}`);
  process.exit(1);
}

const target = path.join(root, "vendor", "smol-toml");
rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });
for (const item of ["dist", "LICENSE", "package.json"]) {
  cpSync(path.join(source, item), path.join(target, item), { recursive: true });
}

console.log(`vendored smol-toml ${installed} into vendor/smol-toml`);
