import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { stringify as stringifyToml } from "../vendor/smol-toml/dist/index.js";
import { commandName, run } from "./command.js";
import { configDirectory, packageConfigs } from "./config.js";
import { findEbuilds } from "./overlay.js";
import type {
  CliOptions,
  NvcheckerConfig,
  TomlValue,
  Versions,
} from "./types.js";
import {
  isLiveVersion,
  normalizePortageVersion,
  sortPortageVersions,
} from "./version.js";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseVersionsJson(value: unknown): Versions {
  if (!isRecord(value)) throw new Error("versions JSON must be an object");
  const versions: Versions = {};

  if (isRecord(value.data)) {
    for (const [atom, entry] of Object.entries(value.data)) {
      if (typeof entry === "string") {
        versions[atom] = normalizePortageVersion(entry);
      } else if (isRecord(entry) && typeof entry.version === "string") {
        versions[atom] = normalizePortageVersion(entry.version);
      }
    }
    return versions;
  }

  for (const [atom, entry] of Object.entries(value)) {
    if (typeof entry === "string") {
      versions[atom] = normalizePortageVersion(entry);
    } else if (isRecord(entry) && typeof entry.version === "string") {
      versions[atom] = normalizePortageVersion(entry.version);
    }
  }
  return versions;
}

export function readVersionsFile(file: string): Versions {
  return parseVersionsJson(JSON.parse(readFileSync(file, "utf8")));
}

export function overlayOldVersions(
  overlay: string,
  config: NvcheckerConfig,
): Versions {
  const versions: Versions = {};
  for (const { atom } of packageConfigs(config)) {
    const ebuilds = findEbuilds(overlay, atom);
    if (ebuilds.length === 0) continue;
    const category = atom.split("/")[0]!;
    const pn = atom.split("/")[1]!;
    const stable = ebuilds
      .map((ebuild) => ebuild.version)
      .filter((version) => !isLiveVersion(version));
    if (stable.length === 0) continue;
    const sorted = sortPortageVersions(
      category,
      pn,
      stable,
    );
    versions[atom] = sorted[sorted.length - 1]!;
  }
  return versions;
}

function verFile(versions: Versions): { version: number; data: Record<string, { version: string }> } {
  return {
    version: 2,
    data: Object.fromEntries(
      Object.entries(versions).map(([atom, version]) => [atom, { version }]),
    ),
  };
}

function existingOldver(config: NvcheckerConfig, configPath: string): string | undefined {
  const oldver = config.__config__?.oldver;
  if (typeof oldver !== "string") return undefined;
  const candidate = path.resolve(configDirectory(configPath), oldver);
  return existsSync(candidate) ? candidate : undefined;
}

function keyfileFromConfig(
  config: NvcheckerConfig,
  configPath: string,
): string | undefined {
  const keyfile = config.__config__?.keyfile;
  if (typeof keyfile !== "string") return undefined;
  return path.resolve(configDirectory(configPath), keyfile);
}

export async function discoverVersions(
  config: NvcheckerConfig,
  configPath: string,
  options: CliOptions,
): Promise<Versions> {
  if (options.versionsJson) {
    return readVersionsFile(options.versionsJson);
  }

  const stateDir = mkdtempSync(path.join(os.tmpdir(), "ebump-"));
  const oldverPath = path.join(stateDir, "oldver.json");
  const newverPath = path.join(stateDir, "newver.json");
  const originalOldver = existingOldver(config, configPath);
  if (originalOldver) {
    copyFileSync(originalOldver, oldverPath);
  } else {
    writeFileSync(oldverPath, JSON.stringify(verFile(overlayOldVersions(options.overlay, config)), null, 2));
  }

  const tempConfigPath = path.join(stateDir, "nvchecker.toml");
  const configCopy: NvcheckerConfig = { ...config };
  if (options.only.length > 0) {
    const wanted = new Set(options.only);
    for (const key of Object.keys(configCopy)) {
      if (key !== "__config__" && !wanted.has(key)) delete configCopy[key];
    }
  }
  const originalConfig = (config.__config__ ?? {}) as Record<string, TomlValue>;
  configCopy.__config__ = {
    ...originalConfig,
    oldver: oldverPath,
    newver: newverPath,
  };
  delete (configCopy.__config__ as Record<string, TomlValue>).keyfile;
  writeFileSync(tempConfigPath, stringifyToml(configCopy));

  const keyfile = options.keyfile ?? keyfileFromConfig(config, configPath);
  if (keyfile && !existsSync(keyfile)) {
    throw new Error(`nvchecker keyfile not found: ${keyfile}`);
  }
  const args = ["--file", tempConfigPath];
  if (keyfile) args.push("--keyfile", keyfile);

  try {
    const result = await run(commandName("EBUMP_NVCHECKER", "nvchecker"), args, {
      cwd: options.overlay,
    });
    if (options.verbose || result.status !== 0) {
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
    }
    if (result.status !== 0) {
      throw new Error(
        `nvchecker failed with exit ${result.status}${result.error ? `: ${result.error}` : ""}`,
      );
    }
    if (!existsSync(newverPath)) {
      throw new Error("nvchecker did not write the newver file");
    }
    return readVersionsFile(newverPath);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
}
