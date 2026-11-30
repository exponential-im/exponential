"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Menu, UnstyledButton } from "@mantine/core";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { PropertyValue } from "~/lib/databases/properties";
import {
  COMPUTED_PROPERTY_TYPES,
  type DatabaseView,
  type DatabaseViewSettings,
  type PropertyDef,
  type TotalFunction,
} from "~/lib/databases/schema";
import { computedValue, displayValue, type DisplayContext } from "~/lib/databases/display";
import { IconFile, IconPlus } from "@tabler/icons-react";
import { TextCell } from "./cells/TextCell";
import { CheckboxCell } from "./cells/CheckboxCell";
import { SelectCell } from "./cells/SelectCell";
import { DateCell } from "./cells/DateCell";
import { PersonCell } from "./cells/PersonCell";
import { RelationCell } from "./cells/RelationCell";
import type { RelationTarget, RowRelations } from "~/lib/databases/relations";
import type { PickerUser } from "~/app/_components/shared/PersonPicker";
import { PropertyEditorPopover, type PropertyDraft, type RelatableDatabase } from "./PropertyEditorPopover";
import { ADD_COLUMN_WIDTH, PROPERTY_TYPE_ICONS, columnWidth } from "./propertyMeta";
import styles from "./DatabaseBlock.module.css";

/** The slice of a database the table needs. */
export interface DatabaseTableDefinition {
  properties: PropertyDef[];
  titlePropertyId: string;
}

/** A row as `database.listRows` returns it. */
export interface DatabaseTableRow {
  id: string;
  title: string;
  values: Record<string, PropertyValue | null>;
  /** Relation targets by property id, resolved by the server. */
  relations?: RowRelations;
  createdById: string;
  createdAt: Date | string;
  updatedAt: Date | string;
}

interface DatabaseTableProps {
  database: DatabaseTableDefinition;
  rows: DatabaseTableRow[];
  /** Visible property ids in view order (from `listRows`). */
  columns: string[];
  /** Where a row's title links; absent → plain text. */
  rowHref?: (rowId: string) => string;
  display?: DisplayContext;
  /** The workspace whose members person cells offer. */
  workspaceId?: string | null;
  /** Workspace members by id, for person and created-by cells. */
  people?: ReadonlyMap<string, PickerUser>;
  /** Cells edit in place and a "+ New" line appends rows. */
  editable?: boolean;
  /** Write one cell. The title property's value is the row title. */
  onWriteCell?: (rowId: string, propertyId: string, value: unknown) => void | Promise<void>;
  /** Append a row; resolve with its id so the table can start editing its title. */
  onCreateRow?: () => Promise<string | null | undefined> | string | null | undefined;
  /** Schema edits from the header; absent → the header is static. */
  onAddProperty?: (draft: PropertyDraft) => Promise<void> | void;
  onUpdateProperty?: (def: PropertyDef, draft: PropertyDraft) => Promise<void> | void;
  onRemoveProperty?: (def: PropertyDef) => Promise<void> | void;
  /** Databases a new relation property may point at; absent → no relation type offered. */
  relatableDatabases?: RelatableDatabase[];
  /** The relation picker's search; absent → relation cells are read-only. */
  onSearchRelation?: (def: PropertyDef, query: string) => Promise<RelationTarget[]>;
  /** Add a select option from a cell and resolve with its id. */
  onCreateOption?: (def: PropertyDef, name: string) => Promise<string | null>;
  /** The saved view, for column widths and which columns have totals. */
  view?: DatabaseViewSettings & Partial<Pick<DatabaseView, "totals">>;
  /** Column totals over every matching row, by property id (ADR-0089 §4). */
  totals?: Record<string, number | null>;
  /** Set or clear a column's total; absent → the footer is read-only. */
  onChangeTotal?: (propertyId: string, fn: TotalFunction | null) => void;
  /** Drag a header to reorder; absent → headers are fixed. */
  onReorderColumns?: (propertyIds: string[]) => void;
  /** Drag a header's edge to resize; absent → no handles. */
  onResizeColumn?: (propertyId: string, width: number) => void;
  /** More rows exist past the ones shown. */
  hasMore?: boolean;
  isLoadingMore?: boolean;
  onLoadMore?: () => void;
  /** Open this row's title for typing once it is in `rows` (the toolbar's "New"). */
  editTitleOf?: string | null;
}

/** How each total reads in the footer. */
export const TOTAL_LABELS = { count: "Count", sum: "Sum", avg: "Average", min: "Min", max: "Max" } as const;

