/**
 * Pure edits to a database's definition and named views, shared by the
 * router and the lifecycle service so a column leaves the schema the same
 * way wherever it is removed.
 */
import {
  mapViews,
  type DatabaseView,
  type DatabaseViewSettings,
  type PropertyDef,
} from "~/lib/databases/schema";

/** One view without any mention of `propertyId`. */
export function viewWithoutProperty<V extends DatabaseViewSettings & Partial<DatabaseView>>(
  view: V,
  propertyId: string,
): V {
  const next: V = {
    ...view,
    sort: view.sort?.propertyId === propertyId ? undefined : view.sort,
    filters: view.filters.filter((f) => f.propertyId !== propertyId),
    hiddenPropertyIds: view.hiddenPropertyIds.filter((id) => id !== propertyId),
    propertyOrder: view.propertyOrder.filter((id) => id !== propertyId),
  };
  if (view.columnWidths && propertyId in view.columnWidths) {
    const { [propertyId]: _gone, ...rest } = view.columnWidths;
    next.columnWidths = rest;
  }
  if (view.groupBy?.propertyId === propertyId) next.groupBy = undefined;
  if (view.gallery?.coverPropertyId === propertyId) next.gallery = { ...view.gallery, coverPropertyId: undefined };
  if (view.totals && propertyId in view.totals) {
    const { [propertyId]: _gone, ...rest } = view.totals;
    next.totals = rest;
  }
  return next;
}

/** The definition and views without `propertyId`: the column, and every mention of it in every view. */
export function withoutProperty(
  properties: readonly PropertyDef[],
  views: readonly DatabaseView[],
  propertyId: string,
): { properties: PropertyDef[]; views: DatabaseView[] } {
  return {
    properties: properties.filter((p) => p.id !== propertyId),
    views: views.map((view) => viewWithoutProperty(view, propertyId)),
  };
}

/**
 * Every view with `propertyIds` appended to its column order. A view with an
 * explicit order grows by the new columns; an empty order keeps following
 * definition order, so it shows them last anyway.
 */
export function withAppendedColumns(
  views: readonly DatabaseView[],
  propertyIds: readonly string[],
): DatabaseView[] {
  if (propertyIds.length === 0) return [...views];
  return mapViews(views, (view) =>
    view.propertyOrder.length ? { ...view, propertyOrder: [...view.propertyOrder, ...propertyIds] } : view,
  );
}
