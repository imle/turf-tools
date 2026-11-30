import { Icon } from "~/components/icon";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Outlet, useNavigate, useParams } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "~/components/button";
import { Callout, DialogError } from "~/components/callout";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "~/components/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "~/components/dropdown-menu";
import { Input } from "~/components/input";
import { Rail, useShowArchived } from "~/components/rail";
import {
  customColumnsFromHeaders,
  customColumnsPayload,
  FIELD_TYPE_HELP,
  FIELD_TYPE_OPTIONS,
  inspectTabularColumns,
  type CustomColumnMapping,
} from "~/lib/custom-fields";
import {
  findImporter,
  resolveImportSources,
  sourcesComplete,
  updateHint,
  type ImporterSpec,
} from "~/lib/importers";
import { datasetsListQuery } from "~/lib/queries/datasets";
import { importersQuery } from "~/lib/queries/importers";
import { useDeferredRadioDropdown } from "~/lib/use-deferred-radio-dropdown";
import { useDialogMutation } from "~/lib/use-dialog-mutation";
import { useFadeOnce } from "~/lib/use-fade-once";
import { cn } from "~/lib/utils";
import { client } from "~/rpc/client";
import type { CustomFieldType } from "@turf-tools/db/schema";

export const Route = createFileRoute("/$orgSlug/data")({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.fetchQuery(datasetsListQuery()),
      queryClient.fetchQuery(importersQuery()),
    ]),
  component: DataLayout,
});

function DataLayout() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { orgSlug } = Route.useParams();
  const params = useParams({ strict: false }) as { datasetId?: string };
  const activeDatasetId = params.datasetId ?? null;
  const shouldFade = useFadeOnce("/data");

  const { data: versionRows } = useSuspenseQuery({
    ...datasetsListQuery(),
    // Poll while any version is importing so rows advance to Ready on their own.
    refetchInterval: (q) => (q.state.data?.some((r) => r.status === "importing") ? 3000 : false),
  });

  // One rail entry per dataset; the list endpoint returns flat version rows
  // (already name-sorted). "Archived" is derived, not stored: a dataset
  // with no unarchived versions has nothing to activate or show, so it
  // hides behind the footer toggle until a version is unarchived (or a
  // new one imported).
  const datasets = useMemo(() => {
    const byId = new Map<
      string,
      { datasetId: string; name: string; isActive: boolean; allArchived: boolean }
    >();
    for (const r of versionRows) {
      const g = byId.get(r.datasetId) ?? {
        datasetId: r.datasetId,
        name: r.name,
        isActive: false,
        allArchived: true,
      };
      g.isActive ||= r.isActive;
      g.allArchived &&= r.isArchived;
      byId.set(r.datasetId, g);
    }
    return [...byId.values()];
  }, [versionRows]);
  const archivedCount = datasets.filter((d) => d.allArchived).length;
  const [showArchived, setShowArchived] = useShowArchived(archivedCount);
  const visibleDatasets = showArchived ? datasets : datasets.filter((d) => !d.allArchived);

  const goToDataset = (datasetId: string) =>
    navigate({ to: "/$orgSlug/data/$datasetId", params: { orgSlug, datasetId } });

  const [createOpen, setCreateOpen] = useState(false);

  const renameDataset = useDatasetRename();
  const activeDataset = datasets.find((d) => d.datasetId === activeDatasetId) ?? null;

  return (
    <div className={cn("flex h-[calc(100vh-3.5rem)]", shouldFade)}>
      <Rail
        footer={
          archivedCount > 0 ? (
            <Rail.ShowArchived
              show={showArchived}
              onToggle={(next) => {
                setShowArchived(next);
                // Hiding archived while one is selected would leave the page
                // on a dataset absent from the rail — exit to the index.
                if (!next && activeDataset?.allArchived)
                  void navigate({ to: "/$orgSlug/data", params: { orgSlug } });
              }}
            />
          ) : null
        }
      >
        {visibleDatasets.map((d) => (
          <Rail.Item
            key={d.datasetId}
            label={d.name}
            active={d.datasetId === activeDatasetId}
            trailing={
              d.isActive ? (
                <Icon name="check" className="ml-2 size-4 shrink-0 [stroke-width:2.25]" />
              ) : d.allArchived ? (
                <Icon name="archive" className="ml-2 size-4 shrink-0" />
              ) : undefined
            }
            onSelect={() => void goToDataset(d.datasetId)}
            onRename={renameDataset.open}
          />
        ))}
        <Rail.New label="Import dataset" onClick={() => setCreateOpen(true)} />
      </Rail>

      <RenameDatasetDialog
        open={renameDataset.isOpen}
        onOpenChange={renameDataset.onOpenChange}
        currentName={activeDataset?.name ?? ""}
        pending={renameDataset.isPending}
        error={renameDataset.error}
        onSubmit={(name) => {
          if (!activeDatasetId) return;
          renameDataset.mutate({ datasetId: activeDatasetId, name });
        }}
      />

      <CreateDatasetDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        takenNames={datasets.map((d) => d.name)}
        onCreated={(datasetId) => {
          void queryClient.invalidateQueries({ queryKey: ["datasets"] });
          void goToDataset(datasetId);
        }}
      />

      <Outlet />
    </div>
  );
}

