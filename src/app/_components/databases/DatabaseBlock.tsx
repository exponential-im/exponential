"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type NodeViewProps,
} from "@tiptap/react";
import { Button, UnstyledButton } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconLock, IconUpload } from "@tabler/icons-react";
import { api, type RouterOutputs } from "~/trpc/react";
import { useWorkspace } from "~/providers/WorkspaceProvider";
import { DatabaseNode } from "~/lib/prd/database-node";
import { refreshCachedAttrs } from "~/lib/prd/cache-refresh";
import { buildPageEditorPath } from "~/lib/pages/page-path";
import { usePageEditorContext } from "~/app/_components/pages/PageEditorContext";
import { resolveView, type DatabaseViewSettings, type PropertyDef, type ViewLayout } from "~/lib/databases/schema";
import type { PickerUser } from "~/app/_components/shared/PersonPicker";
import { DatabaseTable } from "./DatabaseTable";
import type { PropertyDraft } from "./PropertyEditorPopover";
import { ViewControls } from "./ViewControls";
import { LAYOUT_LABEL, nextViewName, ViewTabs } from "./ViewTabs";
import { CsvImportDialog } from "./CsvImportDialog";
import { SealRoundDialog } from "./rounds/SealRoundDialog";
import { RoundBanner } from "./rounds/RoundBanner";
import { SealedCell, type SealedCellContext } from "./rounds/SealedCell";
import type { RelationTarget } from "~/lib/databases/relations";
import styles from "./DatabaseBlock.module.css";

/** Rows the block loads at once; the saved view pages beyond this (load more arrives with the view controls). */
export const BLOCK_ROW_LIMIT = 200;

type RowsPage = RouterOutputs["database"]["listRows"];
type Row = RowsPage["rows"][number];

/**
 * Interactive node view for the {@link DatabaseNode} block (ADR-0078): the
 * database's table, read from `database.get` and `database.listRows` through
 * the named view the node's `viewId` names, else the first (ADR-0089). The
 * view tabs switch it — a real edit of the node that saves the page; a reader
 * who cannot edit switches locally. The node carries only the id and a cached `name`; the
 * schema, view and rows live in the database, so a cell edit never touches
 * the document — it goes to `database.updateRow`, optimistically applied to
 * the cached rows and rolled back (with the server's reason, which names the
 * property) if refused. While the doc is editable the live name is synced
 * back into the attr so the atom's fallback rendering stays current.
 */