/** A total as the footer shows it: grouped thousands, at most two decimals. */
export function formatTotal(value: number): string {
  return value.toLocaleString("en", { maximumFractionDigits: 2 });
}

/** A footer cell's menu: no total, a count, or — on a number or formula — sum, average, min or max. */
function TotalPicker({
  def,
  current,
  onChange,
  children,
}: {
  def: PropertyDef;
  current: TotalFunction | null;
  onChange: (fn: TotalFunction | null) => void;
  children: React.ReactNode;
}) {
  const numeric = def.type === "number" || def.type === "formula";
  const choices: TotalFunction[] = numeric ? ["count", "sum", "avg", "min", "max"] : ["count"];
  return (
    <Menu position="top-end" withinPortal shadow="md">
      <Menu.Target>
        <UnstyledButton className={styles.totalButton} aria-label={`Total for ${def.name}`}>
          {children}
        </UnstyledButton>
      </Menu.Target>
      <Menu.Dropdown>
        <Menu.Item onClick={() => onChange(null)} rightSection={current === null ? "✓" : null}>
          None
        </Menu.Item>
        {choices.map((fn) => (
          <Menu.Item key={fn} onClick={() => onChange(fn)} rightSection={current === fn ? "✓" : null}>
            {TOTAL_LABELS[fn]}
          </Menu.Item>
        ))}
      </Menu.Dropdown>
    </Menu>
  );
}

