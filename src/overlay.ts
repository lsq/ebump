import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { EbuildInfo } from "./types.js";
import { isLiveVersion, sortPortageVersions } from "./version.js";

export function packageDirectory(overlay: string, atom: string): string {
  return path.join(overlay, atom);
}

function editDistance(left: string, right: string): number {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex++) {
    const current = [leftIndex];
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex++) {
      current[rightIndex] = Math.min(
        previous[rightIndex]! + 1,
        current[rightIndex - 1]! + 1,
        previous[rightIndex - 1]! +
          (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[right.length]!;
}

export function suggestAtom(overlay: string, atom: string): string | undefined {
  const [category, pn] = atom.split("/");
  if (!category || !pn) return undefined;
  let entries: string[];
  try {
    entries = readdirSync(path.join(overlay, category));
  } catch {
    return undefined;
  }
  const limit = Math.max(1, Math.floor(pn.length / 3));
  let best: { atom: string; distance: number } | undefined;
  for (const name of entries) {
    const full = path.join(overlay, category, name);
    try {
      if (!statSync(full).isDirectory()) continue;
    } catch {
      continue;
    }
    const distance = editDistance(pn, name);
    if (distance > limit) continue;
    if (!best || distance < best.distance) {
      best = { atom: `${category}/${name}`, distance };
    }
  }
  return best?.atom;
}

export function findEbuilds(overlay: string, atom: string): EbuildInfo[] {
  const dir = packageDirectory(overlay, atom);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const pn = atom.split("/")[1]!;
  const prefix = `${pn}-`;
  const ebuilds: EbuildInfo[] = [];
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(".ebuild")) continue;
    const version = name.slice(prefix.length, -".ebuild".length);
    if (!version) continue;
    ebuilds.push({ version, path: path.join(dir, name) });
  }
  return ebuilds;
}

export function newestEbuild(overlay: string, atom: string): EbuildInfo | undefined {
  const category = atom.split("/")[0]!;
  const pn = atom.split("/")[1]!;
  const ebuilds = findEbuilds(overlay, atom).filter(
    (ebuild) => !isLiveVersion(ebuild.version),
  );
  if (ebuilds.length === 0) return undefined;
  const versions = sortPortageVersions(
    category,
    pn,
    ebuilds.map((ebuild) => ebuild.version),
  );
  const newest = versions[versions.length - 1]!;
  return ebuilds.find((ebuild) => ebuild.version === newest);
}

export function readEbuild(file: string): string {
  return readFileSync(file, "utf8");
}

export function listFilesRecursive(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      files.push(...listFilesRecursive(full));
    } else {
      files.push(full);
    }
  }
  return files;
}