function DatabaseBlock({ node, editor, getPos, selected, updateAttributes }: NodeViewProps) {
  const databaseId = node.attrs.databaseId as string | null;
  const cachedName = (node.attrs.name as string | null) ?? "Database";
  const pageCtx = usePageEditorContext();
  const { workspace } = useWorkspace();
  const workspaceSlug = pageCtx?.workspaceSlug ?? workspace?.slug ?? null;
  const workspaceId = pageCtx?.workspaceId ?? workspace?.id ?? null;
  const editable = pageCtx?.editable ?? editor.isEditable;
  const utils = api.useUtils();
  /** A reader's own tab choice; editors switch the node itself. */
  const [localViewId, setLocalViewId] = useState<string | null>(null);
  const viewIdAttr = (editable ? null : localViewId) ?? (node.attrs.viewId as string | null);

  // Members by id for person and created-by cells — one shared query per
  // workspace, the same one PersonPicker reads.
  const { data: members } = api.workspace.listMembers.useQuery(
    { workspaceId: workspaceId ?? "" },
    { enabled: !!workspaceId, staleTime: 60_000 },
  );
  const people = useMemo(() => {
    const map = new Map<string, PickerUser>();
    for (const m of members ?? []) map.set(m.id, { id: m.id, name: m.name, email: m.email, image: m.image });
    return map;
  }, [members]);

  // What a new relation property may point at: the workspace's databases
  // the editor can read, in the header's property editor.
  const { data: relatable } = api.database.listInWorkspace.useQuery(
    { workspaceId: workspaceId ?? "" },
    { enabled: !!workspaceId && editable, staleTime: 60_000 },
  );
  const relatableDatabases = useMemo(
    () => relatable?.map((d) => ({ id: d.id, name: d.name, pageTitle: d.page.title })),
    [relatable],
  );

  const rowsKey = { id: databaseId ?? "", ...(viewIdAttr ? { viewId: viewIdAttr } : {}), limit: BLOCK_ROW_LIMIT };
  const databaseQuery = api.database.get.useQuery(
    { id: databaseId ?? "" },
    { enabled: !!databaseId, retry: false },
  );
  // Pages of rows through the block's view; "Load more" fetches the next.
  const rowsQuery = api.database.listRows.useInfiniteQuery(rowsKey, {
    enabled: !!databaseId,
    retry: false,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rowPages = rowsQuery.data?.pages;
  const rows = useMemo(() => rowPages?.flatMap((p) => p.rows) ?? [], [rowPages]);
  const columns = rowPages?.[0]?.columns;
  const updateRow = api.database.updateRow.useMutation();
  const createRow = api.database.createRow.useMutation();
  const addProperty = api.database.addProperty.useMutation();
  const updateProperty = api.database.updateProperty.useMutation();
  const removeProperty = api.database.removeProperty.useMutation();
  const updateDatabase = api.database.update.useMutation();
  const addView = api.database.addView.useMutation();
  const updateView = api.database.updateView.useMutation();
  const removeView = api.database.removeView.useMutation();
  const [renaming, setRenaming] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  /** A row the toolbar's "New" made, whose title the table opens for typing. */
  const [newRowId, setNewRowId] = useState<string | null>(null);
  const database = databaseQuery.data;
  const liveName = database?.name;
  /** The view this block shows: the node's, or the first when it names none (or a deleted one). */
  const activeView = database ? resolveView(database.views, viewIdAttr) : undefined;

  useEffect(() => {
    if (editor.isEditable && liveName && liveName !== cachedName) {
      // A cache refresh, not an edit: it must not autosave the page.
      refreshCachedAttrs(editor, getPos, { name: liveName });
    }
  }, [editor, editor.isEditable, liveName, cachedName, getPos]);

  /** Edit the cached rows across every loaded page; `append` adds to the last page. */
  const setRows = useCallback(
    (update: (rows: Row[]) => Row[], append?: Row) => {
      utils.database.listRows.setInfiniteData(rowsKey, (old) => {
        if (!old) return old;
        const pages = old.pages.map((page) => ({ ...page, rows: update(page.rows) }));
        if (append && pages.length) {
          const last = pages[pages.length - 1]!;
          pages[pages.length - 1] = { ...last, rows: [...last.rows, append] };
        }
        return { ...old, pages };
      });
    },
    // rowsKey is rebuilt each render but only its id and view matter: a
    // block switched to another view must edit that view's cached rows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [utils, databaseId, viewIdAttr],
  );

  /**
   * Write one cell: apply it to the cached rows at once, confirm with the
   * server's row, roll back if refused. A relation cell arrives as its
   * picked targets: they show at once and their ids go to the server.
   */
  const writeCell = useCallback(
    async (rowId: string, propertyId: string, value: unknown) => {
      if (!database) return;
      const previous = utils.database.listRows.getInfiniteData(rowsKey);
      const isTitle = propertyId === database.titlePropertyId;
      const def = database.properties.find((p) => p.id === propertyId);
      const targets = def?.type === "relation" ? (value as RelationTarget[]) : null;
      setRows((rows) =>
        rows.map((row) =>
          row.id !== rowId
            ? row
            : isTitle
              ? { ...row, title: typeof value === "string" ? value : "" }
              : targets
                ? { ...row, relations: { ...row.relations, [propertyId]: targets } }
                : { ...row, values: { ...row.values, [propertyId]: value as Row["values"][string] } },
        ),
      );
      try {
        const saved = await updateRow.mutateAsync({
          rowId,
          values: { [propertyId]: targets ? targets.map((t) => t.id) : value },
        });
        setRows((rows) => rows.map((row) => (row.id === rowId ? saved : row)));
        void utils.page.get.invalidate({ id: rowId });
        // A two-way relation moved the other database's reverse column too.
        const other = def?.relation?.targetDatabaseId;
        if (targets && other && other !== databaseId) {
          void utils.database.listRows.invalidate({ id: other });
        }
      } catch (error) {
        utils.database.listRows.setInfiniteData(rowsKey, previous);
        notifications.show({
          color: "red",
          title: "Not saved",
          message: error instanceof Error ? error.message : "The value was refused.",
        });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [database, databaseId, viewIdAttr, setRows, updateRow, utils],
  );

  /** The relation picker's data source: `database.searchTargets` for the property. */
  const searchRelation = useCallback(
    (def: PropertyDef, query: string) =>
      databaseId
        ? utils.database.searchTargets.fetch({ id: databaseId, propertyId: def.id, query })
        : Promise.resolve([]),
    [databaseId, utils],
  );

  /** Append an empty row and return its id so the table can open its title. */
  const addRow = useCallback(async () => {
    if (!databaseId) return null;
    try {
      const row = await createRow.mutateAsync({ id: databaseId, values: {} });
      setRows((rows) => rows, row);
      void utils.database.get.invalidate({ id: databaseId });
      return row.id;
    } catch (error) {
      notifications.show({
        color: "red",
        title: "Could not add a row",
        message: error instanceof Error ? error.message : "Please try again.",
      });
      return null;
    }
  }, [createRow, databaseId, setRows, utils]);

  /** After a schema change: fresh definition and columns, rows re-read through the view. */
  // Sealed answers (ADR-0092): the rounds on this database as the viewer may
  // see them, indexed by cell. The latest round on a cell wins. A revealed
  // `person` cell is an ordinary value again (the reveal copied it into the
  // row), unless its author may still change it.
  const [sealing, setSealing] = useState(false);
  const roundsQuery = api.database.getRounds.useQuery(
    { id: databaseId ?? "" },
    { enabled: !!databaseId, staleTime: 5_000 },
  );
  const roundsData = roundsQuery.data;
  const sealedCells = useMemo(() => {
    const map = new Map<string, SealedCellContext>();
    for (const round of roundsData?.rounds ?? []) {
      const firstProp = round.propertyIds[0];
      for (const [rowId, row] of Object.entries(round.rows)) {
        for (const propertyId of round.propertyIds) {
          const cell = row.cells[propertyId];
          if (!cell) continue;
          const answeredBy = round.answeredBy[propertyId]?.kind ?? "each";
          const key = `${rowId}\u0000${propertyId}`;
          const closed = round.closedAt !== null;
          if (cell.revealed && answeredBy === "person" && !(round.afterReveal === "CHANGE" && cell.isMine && !closed)) {
            map.delete(key);
            continue;
          }
          map.set(key, {
            roundId: round.id,
            roundName: round.name,
            viewerId: roundsData?.viewerId ?? "",
            anonymous: round.anonymous,
            answeredBy,
            afterReveal: round.afterReveal,
            revealScope: round.revealScope,
            closed,
            canManage: round.canManage,
            showRowActions: propertyId === firstProp,
            cell,
          });
        }
      }
    }
    return map;
  }, [roundsData]);
  const refreshRounds = useCallback(async () => {
    if (!databaseId) return;
    await Promise.all([
      utils.database.getRounds.invalidate({ id: databaseId }),
      utils.database.listRows.invalidate({ id: databaseId }),
    ]);
  }, [databaseId, utils]);
  const onRoundError = (e: { message: string }) =>
    notifications.show({ color: "red", title: "Sealed answers", message: e.message });
  const answerMutation = api.database.answer.useMutation({ onSettled: refreshRounds, onError: onRoundError });
  const submitMutation = api.database.submitRound.useMutation({ onSettled: refreshRounds, onError: onRoundError });
  const revealMutation = api.database.revealRound.useMutation({ onSettled: refreshRounds, onError: onRoundError });
  const revoteMutation = api.database.revoteRow.useMutation({ onSettled: refreshRounds, onError: onRoundError });
  const closeMutation = api.database.closeRound.useMutation({ onSettled: refreshRounds, onError: onRoundError });
  const personName = useCallback(
    (id: string) => {
      const p = people.get(id);
      return p?.name ?? p?.email ?? "Someone";
    },
    [people],
  );
  const renderSealedCell = useCallback(
    (row: { id: string }, def: PropertyDef) => {
      const ctx = sealedCells.get(`${row.id}\u0000${def.id}`);
      if (!ctx) return null;
      return (
        <SealedCell
          def={def}
          ctx={ctx}
          display={{ personName }}
          onAnswer={(value) => answerMutation.mutate({ roundId: ctx.roundId, rowId: row.id, propertyId: def.id, value })}
          onRevealRow={() => revealMutation.mutate({ roundId: ctx.roundId, rowId: row.id })}
          onRevote={() => revoteMutation.mutate({ roundId: ctx.roundId, rowId: row.id })}
        />
      );
    },
    [sealedCells, personName, answerMutation, revealMutation, revoteMutation],
  );
  const openRounds = (roundsData?.rounds ?? []).filter((r) => r.closedAt === null);

  const refetchSchema = useCallback(async () => {
    if (!databaseId) return;
    await Promise.all([
      utils.database.get.invalidate({ id: databaseId }),
      utils.database.listRows.invalidate({ id: databaseId }),
    ]);
  }, [databaseId, utils]);

  const failed = (title: string, error: unknown) =>
    notifications.show({
      color: "red",
      title,
      message: error instanceof Error ? error.message : "Please try again.",
    });

  const onAddProperty = useCallback(
    async (draft: PropertyDraft) => {
      if (!databaseId || draft.type === "title") return;
      if (draft.type === "relation" && !draft.relation) return;
      try {
        const result = await addProperty.mutateAsync({ id: databaseId, ...draft, type: draft.type });
        await refetchSchema();
        // A two-way relation gave the other database a column: its block, if
        // it is on this page, re-reads too.
        if (result.reverse) {
          await Promise.all([
            utils.database.get.invalidate({ id: result.reverse.databaseId }),
            utils.database.listRows.invalidate({ id: result.reverse.databaseId }),
          ]);
        }
      } catch (error) {
        failed("Could not add the property", error);
      }
    },
    [addProperty, databaseId, refetchSchema, utils],
  );

  const onUpdateProperty = useCallback(
    async (def: PropertyDef, draft: PropertyDraft) => {
      if (!databaseId) return;
      try {
        await updateProperty.mutateAsync({
          id: databaseId,
          propertyId: def.id,
          name: draft.name,
          ...(draft.type !== def.type && draft.type !== "title" && draft.type !== "relation" ? { type: draft.type } : {}),
          ...(draft.options ? { options: draft.options } : {}),
        });
        await refetchSchema();
      } catch (error) {
        failed("Could not save the property", error);
      }
    },
    [databaseId, refetchSchema, updateProperty],
  );

  const onRemoveProperty = useCallback(
    async (def: PropertyDef) => {
      if (!databaseId) return;
      try {
        const result = await removeProperty.mutateAsync({ id: databaseId, propertyId: def.id });
        await refetchSchema();
        // A two-way relation took its reverse column with it.
        if (result.reverse) {
          await Promise.all([
            utils.database.get.invalidate({ id: result.reverse.databaseId }),
            utils.database.listRows.invalidate({ id: result.reverse.databaseId }),
          ]);
        }
      } catch (error) {
        failed("Could not remove the property", error);
      }
    },
    [databaseId, refetchSchema, removeProperty, utils],
  );

  /** Add one option to a select property from a cell; existing options keep their ids. */
  const onCreateOption = useCallback(
    async (def: PropertyDef, optionName: string) => {
      if (!databaseId) return null;
      try {
        const result = await updateProperty.mutateAsync({
          id: databaseId,
          propertyId: def.id,
          options: [...(def.options ?? []), { name: optionName }],
        });
        await refetchSchema();
        return (
          result.property.options?.find((o) => o.name.trim().toLowerCase() === optionName.trim().toLowerCase())?.id ??
          null
        );
      } catch (error) {
        failed("Could not add the option", error);
        return null;
      }
    },
    [databaseId, refetchSchema, updateProperty],
  );

  /** Save this block's view (only it — other views are untouched), then re-read rows through it. */
  const saveView = useCallback(
    async (next: DatabaseViewSettings) => {
      if (!databaseId || !activeView) return;
      const viewId = activeView.id;
      // Show the new view at once; the server's copy replaces it on refetch.
      utils.database.get.setData({ id: databaseId }, (old) => {
        if (!old) return old;
        const views = old.views.map((v) => (v.id === viewId ? { ...v, ...next } : v));
        return { ...old, views, view: views[0]! };
      });
      try {
        await updateView.mutateAsync({
          id: databaseId,
          viewId,
          patch: { ...next, sort: next.sort ?? null },
        });
        await refetchSchema();
      } catch (error) {
        await utils.database.get.invalidate({ id: databaseId });
        failed("Could not save the view", error);
      }
    },
    [activeView, databaseId, refetchSchema, updateView, utils],
  );

  /** Point this block at another view: an edit of the node (saved with the page), or a reader's local choice. */
  const selectView = useCallback(
    (viewId: string | null) => {
      if (editable) updateAttributes({ viewId });
      else setLocalViewId(viewId);
    },
    [editable, updateAttributes],
  );

  const onAddView = async (layout: ViewLayout, copyFrom?: string) => {
    if (!databaseId || !database) return;
    const source = copyFrom ? database.views.find((v) => v.id === copyFrom) : undefined;
    const name = nextViewName(database.views, source ? `${source.name} copy` : LAYOUT_LABEL[layout]);
    try {
      const result = await addView.mutateAsync({ id: databaseId, name, layout, ...(copyFrom ? { copyFrom } : {}) });
      utils.database.get.setData({ id: databaseId }, (old) => (old ? { ...old, views: result.database.views } : old));
      selectView(result.view.id);
      await utils.database.get.invalidate({ id: databaseId });
    } catch (error) {
      failed("Could not add the view", error);
    }
  };

  const onRenameView = async (viewId: string, viewName: string) => {
    if (!databaseId) return;
    try {
      await updateView.mutateAsync({ id: databaseId, viewId, patch: { name: viewName } });
      await utils.database.get.invalidate({ id: databaseId });
    } catch (error) {
      failed("Could not rename the view", error);
    }
  };

  const onDeleteView = async (viewId: string) => {
    if (!databaseId) return;
    try {
      await removeView.mutateAsync({ id: databaseId, viewId });
      // This block falls back to the first view; any other block showing it does too.
      if (viewIdAttr === viewId) selectView(null);
      await refetchSchema();
    } catch (error) {
      failed("Could not delete the view", error);
    }
  };

  const commitName = async () => {
    const next = renaming?.trim();
    setRenaming(null);
    if (!databaseId || !next || next === liveName) return;
    try {
      await updateDatabase.mutateAsync({ id: databaseId, name: next });
      await utils.database.get.invalidate({ id: databaseId });
    } catch (error) {
      failed("Could not rename the database", error);
    }
  };

  const name = liveName ?? cachedName;
  const rowCount = database?.rowCount;

  let body: React.ReactNode;
  if (!databaseId) {
    body = <div className={styles.state}>This block points at no database.</div>;
  } else if (databaseQuery.isError) {
    body = (
      <div className={styles.state}>
        {databaseQuery.error.data?.code === "NOT_FOUND"
          ? "This database was deleted."
          : "This database could not be loaded."}
      </div>
    );
  } else if (!database || !columns) {
    body = <div className={styles.state}>Loading…</div>;
  } else {
    body = (
      <DatabaseTable
        database={database}
        rows={rows}
        columns={columns}
        view={activeView}
        onReorderColumns={(propertyIds) => activeView && void saveView({ ...activeView, propertyOrder: propertyIds })}
        onResizeColumn={(propertyId, width) =>
          activeView &&
          void saveView({ ...activeView, columnWidths: { ...activeView.columnWidths, [propertyId]: width } })
        }
        hasMore={rowsQuery.hasNextPage}
        isLoadingMore={rowsQuery.isFetchingNextPage}
        onLoadMore={() => void rowsQuery.fetchNextPage()}
        rowHref={workspaceSlug ? (rowId) => buildPageEditorPath(workspaceSlug, rowId) : undefined}
        workspaceId={workspaceId}
        people={people}
        editable={editable}
        onWriteCell={writeCell}
        onCreateRow={addRow}
        onAddProperty={onAddProperty}
        onUpdateProperty={onUpdateProperty}
        onRemoveProperty={onRemoveProperty}
        relatableDatabases={relatableDatabases}
        onSearchRelation={searchRelation}
        onCreateOption={onCreateOption}
        editTitleOf={newRowId}
        renderSealedCell={sealedCells.size > 0 ? renderSealedCell : undefined}
      />
    );
  }

  return (
    <NodeViewWrapper
      data-type="database"
      data-database-id={databaseId ?? undefined}
      className={styles.block}
      data-selected={selected ? "true" : "false"}
      aria-busy={updateRow.isPending}
      contentEditable={false}
    >
      <div className={styles.titleRow}>
        {renaming !== null ? (
          <input
            className={`${styles.name} ${styles.nameInput}`}
            value={renaming}
            autoFocus
            aria-label="Database name"
            onChange={(e) => setRenaming(e.target.value)}
            onBlur={() => void commitName()}
            onKeyDown={(e) => {
              if (e.key === "Enter") void commitName();
              if (e.key === "Escape") setRenaming(null);
              e.stopPropagation();
            }}
          />
        ) : (
          <span
            className={styles.name}
            role={editable ? "button" : undefined}
            tabIndex={editable ? 0 : undefined}
            title={editable ? "Rename" : undefined}
            onClick={() => editable && setRenaming(name)}
            onKeyDown={(e) => {
              if (editable && e.key === "Enter") setRenaming(name);
            }}
          >
            {name}
          </span>
        )}
      </div>
      <div className={styles.header}>
        {database && activeView ? (
          <ViewTabs
            views={database.views}
            activeViewId={activeView.id}
            editable={editable}
            onSelect={(viewId) => selectView(viewId)}
            onRename={(viewId, viewName) => void onRenameView(viewId, viewName)}
            onDuplicate={(viewId) => {
              const source = database.views.find((v) => v.id === viewId);
              void onAddView(source?.layout ?? "table", viewId);
            }}
            onDelete={(viewId) => void onDeleteView(viewId)}
            onAdd={(layout) => void onAddView(layout)}
          />
        ) : null}
        {typeof rowCount === "number" ? (
          <span className={styles.meta}>
            {rowCount} row{rowCount === 1 ? "" : "s"}
          </span>
        ) : null}
        {database && activeView && editable ? (
          <ViewControls
            properties={database.properties}
            view={activeView}
            onChangeView={(next) => void saveView(next)}
            onSearchRelation={searchRelation}
          />
        ) : null}
        {database && editable && databaseId ? (
          <UnstyledButton
            className={styles.controlButton}
            aria-label="Seal answers"
            title="Seal answers: people answer before they see each other's answers"
            onClick={(e) => {
              e.stopPropagation();
              setSealing(true);
            }}
          >
            <IconLock size={16} stroke={1.5} />
          </UnstyledButton>
        ) : null}
        {database && editable && databaseId ? (
          <UnstyledButton
            className={styles.controlButton}
            aria-label="Import CSV"
            title="Import rows from a CSV"
            onClick={(e) => {
              e.stopPropagation();
              setImporting(true);
            }}
          >
            <IconUpload size={16} stroke={1.5} />
          </UnstyledButton>
        ) : null}
        {database && editable && databaseId ? (
          <Button
            size="xs"
            color="brand"
            ml={4}
            loading={createRow.isPending}
            onClick={(e) => {
              e.stopPropagation();
              void addRow().then((id) => setNewRowId(id));
            }}
          >
            New
          </Button>
        ) : null}
      </div>
      {roundsData
        ? openRounds.map((round) => (
            <RoundBanner
              key={round.id}
              round={round}
              viewerId={roundsData.viewerId}
              personName={personName}
              busy={submitMutation.isPending || revealMutation.isPending || closeMutation.isPending}
              onSubmit={() => submitMutation.mutate({ roundId: round.id })}
              onReveal={() => revealMutation.mutate({ roundId: round.id })}
              onClose={() => closeMutation.mutate({ roundId: round.id })}
            />
          ))
        : null}
      {body}
      {database && databaseId && editable ? (
        <SealRoundDialog
          opened={sealing}
          onClose={() => setSealing(false)}
          databaseId={databaseId}
          properties={database.properties}
          people={people}
          onCreated={() => void refreshRounds()}
        />
      ) : null}
      {database && databaseId ? (
        <CsvImportDialog
          databaseId={databaseId}
          properties={database.properties}
          opened={importing}
          onClose={() => setImporting(false)}
          onImported={refetchSchema}
        />
      ) : null}
    </NodeViewWrapper>
  );
}

/** The {@link DatabaseNode} with the table view attached — what the live editor uses. */
export const DatabaseWithView = DatabaseNode.extend({
  addNodeView() {
    return ReactNodeViewRenderer(DatabaseBlock);
  },
});
