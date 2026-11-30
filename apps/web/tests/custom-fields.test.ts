import { expect, test } from "vite-plus/test";
import { customColumnsFromHeaders, rawColumnName, wideColumn } from "../src/lib/custom-fields";
import { keyGroupsFrom } from "../src/lib/key-groups";
import type { Manifest } from "../src/lib/manifest";

test("rawColumnName mirrors the data-side normalizer", () => {
  expect(rawColumnName("Support Score")).toBe("support_score");
  expect(rawColumnName("  ZIP5 ")).toBe("zip5");
  expect(rawColumnName("external_id")).toBe("external_id");
});

test("wideColumn mirrors the data-side custom-wide column name", () => {
  expect(wideColumn("00000000-0000-0000-0000-000000000001")).toBe(
    "f_00000000000000000000000000000001",
  );
});

test("customColumnsFromHeaders keeps unmatched columns and prior edits", () => {
  const person = ["external_id", "first_name", "last_name"];
  const cols = customColumnsFromHeaders(
    ["external_id", "first_name", "Support Score", "Tags"],
    person,
    [
      {
        sourceColumn: "support_score",
        sourceHeader: "Support Score",
        label: "Score",
        fieldType: "number",
      },
    ],
  );
  expect(cols).toEqual([
    {
      sourceColumn: "support_score",
      sourceHeader: "Support Score",
      label: "Score",
      fieldType: "number",
    },
    {
      sourceColumn: "tags",
      sourceHeader: "Tags",
      label: "Tags",
      fieldType: "enum",
    },
  ]);
});

test("keyGroupsFrom includes every Code field", () => {
  const manifest: Manifest = {
    fields: [
      [
        {
          column: "zip5",
          label: "Zip",
          filterKind: "text-multi",
          keyGroup: "nyc_zips",
          keyGroupLabel: "ZIP codes",
        },
        { column: "house_district", label: "House District", filterKind: "text-multi" },
        { column: "enrollment", label: "Party", filterKind: "enum" },
      ],
    ],
  };
  expect(
    keyGroupsFrom(manifest, [
      {
        customFieldId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        label: "VAN ID",
        fieldType: "text_multi",
        values: null,
        isArchived: false,
      },
      {
        customFieldId: "11111111-2222-3333-4444-555555555555",
        label: "Support",
        fieldType: "enum",
        values: null,
        isArchived: false,
      },
    ]),
  ).toEqual([
    { value: "nyc_zips", label: "ZIP codes" },
    { value: "house_district", label: "House District" },
    { value: wideColumn("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"), label: "VAN ID" },
  ]);
});
