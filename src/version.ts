import { commandName, runSync } from "./command.js";

function qatomCommand(): string {
  return commandName("AUTOBUMP_TS_QATOM", "qatom");
}

export function normalizePortageVersion(version: string): string {
  return version.replace(/^[vV](?=[0-9])/, "");
}

export function isLiveVersion(version: string): boolean {
  const normalized = normalizePortageVersion(version);
  return normalized === "9999" || normalized.startsWith("9999-");
}

export function comparePortageVersions(
  category: string,
  pn: string,
  left: string,
  right: string,
): number {
  left = normalizePortageVersion(left);
  right = normalizePortageVersion(right);
  if (left === right) return 0;
  const result = runSync(qatomCommand(), [
    "-c",
    `${category}/${pn}-${left}`,
    `${category}/${pn}-${right}`,
  ]);
  if (result.status === 0) {
    if (result.stdout.includes(` < `)) return -1;
    if (result.stdout.includes(` > `)) return 1;
    if (result.stdout.includes(` = `)) return 0;
  }
  return looseCompare(left, right);
}

export function sortPortageVersions(
  category: string,
  pn: string,
  versions: string[],
): string[] {
  return [...versions].sort((left, right) =>
    comparePortageVersions(category, pn, left, right),
  );
}

export function majorVersion(version: string): string {
  version = normalizePortageVersion(version);
  const base = version.replace(/-r[0-9]+$/, "");
  const match = /^([0-9]+)/.exec(base);
  return match?.[1] ?? base;
}

export function isLiveOnly(versions: string[]): boolean {
  return versions.length > 0 && versions.every(isLiveVersion);
}

const SUFFIX_RANK: Record<string, number> = {
  alpha: -4,
  beta: -3,
  pre: -2,
  rc: -1,
  p: 1,
};

interface ParsedVersion {
  numbers: number[];
  letter: string;
  suffix: string;
  suffixNumber: number;
  revision: number;
}

function parseVersion(version: string): ParsedVersion {
  const revisionMatch = /-r([0-9]+)$/.exec(version);
  const revision = revisionMatch ? Number(revisionMatch[1]) : 0;
  let base = revisionMatch ? version.slice(0, revisionMatch.index) : version;
  base = base.replace(/^v(?=[0-9])/, "");

  let suffix = "";
  let suffixNumber = 0;
  const suffixMatch = /_(alpha|beta|pre|rc|p)([0-9]*)$/.exec(base);
  if (suffixMatch) {
    suffix = suffixMatch[1]!;
    suffixNumber = Number(suffixMatch[2] || 0);
    base = base.slice(0, suffixMatch.index);
  }

  const letterMatch = /([a-z])$/.exec(base);
  const letter = letterMatch?.[1] ?? "";
  if (letterMatch) base = base.slice(0, letterMatch.index);

  const numbers = base
    .split(/[._-]/)
    .filter((part) => /^[0-9]+$/.test(part))
    .map(Number);
  return { numbers, letter, suffix, suffixNumber, revision };
}

function compareNumbers(left: number[], right: number[]): number {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

function looseCompare(left: string, right: string): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  const numeric = compareNumbers(a.numbers, b.numbers);
  if (numeric !== 0) return numeric;

  if (a.letter !== b.letter) {
    if (a.letter === "") return 1;
    if (b.letter === "") return -1;
    return a.letter < b.letter ? -1 : 1;
  }

  const suffixA = SUFFIX_RANK[a.suffix] ?? 0;
  const suffixB = SUFFIX_RANK[b.suffix] ?? 0;
  if (suffixA !== suffixB) return suffixA < suffixB ? -1 : 1;
  if (a.suffixNumber !== b.suffixNumber) {
    return a.suffixNumber < b.suffixNumber ? -1 : 1;
  }
  if (a.revision !== b.revision) return a.revision < b.revision ? -1 : 1;
  return 0;
}
