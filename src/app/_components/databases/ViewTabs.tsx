"use client";

import { useState } from "react";
import { Menu, UnstyledButton } from "@mantine/core";
import {
  IconChevronDown,
  IconCopy,
  IconLayoutGrid,
  IconLayoutKanban,
  IconPencil,
  IconPlus,
  IconTable,
  IconTrash,
} from "@tabler/icons-react";

import {
  SUPPORTED_VIEW_LAYOUTS,
  VIEW_LAYOUTS,
  type DatabaseView,
  type ViewLayout,
} from "~/lib/databases/schema";
import styles from "./DatabaseBlock.module.css";

const LAYOUT_LABEL: Record<ViewLayout, string> = { table: "Table", board: "Board", gallery: "Gallery" };

function LayoutIcon({ layout }: { layout: ViewLayout }) {
  if (layout === "board") return <IconLayoutKanban size={16} stroke={1.5} aria-hidden />;
  if (layout === "gallery") return <IconLayoutGrid size={16} stroke={1.5} aria-hidden />;
  return <IconTable size={16} stroke={1.5} aria-hidden />;
}

/** A name for a new view of `layout` that no view has yet: "Table", "Table 2", … */
export function nextViewName(views: readonly Pick<DatabaseView, "name">[], base: string): string {
  const taken = new Set(views.map((v) => v.name.trim().toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base} ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

export interface ViewTabsProps {
  views: readonly DatabaseView[];
  /** The view this block shows. */
  activeViewId: string;
  /** Rename, duplicate, delete and add need edit access; switching never does. */
  editable: boolean;
  onSelect: (viewId: string) => void;
  onRename: (viewId: string, name: string) => void;
  onDuplicate: (viewId: string) => void;
  onDelete: (viewId: string) => void;
  onAdd: (layout: ViewLayout) => void;
}

/**
 * The view tabs on a database block (ADR-0089 §1): one tab per named view.
 * A click switches the block to that view; the active tab's menu renames,
 * duplicates or deletes it; "+" adds a view. The last view has no delete.
 */
export function ViewTabs({
  views,
  activeViewId,
  editable,
  onSelect,
  onRename,
  onDuplicate,
  onDelete,
  onAdd,
}: ViewTabsProps) {
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);

  const commitRename = () => {
    if (!renaming) return;
    const name = renaming.name.trim();
    const current = views.find((v) => v.id === renaming.id);
    setRenaming(null);
    if (name && current && name !== current.name) onRename(renaming.id, name);
  };

  return (
    <div className={styles.viewTabs} role="tablist" aria-label="Views">
      {views.map((view) => {
        const active = view.id === activeViewId;
        if (renaming?.id === view.id) {
          return (
            <input
              key={view.id}
              className={`${styles.viewTab} ${styles.viewTabInput}`}
              value={renaming.name}
              autoFocus
              aria-label="View name"
              onChange={(e) => setRenaming({ id: view.id, name: e.target.value })}
              onBlur={commitRename}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitRename();
                if (e.key === "Escape") setRenaming(null);
                e.stopPropagation();
              }}
            />
          );
        }
        const tab = (
          <UnstyledButton
            key={view.id}
            role="tab"
            aria-selected={active}
            className={styles.viewTab}
            data-active={active ? "true" : "false"}
            onClick={(e) => {
              e.stopPropagation();
              if (!active) onSelect(view.id);
            }}
          >
            <LayoutIcon layout={view.layout} />
            {view.name}
            {active && editable ? <IconChevronDown size={14} stroke={1.5} aria-hidden /> : null}
          </UnstyledButton>
        );
        if (!active || !editable) return tab;
        return (
          <Menu key={view.id} position="bottom-start" withinPortal shadow="md">
            <Menu.Target>{tab}</Menu.Target>
            <Menu.Dropdown onKeyDown={(e) => e.stopPropagation()}>
              <Menu.Item
                leftSection={<IconPencil size={14} />}
                onClick={() => setRenaming({ id: view.id, name: view.name })}
              >
                Rename
              </Menu.Item>
              <Menu.Item leftSection={<IconCopy size={14} />} onClick={() => onDuplicate(view.id)}>
                Duplicate
              </Menu.Item>
              {views.length > 1 ? (
                <Menu.Item color="red" leftSection={<IconTrash size={14} />} onClick={() => onDelete(view.id)}>
                  Delete view
                </Menu.Item>
              ) : null}
            </Menu.Dropdown>
          </Menu>
        );
      })}
      {editable ? (
        <Menu position="bottom-start" withinPortal shadow="md">
          <Menu.Target>
            <UnstyledButton
              className={styles.controlButton}
              aria-label="Add view"
              title="Add a view"
              onClick={(e) => e.stopPropagation()}
            >
              <IconPlus size={16} stroke={1.5} />
            </UnstyledButton>
          </Menu.Target>
          <Menu.Dropdown onKeyDown={(e) => e.stopPropagation()}>
            <Menu.Label>Add a view</Menu.Label>
            {VIEW_LAYOUTS.map((layout) => {
              const supported = SUPPORTED_VIEW_LAYOUTS.includes(layout);
              return (
                <Menu.Item
                  key={layout}
                  leftSection={<LayoutIcon layout={layout} />}
                  disabled={!supported}
                  rightSection={supported ? null : <span className={styles.soon}>Soon</span>}
                  onClick={() => supported && onAdd(layout)}
                >
                  {LAYOUT_LABEL[layout]}
                </Menu.Item>
              );
            })}
          </Menu.Dropdown>
        </Menu>
      ) : null}
    </div>
  );
}

export { LAYOUT_LABEL };
