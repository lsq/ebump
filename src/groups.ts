import type { PackageEntry, TomlValue } from "./types.js";

// Packages whose releases are tied to one upstream version. The overlay's vim
// ebuilds carry "Please bump with ..." comments for exactly this group.
const DEFAULT_GROUPS: Record<string, string[]> = {
  "app-editors/vim": ["app-editors/vim-core", "app-editors/gvim"],
};

function configuredGroup(entry: PackageEntry): string[] {
  const value: TomlValue | undefined = entry.autobump_group;
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    return [];
  }
  return value;
}

export function groupMembers(atom: string, entry: PackageEntry): string[] {
  const members = [...(DEFAULT_GROUPS[atom] ?? []), ...configuredGroup(entry)];
  return [...new Set(members)].filter((member) => member !== atom);
}

export function hasGroup(atom: string, entry: PackageEntry): boolean {
  return groupMembers(atom, entry).length > 0;
}