// Rename with the shared list-cache patch. Exported (with the dialog)
// so the dataset page's header button and the rail's double-click share
// one implementation.
export function useDatasetRename() {
  const queryClient = useQueryClient();
  return useDialogMutation({
    mutationFn: (input: { datasetId: string; name: string }) => client.datasets.rename(input),
    onSuccess: async (_data, input) => {
      // Cancel in-flight list fetches so a pre-rename response can't
      // land after the patch and clobber it.
      await queryClient.cancelQueries({ queryKey: ["datasets"] });
      queryClient.setQueryData<Awaited<ReturnType<typeof client.datasets.list>>>(
        ["datasets"],
        (old) =>
          old?.map((r) => (r.datasetId === input.datasetId ? { ...r, name: input.name } : r)) ??
          old,
      );
      void queryClient.invalidateQueries({ queryKey: ["datasets"] });
    },
  });
}

export function RenameDatasetDialog({
  open,
  onOpenChange,
  currentName,
  pending,
  error,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentName: string;
  pending: boolean;
  error: string | null;
  onSubmit: (name: string) => void;
}) {
  const [name, setName] = useState(currentName);
  useEffect(() => {
    if (open) setName(currentName);
  }, [open, currentName]);
  const trimmed = name.trim();
  const dirty = trimmed !== currentName;
  const valid = trimmed.length > 0;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogTitle>Rename dataset</DialogTitle>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!valid || !dirty || pending) return;
            onSubmit(trimmed);
          }}
          className="flex flex-col gap-4"
        >
          <div className="flex flex-col gap-1.5 mt-3">
            <Input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={pending}
            />
          </div>
          <DialogError error={error} />
          <div className="mt-2 flex justify-end gap-2">
            <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
            <Button type="submit" disabled={!valid || !dirty} loading={pending}>
              Rename
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function CreateDatasetDialog({
  open,
  onOpenChange,
  takenNames,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  takenNames: ReadonlyArray<string>;
  onCreated: (datasetId: string) => void;
}) {
  const { orgSlug } = Route.useParams();
  const { data: importers } = useSuspenseQuery(importersQuery());
  const [name, setName] = useState("");
  const [importerName, setImporterName] = useState<string | null>(null);
  const [sources, setSources] = useState<Record<string, string>>({});
  const [files, setFiles] = useState<Record<string, File | null>>({});
  const [customColumns, setCustomColumns] = useState<CustomColumnMapping[]>([]);
  // Optional fixed slice, like type: a field of the selected importer plus the
  // values to keep, as the file's own codes in comma-separated text, parsed on
  // submit.
  const [filterColumn, setFilterColumn] = useState<string | null>(null);
  const [filterText, setFilterText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [showDuplicate, setShowDuplicate] = useState(false);

  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setName("");
      setImporterName(null);
      setSources({});
      setFiles({});
      setCustomColumns([]);
      setFilterColumn(null);
      setFilterText("");
      setError(null);
      setShowDuplicate(false);
    }
  }

  const importer = importerName ? findImporter(importers, importerName) : null;
  const typeDropdown = useDeferredRadioDropdown({
    onCommit: (next) => {
      if (next === importerName) return;
      setError(null);
      setImporterName(next);
      setSources({});
      setFiles({});
      setCustomColumns([]);
      setFilterColumn(null);
      setFilterText("");
    },
  });
  const filterField = importer?.filters.find((f) => f.column === filterColumn) ?? null;
  const parsedFilterValues = Array.from(
    new Set(
      filterText
        .split(/[,\s]+/)
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  );
  const importFilter =
    filterField && parsedFilterValues.length > 0
      ? { column: filterField.column, values: parsedFilterValues }
      : null;

  const create = useMutation({
    mutationFn: async () => {
      const resolved = await resolveImportSources(orgSlug, importer!, sources, files);
      return client.datasets.create({
        name: name.trim(),
        importer: importerName!,
        sources: resolved,
        importFilter,
        customColumns: customColumns.length ? customColumnsPayload(customColumns) : null,
      });
    },
    onSuccess: (res) => {
      onCreated(res.datasetId);
      onOpenChange(false);
    },
    onError: (e) => setError(e.message),
  });

  const pending = create.isPending;
  // Mirrors the server's org-scoped duplicate-name check from the already-
  // loaded list — the server stays authoritative. Only surfaced on submit:
  // typing toward "Voter File 2026" passes through "Voter File", and warning
  // on a name that was never going to be submitted is noise.
  const duplicate = takenNames.some((n) => n.trim().toLowerCase() === name.trim().toLowerCase());
  const valid =
    name.trim().length > 0 &&
    importer != null &&
    sourcesComplete(importer, sources, null, files) &&
    (filterField == null || importFilter != null);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogTitle>Import dataset</DialogTitle>
        <DialogDescription>
          Import a source file as a new dataset. Dataset type is fixed after creation, as are any
          optional filters. Use updates afterwards to get newer versions.
        </DialogDescription>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!valid || pending) return;
            if (duplicate) {
              setShowDuplicate(true);
              return;
            }
            create.mutate();
          }}
          className="flex flex-col gap-4"
        >
          <div className="flex flex-col gap-1.5">
            <label className="text-sm font-medium">Name</label>
            <Input
              autoFocus
              value={name}
              onChange={(e) => {
                setError(null);
                setShowDuplicate(false);
                setName(e.target.value);
              }}
              placeholder="Name of dataset..."
              disabled={pending}
            />
            {showDuplicate ? (
              <Callout tone="pending">
                You already have a dataset with this name. You can “Update” the existing dataset to
                import a newer version.
              </Callout>
            ) : null}
          </div>
          <div className="flex flex-col gap-1.5">
            <label className="text-sm font-medium">Type</label>
            <DropdownMenu {...typeDropdown.menu}>
              <DropdownMenuTrigger
                disabled={pending}
                className={cn(
                  "flex w-full items-center justify-between gap-1 rounded-md border border-border bg-background px-2 py-1 text-sm",
                  "enabled:hover:bg-muted disabled:cursor-not-allowed",
                )}
              >
                <span className="truncate">{importer?.label ?? "Choose a type..."}</span>
                <Icon name="chevron-down" className="size-3.5 shrink-0" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="min-w-[var(--anchor-width)]">
                <DropdownMenuRadioGroup {...typeDropdown.radio} value={importerName ?? ""}>
                  {importers.map((imp) => (
                    <DropdownMenuRadioItem key={imp.name} value={imp.name}>
                      {imp.label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          {importer ? (
            <>
              <SourceInputs
                orgSlug={orgSlug}
                importer={importer}
                sources={sources}
                files={files}
                customColumns={customColumns}
                onSourcesChange={(next) => {
                  setError(null);
                  setSources(next);
                }}
                onFilesChange={(next) => {
                  setError(null);
                  setFiles(next);
                }}
                onCustomColumnsChange={setCustomColumns}
                onInspectError={setError}
                disabled={pending}
              />
              {importer.filters.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  <label className="text-sm font-medium">Filter</label>
                  <div className="flex flex-wrap gap-1.5">
                    {[{ column: null, label: "None" }, ...importer.filters].map((f) => {
                      const sel = filterColumn === f.column;
                      return (
                        <button
                          type="button"
                          key={f.column ?? "none"}
                          onClick={() => {
                            setError(null);
                            setFilterColumn(f.column);
                            setFilterText("");
                          }}
                          disabled={pending}
                          className={cn(
                            "rounded-md border border-border px-2.5 py-1 text-sm disabled:cursor-not-allowed active:translate-y-px",
                            sel ? "bg-foreground/10" : "bg-background hover:bg-muted",
                          )}
                        >
                          {f.label}
                        </button>
                      );
                    })}
                  </div>
                  {filterField ? (
                    <Input
                      value={filterText}
                      onChange={(e) => {
                        setError(null);
                        setFilterText(e.target.value);
                      }}
                      placeholder="single or comma-separated"
                      disabled={pending}
                    />
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}
          {error ? <DialogError error={error} /> : null}
          <div className="mt-2 flex justify-end gap-2">
            <DialogClose render={<Button variant="outline" type="button" />}>Cancel</DialogClose>
            <Button type="submit" disabled={!valid} loading={pending}>
              Import
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// One input per file the importer reads. Shared by create and the dataset
// page's update, where the importer is fixed. Each source accepts either a
// picked file (uploaded on submit) or a pasted http(s) link / data-server path.
// `base` is the version an Update builds on (null on a first import), which
// lets a source it keeps or adds to stay blank. When the importer declares
// `personColumns`, a picked people file is inspected and unmatched columns
// render as custom-field mappings (label + type), same shape as Append.
export function SourceInputs({
  orgSlug,
  importer,
  sources,
  files,
  customColumns = [],
  onSourcesChange,
  onFilesChange,
  onCustomColumnsChange,
  onInspectError,
  disabled,
  autoFocus,
  base = null,
}: {
  orgSlug: string;
  importer: ImporterSpec;
  sources: Record<string, string>;
  files: Record<string, File | null>;
  customColumns?: CustomColumnMapping[];
  onSourcesChange: (sources: Record<string, string>) => void;
  onFilesChange: (files: Record<string, File | null>) => void;
  onCustomColumnsChange?: (columns: CustomColumnMapping[]) => void;
  onInspectError?: (message: string | null) => void;
  disabled: boolean;
  autoFocus?: boolean;
  base?: number | null;
}) {
  const personColumns = importer.personColumns ?? [];
  const mapsCustom = personColumns.length > 0 && onCustomColumnsChange != null;
  // Latest pick wins: a slower inspection of an earlier pick is dropped.
  const pickRef = useRef(0);

  const clearCustom = () => onCustomColumnsChange?.([]);

  const inspectPeopleFile = (file: File | null) => {
    if (!mapsCustom) return;
    const pick = ++pickRef.current;
    if (!file) {
      clearCustom();
      return;
    }
    inspectTabularColumns(orgSlug, file)
      .then((headers) => {
        if (pick !== pickRef.current) return;
        onInspectError?.(null);
        onCustomColumnsChange(customColumnsFromHeaders(headers, personColumns, customColumns));
      })
      .catch((err: Error) => {
        if (pick !== pickRef.current) return;
        clearCustom();
        onInspectError?.(err.message);
      });
  };

  return (
    <>
      {importer.sources.map((source, i) => {
        const file = files[source.key] ?? null;
        const hint = updateHint(source, base);
        return (
          <div key={source.key} className="flex flex-col gap-1.5">
            <label className="text-sm font-medium">
              {source.label}
              {source.required && hint == null ? null : (
                <span className="text-muted-foreground"> (optional)</span>
              )}
            </label>
            <div className="flex flex-col gap-1.5">
              <SourceFileButton
                file={file}
                disabled={disabled}
                autoFocus={autoFocus && i === 0 && !file}
                onPick={(next) => {
                  onFilesChange({ ...files, [source.key]: next });
                  if (next) onSourcesChange({ ...sources, [source.key]: "" });
                  // Generic CSV has one people source; inspect that file for extras.
                  if (mapsCustom) inspectPeopleFile(next);
                }}
              />
              <Input
                value={sources[source.key] ?? ""}
                onChange={(e) => {
                  onSourcesChange({ ...sources, [source.key]: e.target.value });
                  if (file) {
                    onFilesChange({ ...files, [source.key]: null });
                    if (mapsCustom) clearCustom();
                  }
                }}
                placeholder="or paste an https:// link..."
                disabled={disabled}
              />
            </div>
            <span className="text-sm text-muted-foreground italic">
              {hint ? `${source.description}, ${hint}.` : source.description}
              {source.example ? (
                <>
                  {" · "}
                  <a
                    href={`/api/web/${orgSlug}/importer-example?importer=${encodeURIComponent(importer.name)}&source=${encodeURIComponent(source.key)}`}
                    className="text-foreground underline-offset-2 hover:underline not-italic"
                  >
                    Download example
                  </a>
                </>
              ) : null}
            </span>
          </div>
        );
      })}
      {mapsCustom && customColumns.length > 0 ? (
        <CustomColumnsMapper
          columns={customColumns}
          onChange={onCustomColumnsChange}
          disabled={disabled}
        />
      ) : null}
    </>
  );
}

function CustomColumnsMapper({
  columns,
  onChange,
  disabled,
}: {
  columns: CustomColumnMapping[];
  onChange: (columns: CustomColumnMapping[]) => void;
  disabled: boolean;
}) {
  const update = (index: number, patch: Partial<CustomColumnMapping>) => {
    onChange(columns.map((c, i) => (i === index ? { ...c, ...patch } : c)));
  };
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        <label className="text-sm font-medium">Custom columns</label>
        <span className="text-sm text-muted-foreground italic">
          Columns that don&apos;t match Person fields become custom fields. Set a name and type for
          each, like Append.
        </span>
      </div>
      {columns.map((col, i) => (
        <div
          key={col.sourceColumn}
          className="flex flex-col gap-2 rounded-md border border-border p-3"
        >
          <div className="flex flex-col gap-1.5">
            <label className="text-sm text-muted-foreground">Source name</label>
            <span className="w-fit max-w-full truncate rounded-md bg-muted px-2.5 py-1 text-sm">
              {col.sourceHeader}
            </span>
          </div>
          <div className="flex flex-col gap-1.5">
            <label className="text-sm text-muted-foreground">Field name</label>
            <Input
              value={col.label}
              onChange={(e) => update(i, { label: e.target.value })}
              placeholder={col.sourceHeader}
              disabled={disabled}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <label className="text-sm text-muted-foreground">Type</label>
            <ChoiceButtons
              options={FIELD_TYPE_OPTIONS}
              value={col.fieldType}
              onChange={(fieldType: CustomFieldType) => update(i, { fieldType })}
              disabled={disabled}
            />
            <span className="text-sm text-muted-foreground italic">
              {FIELD_TYPE_HELP[col.fieldType]}
            </span>
          </div>
        </div>
      ))}
    </div>
  );
}

function ChoiceButtons<T extends string>({
  options,
  value,
  onChange,
  disabled,
}: {
  options: ReadonlyArray<{ value: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex flex-wrap gap-1.5">
      {options.map((o) => (
        <button
          type="button"
          key={o.value}
          onClick={() => onChange(o.value)}
          disabled={disabled}
          className={cn(
            "rounded-md border border-border px-2.5 py-1 text-sm disabled:cursor-not-allowed enabled:active:translate-y-px",
            value === o.value ? "bg-foreground/10" : "bg-background enabled:hover:bg-muted",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function SourceFileButton({
  file,
  disabled,
  autoFocus,
  onPick,
}: {
  file: File | null;
  disabled: boolean;
  autoFocus?: boolean;
  onPick: (file: File | null) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        className="hidden"
        onChange={(e) => {
          onPick(e.target.files?.[0] ?? null);
          e.target.value = "";
        }}
      />
      <Button
        type="button"
        variant="outline"
        className="justify-start disabled:opacity-100"
        disabled={disabled}
        autoFocus={autoFocus}
        onClick={() => inputRef.current?.click()}
      >
        <Icon name="upload" className="size-3.5 shrink-0" />
        <span className="truncate">{file ? file.name : "Choose a file..."}</span>
      </Button>
    </>
  );
}
