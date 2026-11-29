import { readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseToml } from "../vendor/smol-toml/dist/index.js";
import type { NvcheckerConfig, PackageConfig, PackageEntry } from "./types.js";

const ATOM_PATTERN = /^[A-Za-z0-9+_.-]+\/[A-Za-z0-9+_.-]+$/;

export function loadConfig(file: string): NvcheckerConfig {
  return parseToml(readFileSync(file, "utf8")) as NvcheckerConfig;
}

export function packageConfigs(
  config: NvcheckerConfig,
  only: string[] = [],
): PackageConfig[] {
  const wanted = new Set(only);
  const packages: PackageConfig[] = [];
  for (const [atom, entry] of Object.entries(config)) {
    if (atom === "__config__" || !ATOM_PATTERN.test(atom)) continue;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (wanted.size > 0 && !wanted.has(atom)) continue;
    if ((entry as PackageEntry).autobump === false) continue;
    packages.push({ atom, entry: entry as PackageEntry });
  }
  return packages.sort((left, right) => left.atom.localeCompare(right.atom));
}

export function configDirectory(configPath: string): string {
  return path.dirname(configPath);
}
