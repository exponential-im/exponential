import type { Editor } from "@tiptap/core";
import type { Transaction } from "@tiptap/pm/state";

/**
 * Some node views cache a display value in their attrs (a database block's
 * `name`, a page link's `title`) and refresh it from the live query on mount.
 * That refresh is not an edit: it must not mark the document dirty, autosave,
 * bump `docVersion` or land in undo history. A transaction carrying this meta
 * key is such a refresh, and `RichDocEditor` skips its save path for it.
 */
export const CACHE_REFRESH_META = "cacheRefresh";

export function isCacheRefresh(tr: Transaction): boolean {
  return tr.getMeta(CACHE_REFRESH_META) === true;
}

/**
 * Write cached display attrs onto the node at `getPos()` as a cache refresh
 * (see `CACHE_REFRESH_META`). Use this instead of `updateAttributes` in a
 * node view when the write only mirrors a value the server already holds.
 */
export function refreshCachedAttrs(
  editor: Editor,
  getPos: () => number | undefined,
  attrs: Record<string, unknown>,
): void {
  if (editor.isDestroyed) return;
  const pos = getPos();
  if (typeof pos !== "number") return;
  const node = editor.state.doc.nodeAt(pos);
  if (!node) return;
  const tr = editor.state.tr
    .setNodeMarkup(pos, undefined, { ...node.attrs, ...attrs })
    .setMeta(CACHE_REFRESH_META, true)
    .setMeta("addToHistory", false);
  editor.view.dispatch(tr);
}
