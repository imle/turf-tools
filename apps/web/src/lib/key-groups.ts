import { wideColumn } from "~/lib/custom-fields";
import type { CustomFieldOption, KeyGroupOption, Manifest } from "~/lib/manifest";

// Every Code field as a zone unit: manifest `text-multi` (preferring an
// explicit keyGroup) plus non-archived custom `text_multi`. Mirrors
// apps/data `build_field_catalog` key_groups for Code fields.
export function keyGroupsFrom(
  manifest: Manifest | null,
  customFields: ReadonlyArray<CustomFieldOption> = [],
): KeyGroupOption[] {
  const keyGroups: KeyGroupOption[] = [];
  for (const section of manifest?.fields ?? []) {
    for (const fd of section) {
      if (fd.filterKind !== "text-multi") continue;
      const value = fd.keyGroup ?? fd.key ?? fd.column;
      if (!value) continue;
      keyGroups.push({ value, label: fd.keyGroupLabel ?? fd.label });
    }
  }
  for (const f of customFields) {
    if (f.isArchived || f.fieldType !== "text_multi") continue;
    keyGroups.push({ value: wideColumn(f.customFieldId), label: f.label });
  }
  return keyGroups;
}