/** A header cell that drags to reorder and whose right edge drags to resize. */
function HeaderCell({
  def,
  width,
  sortable,
  onResize,
  children,
  className,
}: {
  def: PropertyDef;
  width: number;
  sortable: boolean;
  onResize?: (width: number) => void;
  children: React.ReactNode;
  className?: string;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: def.id,
    disabled: !sortable,
  });
  const [resizing, setResizing] = useState(false);
  const thRef = useRef<HTMLTableCellElement | null>(null);

  const startResize = (e: React.PointerEvent) => {
    if (!onResize || !thRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startWidth = thRef.current.getBoundingClientRect().width;
    // The table is as wide as its columns, so it grows and shrinks with the drag.
    const table = thRef.current.closest("table");
    const startTableWidth = table?.getBoundingClientRect().width ?? 0;
    setResizing(true);
    const move = (ev: PointerEvent) => {
      const next = Math.max(40, Math.min(1200, Math.round(startWidth + ev.clientX - startX)));
      if (thRef.current) thRef.current.style.width = `${next}px`;
      if (table) table.style.width = `${startTableWidth + next - startWidth}px`;
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setResizing(false);
      onResize(Math.max(40, Math.min(1200, Math.round(startWidth + ev.clientX - startX))));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <th
      ref={(el) => {
        setNodeRef(el);
        thRef.current = el;
      }}
      scope="col"
      className={className}
      data-property-id={def.id}
      data-dragging={isDragging ? "true" : "false"}
      style={{
        width: `${width}px`,
        transform: CSS.Translate.toString(transform),
        transition,
      }}
      // dnd-kit's attributes include `role="button"`, which would strip the
      // header's table semantics; the th stays a columnheader and keeps the
      // drag handle's keyboard affordance (tabIndex, aria-roledescription).
      {...(sortable ? { ...attributes, ...listeners, role: undefined } : {})}
    >
      {children}
      {onResize ? (
        <span
          className={styles.resizeHandle}
          data-resizing={resizing ? "true" : "false"}
          role="separator"
          aria-orientation="vertical"
          aria-label={`Resize ${def.name}`}
          onPointerDown={startResize}
          onClick={(e) => e.stopPropagation()}
        />
      ) : null}
    </th>
  );
}

interface EditingCell {
  rowId: string;
  propertyId: string;
  /** The keystroke that opened the cell, typed into it. */
  initial?: string;
}

/** Cell types that open an inline text editor. Others edit in their own way or not at all. */
const TEXT_EDITED = new Set(["title", "text", "number", "url"]);
/** Never written by a cell: derived from the row page, or a formula. */
const READ_ONLY: ReadonlySet<string> = COMPUTED_PROPERTY_TYPES;

function isEditableType(def: PropertyDef): boolean {
  return !READ_ONLY.has(def.type);
}

/**
 * The table a database block renders (ADR-0078 §6): one column per visible
 * property in view order, one line per row, the title linking to the row
 * page. When `editable`, cells edit in place — click a cell to select it,
 * Enter or typing to edit, Enter/Tab/blur to commit, Escape to cancel, arrow
 * keys to move — and the "+ New" line appends a row and opens its title.
 */
export function DatabaseTable({
  database,
  rows,
  columns,
  rowHref,
  display,
  workspaceId,
  people,
  editable = false,
  onWriteCell,
  onCreateRow,
  onAddProperty,
  onUpdateProperty,
  onRemoveProperty,
  relatableDatabases,
  onSearchRelation,
  onCreateOption,
  view,
  onReorderColumns,
  onResizeColumn,
  hasMore = false,
  totals,
  onChangeTotal,
  isLoadingMore = false,
  onLoadMore,
  editTitleOf,
}: DatabaseTableProps) {
  const byId = new Map(database.properties.map((p) => [p.id, p]));
  const visible = columns.map((id) => byId.get(id)).filter((p): p is PropertyDef => !!p);
  const [editing, setEditing] = useState<EditingCell | null>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const canEdit = editable && !!onWriteCell;
  const canEditSchema = editable && !!onUpdateProperty;
  const canReorder = editable && !!onReorderColumns;
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const onDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id || !onReorderColumns) return;
    const ids = visible.map((p) => p.id);
    const from = ids.indexOf(String(active.id));
    const to = ids.indexOf(String(over.id));
    if (from < 0 || to < 0) return;
    const reorderedVisible = arrayMove(ids, from, to);
    // Hidden properties keep their place after the visible ones, so the
    // saved order names every property.
    const hiddenIds = database.properties.map((p) => p.id).filter((id) => !ids.includes(id));
    onReorderColumns([...reorderedVisible, ...hiddenIds]);
  };
  const peopleById = people ?? new Map<string, PickerUser>();
  const displayCtx: DisplayContext = {
    personName: (id) => {
      const user = peopleById.get(id);
      return user ? (user.name ?? user.email ?? undefined) : display?.personName?.(id);
    },
    ...display,
  };

  // The toolbar's "New" made a row: open its title. The block appends the
  // row to the cached rows before handing over its id, so it is here now.
  // Each request is tried once: a row the view does not show is not waited
  // for, so its title can never pop open later (after a filter change, say).
  const handledTitleRef = useRef<string | null>(null);
  useEffect(() => {
    if (!editTitleOf || handledTitleRef.current === editTitleOf) return;
    handledTitleRef.current = editTitleOf;
    if (rows.some((r) => r.id === editTitleOf)) {
      setEditing({ rowId: editTitleOf, propertyId: database.titlePropertyId });
    }
    // Only a new request runs this; row updates must not re-try an old one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editTitleOf]);

  // A row that vanished (deleted, filtered out) ends any edit on it.
  useEffect(() => {
    if (editing && !rows.some((r) => r.id === editing.rowId)) setEditing(null);
  }, [editing, rows]);

  const focusCell = useCallback((rowIndex: number, colIndex: number) => {
    const cell = tableRef.current?.querySelector<HTMLTableCellElement>(
      `td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`,
    );
    cell?.focus();
  }, []);

  const commit = (rowId: string, def: PropertyDef, value: unknown) => {
    setEditing(null);
    void onWriteCell?.(rowId, def.id, value);
  };

  const startEditing = (row: DatabaseTableRow, def: PropertyDef, initial?: string) => {
    if (!canEdit || !isEditableType(def)) return;
    if (!TEXT_EDITED.has(def.type)) return; // checkboxes flip, selects open their own picker
    setEditing({ rowId: row.id, propertyId: def.id, initial });
  };

  const onCellKeyDown = (
    e: React.KeyboardEvent<HTMLTableCellElement>,
    row: DatabaseTableRow,
    def: PropertyDef,
    rowIndex: number,
    colIndex: number,
  ) => {
    if (editing) return; // the input owns the keys while open
    switch (e.key) {
      case "ArrowRight":
        e.preventDefault();
        focusCell(rowIndex, colIndex + 1);
        return;
      case "ArrowLeft":
        e.preventDefault();
        focusCell(rowIndex, colIndex - 1);
        return;
      case "ArrowDown":
        e.preventDefault();
        focusCell(rowIndex + 1, colIndex);
        return;
      case "ArrowUp":
        e.preventDefault();
        focusCell(rowIndex - 1, colIndex);
        return;
      case "Enter":
      case "F2":
        if (!canEdit) return;
        if (def.type === "checkbox") {
          e.preventDefault();
          commit(row.id, def, row.values[def.id] !== true);
        } else if (
          def.type === "select" ||
          def.type === "multiSelect" ||
          def.type === "date" ||
          def.type === "person" ||
          def.type === "relation"
        ) {
          // The pill button inside the cell opens the picker on Enter.
          e.currentTarget.querySelector<HTMLButtonElement>("button")?.click();
        } else {
          e.preventDefault();
          startEditing(row, def);
        }
        return;
      case " ":
        if (canEdit && def.type === "checkbox") {
          e.preventDefault();
          commit(row.id, def, row.values[def.id] !== true);
        }
        return;
      default:
        // A printable key starts editing with that character, as in a spreadsheet.
        if (canEdit && TEXT_EDITED.has(def.type) && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault();
          startEditing(row, def, e.key);
        }
    }
  };

  const handleCreateRow = async () => {
    if (!onCreateRow) return;
    const id = await onCreateRow();
    if (id) setEditing({ rowId: id, propertyId: database.titlePropertyId });
  };

  const renderCell = (row: DatabaseTableRow, def: PropertyDef) => {
    const isTitle = def.id === database.titlePropertyId || def.type === "title";
    const isEditing = editing?.rowId === row.id && editing.propertyId === def.id;
    const raw = isTitle ? row.title : (computedValue(def, row) ?? row.values[def.id]);
    const text = isTitle ? row.title || "Untitled" : displayValue(def, raw, displayCtx);

    if (def.type === "checkbox") {
      return (
        <CheckboxCell
          def={def}
          value={typeof raw === "boolean" ? raw : null}
          editable={canEdit}
          onCommit={(next) => commit(row.id, def, next)}
        />
      );
    }
    if (def.type === "date") {
      return (
        <DateCell
          def={def}
          value={typeof raw === "string" ? raw : null}
          editable={canEdit}
          onCommit={(next) => commit(row.id, def, next)}
        />
      );
    }
    if (def.type === "person" || def.type === "createdBy") {
      return (
        <PersonCell
          def={def}
          value={Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : null}
          workspaceId={workspaceId}
          people={peopleById}
          editable={canEdit && def.type === "person"}
          onCommit={(next) => commit(row.id, def, next)}
        />
      );
    }
    if (def.type === "relation") {
      return (
        <RelationCell
          def={def}
          targets={row.relations?.[def.id] ?? []}
          editable={canEdit}
          onCommit={(next) => commit(row.id, def, next)}
          onSearch={onSearchRelation ? (query) => onSearchRelation(def, query) : undefined}
        />
      );
    }
    if (def.type === "select" || def.type === "multiSelect") {
      return (
        <SelectCell
          def={def}
          value={typeof raw === "string" || Array.isArray(raw) ? raw : null}
          editable={canEdit}
          onCommit={(next) => commit(row.id, def, next)}
          onCreateOption={onCreateOption ? (name) => onCreateOption(def, name) : undefined}
        />
      );
    }
    if (isEditing && TEXT_EDITED.has(def.type)) {
      return (
        <TextCell
          def={def}
          value={isTitle ? row.title : typeof raw === "string" || typeof raw === "number" ? raw : null}
          display={text}
          editing
          initial={editing?.initial}
          onCommit={(next) => commit(row.id, def, next)}
          onCancel={() => setEditing(null)}
        />
      );
    }
    if (isTitle) {
      return (
        <span className={styles.titleInner}>
          <IconFile size={16} stroke={1.5} aria-hidden />
          {rowHref ? (
            <Link href={rowHref(row.id)} onClick={(e) => e.stopPropagation()}>
              {text}
            </Link>
          ) : (
            <span className={styles.cellText}>{text}</span>
          )}
        </span>
      );
    }
    if (TEXT_EDITED.has(def.type)) {
      return (
        <TextCell
          def={def}
          value={typeof raw === "string" || typeof raw === "number" ? raw : null}
          display={text}
          editing={false}
          onCommit={() => undefined}
          onCancel={() => undefined}
        />
      );
    }
    return <span className={styles.cellText}>{text}</span>;
  };

  const hasAddColumn = canEditSchema && !!onAddProperty;
  const tableWidth =
    visible.reduce((sum, def) => sum + columnWidth(def, view), 0) + (hasAddColumn ? ADD_COLUMN_WIDTH : 0);
  const headerLabel = (def: PropertyDef) => {
    const TypeIcon = PROPERTY_TYPE_ICONS[def.type];
    return (
      <span className={styles.headerLabel}>
        <TypeIcon size={16} stroke={1.5} aria-hidden />
        <span>{def.name}</span>
      </span>
    );
  };

  return (
    <div className={styles.tableWrap}>
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
      <table
        ref={tableRef}
        className={styles.table}
        style={{ width: `${tableWidth}px` }}
        data-editable={canEdit ? "true" : "false"}
      >
        <thead>
          <tr>
            <SortableContext items={visible.map((p) => p.id)} strategy={horizontalListSortingStrategy} disabled={!canReorder}>
            {visible.map((def) => (
              <HeaderCell
                key={def.id}
                def={def}
                width={columnWidth(def, view)}
                sortable={canReorder}
                onResize={editable && onResizeColumn ? (w) => onResizeColumn(def.id, w) : undefined}
              >
                {canEditSchema ? (
                  <PropertyEditorPopover
                    property={def}
                    target={headerLabel(def)}
                    onSubmit={(draft) => onUpdateProperty?.(def, draft)}
                    onRemove={onRemoveProperty && def.type !== "title" ? () => onRemoveProperty(def) : undefined}
                    properties={database.properties}
                  />
                ) : (
                  headerLabel(def)
                )}
              </HeaderCell>
            ))}
            </SortableContext>
            {canEditSchema && onAddProperty ? (
              <th scope="col" className={styles.addColumn} style={{ width: `${ADD_COLUMN_WIDTH}px` }}>
                <PropertyEditorPopover
                  target={<IconPlus size={16} stroke={1.5} aria-hidden />}
                  onSubmit={(draft) => onAddProperty(draft)}
                  relatableDatabases={relatableDatabases}
                  properties={database.properties}
                />
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 && !canEdit ? (
            <tr>
              <td className={styles.empty} colSpan={Math.max(visible.length, 1) + (canEditSchema && onAddProperty ? 1 : 0)}>
                No rows yet.
              </td>
            </tr>
          ) : (
            rows.map((row, rowIndex) => (
              <tr key={row.id} data-row-id={row.id}>
                {visible.map((def, colIndex) => {
                  const isTitle = def.id === database.titlePropertyId || def.type === "title";
                  const cellEditable = canEdit && isEditableType(def);
                  return (
                    <td
                      key={def.id}
                      className={`${styles.cell} ${isTitle ? styles.titleCell : ""}`}
                      data-row-index={rowIndex}
                      data-col-index={colIndex}
                      data-property-id={def.id}
                      data-editable={cellEditable ? "true" : "false"}
                      tabIndex={canEdit ? 0 : undefined}
                      onClick={(e) => {
                        if (!canEdit) return;
                        e.currentTarget.focus();
                      }}
                      onDoubleClick={() => startEditing(row, def)}
                      onKeyDown={(e) => onCellKeyDown(e, row, def, rowIndex, colIndex)}
                    >
                      {renderCell(row, def)}
                    </td>
                  );
                })}
                {canEditSchema && onAddProperty ? <td className={styles.addColumn} /> : null}
              </tr>
            ))
          )}
          {hasMore && onLoadMore ? (
            <tr className={styles.loadMore}>
              <td colSpan={Math.max(visible.length, 1) + (canEditSchema && onAddProperty ? 1 : 0)}>
                <button type="button" className={styles.newRowButton} disabled={isLoadingMore} onClick={onLoadMore}>
                  {isLoadingMore ? "Loading…" : "Load more"}
                </button>
              </td>
            </tr>
          ) : null}
          {canEdit && onCreateRow ? (
            <tr className={styles.newRow}>
              <td colSpan={Math.max(visible.length, 1) + (canEditSchema && onAddProperty ? 1 : 0)}>
                <button
                  type="button"
                  className={styles.newRowButton}
                  onClick={() => void handleCreateRow()}
                >
                  <IconPlus size={16} stroke={1.5} aria-hidden /> New page
                </button>
              </td>
            </tr>
          ) : null}
        </tbody>
        {(view?.totals && Object.keys(view.totals).length) || (canEditSchema && onChangeTotal) ? (
          <tfoot>
            <tr className={styles.totalsRow} data-testid="database-totals">
              {visible.map((def) => {
                const fn = view?.totals?.[def.id];
                const value = totals?.[def.id];
                const shown = fn ? (
                  <>
                    <span className={styles.totalLabel}>{TOTAL_LABELS[fn]}</span>{" "}
                    {value === null || value === undefined ? "—" : formatTotal(value)}
                  </>
                ) : null;
                return (
                  <td key={def.id} className={styles.totalCell} data-property-id={def.id}>
                    {canEditSchema && onChangeTotal ? (
                      <TotalPicker def={def} current={fn ?? null} onChange={(next) => onChangeTotal(def.id, next)}>
                        {shown ?? <span className={styles.totalPlaceholder}>Calculate</span>}
                      </TotalPicker>
                    ) : (
                      shown
                    )}
                  </td>
                );
              })}
              {canEditSchema && onAddProperty ? <td className={styles.addColumn} /> : null}
            </tr>
          </tfoot>
        ) : null}
      </table>
      </DndContext>
    </div>
  );
}
