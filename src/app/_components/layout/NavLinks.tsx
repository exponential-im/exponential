'use client';

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  IconInbox,
  IconClock,
  IconHourglass,
  IconTarget,
  IconStack2,
  IconLayoutGrid,
  IconUsers,
  IconMessageChatbot,
  IconMicrophone,
  IconBook,
  IconBook2,
  IconGavel,
  IconBriefcase,
  IconFileText,
  IconChartBar,
  IconGitMerge,
  IconLink,
  IconChevronDown,
  IconChevronRight,
  IconDots,
  IconListCheck,
  IconAdjustmentsHorizontal,
  IconArrowUp,
  IconArrowDown,
  IconEye,
  IconEyeOff,
  IconHash,
  IconCheck,
  IconChevronLeft,
  type Icon,
} from "@tabler/icons-react";
import { useState } from "react";
import { Menu } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { FavouritesNav, useFavourites } from "./FavouritesNav";
import { RecentsNav, useRecents } from "./RecentsNav";
import { InboxCount } from "./InboxCount";
import { PillarIcon } from "~/app/_components/pillars/PillarIcon";
import { TodayCount } from "./TodayCount";
import { useSidebarMode } from "./sidebarMode";
import { useStoredBoolean } from "~/hooks/useStoredBoolean";
import { useLocalWikiAvailable } from "~/lib/wiki/useWikiBridge";
import { WIKI_ROUTE } from "~/lib/wiki/wikiLinks";
import { useWorkspace } from "~/providers/WorkspaceProvider";
import { api } from "~/trpc/react";
import {
  FAVOURITES_SECTION_ID,
  MENU_PICKER_HREF,
  NAV_ITEM_CONFIG,
  RECENTS_SECTION_ID,
  SECTION_LIMIT_OPTIONS,
  SHORTCUTS_SECTION_ID,
  isCustomNavItem,
  isListSection,
  moveSection,
  sectionLimit,
  type NavItem,
  type NavSection,
} from "~/lib/navLayout";
import { useWorkspaceNavLayout } from "~/hooks/useWorkspaceNavLayout";

export const ITEM_ICONS: Record<string, Icon> = {
  goals: IconTarget,
  decisions: IconGavel,
  actions: IconBriefcase,
  projects: IconStack2,
  products: IconLayoutGrid,
  metrics: IconChartBar,
  shipped: IconGitMerge,
  pages: IconFileText,
  crm: IconUsers,
  agents: IconMessageChatbot,
  meetings: IconMicrophone,
  knowledge: IconBook,
};

interface NavLinkProps {
  href: string;
  icon?: Icon;
  children: React.ReactNode;
  count?: React.ReactNode;
  /**
   * Route segments (matched after the `/w/:workspaceSlug` prefix) that also
   * mark this link active, e.g. `['goals', 'okrs']`. When omitted, activeness
   * falls back to an exact/prefix match on `href`.
   */
  matchSegments?: string[];
  /**
   * Native tooltip. Defaults to the label when it is a string, which is what
   * the icon-only rail and any truncated row need to stay readable.
   */
  title?: string;
  /** A disclosed child row: smaller, no icon, indented under its parent. */
  variant?: 'child';
  /** Match only the exact path, not its sub-routes (for a parent whose children are also listed). */
  exact?: boolean;
}

/**
 * A single sidebar navigation link. Highlights itself as active when the
 * current pathname matches `href` (exact or prefix) or, when provided, any of
 * `matchSegments` as a whole route segment after the workspace prefix.
 */
export function NavLink({ href, icon: Icon, children, count, matchSegments, title, variant, exact }: NavLinkProps): React.ReactElement {
  const pathname = usePathname();
  const hrefPath = href.split("?")[0] ?? href;

  // Compare whole route segments after the `/w/:workspaceSlug` prefix so a
  // workspace slug that overlaps a nav segment (e.g. `/w/goals/projects`)
  // doesn't wrongly activate an unrelated item.
  const pathnameSegments = pathname.split("/").filter(Boolean);
  const routeSegments =
    pathnameSegments[0] === "w" ? pathnameSegments.slice(2) : pathnameSegments;
  // A custom shortcut to another site opens in a new tab and is never "active".
  const isExternal = /^https?:\/\//i.test(href);
  const isHrefActive = !isExternal && (exact
    ? pathname === hrefPath
    : pathname === hrefPath || pathname.startsWith(`${hrefPath}/`));

  const isActive = matchSegments
    ? isHrefActive || matchSegments.some((segment) => routeSegments.includes(segment))
    : isHrefActive;

  const resolvedTitle = title ?? (typeof children === 'string' ? children : undefined);

  return (
    <Link
      href={href}
      className={`sb-nav-item ${variant === 'child' ? 'sb-nav-item--child' : ''} ${isActive ? 'sb-nav-item--active' : ''}`}
      aria-current={isActive ? 'page' : undefined}
      title={resolvedTitle}
      target={isExternal ? '_blank' : undefined}
      rel={isExternal ? 'noopener noreferrer' : undefined}
    >
      {Icon && (
        <span className="sb-nav-item__icon">
          <Icon size={16} />
        </span>
      )}
      <span className="sb-nav-item__label">{children}</span>
      {count && <span className="sb-nav-item__count empty:hidden">{count}</span>}
    </Link>
  );
}

/** A section heading that cannot fold (Favourites, Recents). */
export function SectionLabel({ children }: { children: React.ReactNode }) {
  return <div className="sb-section-label">{children}</div>;
}

/**
 * A nav row that discloses a few of its entities underneath — the active
 * projects under Projects, the active goals under Goals — so the most-used
 * destinations are one click away without the sidebar becoming a tree.
 * Folded by default; the fold is remembered per device, and the children
 * are only fetched while it is open.
 */
function DisclosableNavLink({
  itemId,
  href,
  icon,
  label,
  matchSegments,
  workspaceId,
  workspaceSlug,
}: {
  itemId: 'projects' | 'goals';
  href: string;
  icon?: Icon;
  label: string;
  matchSegments?: string[];
  workspaceId: string;
  workspaceSlug: string;
}): React.ReactElement {
  const [expanded, setExpanded] = useStoredBoolean(`sb-disclose:${itemId}`, false);
  const mode = useSidebarMode();
  const isOpen = expanded && mode === 'full';

  const projects = api.project.navChildren.useQuery(
    { workspaceId },
    { enabled: isOpen && itemId === 'projects', staleTime: 60 * 1000 },
  );
  const goals = api.goal.navChildren.useQuery(
    { workspaceId },
    { enabled: isOpen && itemId === 'goals', staleTime: 60 * 1000 },
  );

  const children: Array<{ key: string; href: string; title: string }> =
    itemId === 'projects'
      ? (projects.data ?? []).map((p) => ({
          key: p.id,
          href: `/w/${workspaceSlug}/projects/${p.slug}`,
          title: p.name,
        }))
      : (goals.data ?? []).map((g) => ({
          key: String(g.id),
          href: `/w/${workspaceSlug}/goals/${g.id}`,
          title: g.title,
        }));
  const isLoading = itemId === 'projects' ? projects.isLoading : goals.isLoading;
  const childrenId = `sb-children-${itemId}`;

  return (
    <div className="sb-nav-row sb-nav-row--disclosable">
      <NavLink href={href} icon={icon} matchSegments={matchSegments}>
        {label}
      </NavLink>
      <button
        type="button"
        className="sb-row-action sb-row-action--disclose"
        aria-expanded={isOpen}
        aria-controls={childrenId}
        aria-label={`${isOpen ? 'Hide' : 'Show'} active ${label.toLowerCase()}`}
        onClick={() => setExpanded((v) => !v)}
      >
        <IconChevronRight size={12} />
      </button>
      {isOpen && (
        <div id={childrenId} className="sb-nav-children">
          {isLoading && <span className="sb-nav-item sb-nav-item--child sb-nav-item--muted">Loading…</span>}
          {!isLoading && children.length === 0 && (
            <span className="sb-nav-item sb-nav-item--child sb-nav-item--muted">
              No active {label.toLowerCase()}
            </span>
          )}
          {children.map((child) => (
            <NavLink key={child.key} href={child.href} variant="child">
              {child.title}
            </NavLink>
          ))}
        </div>
      )}
    </div>
  );
}

/** What a section's ⋯ menu can do. An absent handler leaves its entry out (or disabled, for moves). */
export interface SectionMenuActions {
  /** Rows shown now; with `onLimit`, adds the "Show" entry (list sections only). */
  limit?: number;
  onLimit?: (limit: number) => void;
  /** Absent when the section is already first / last: the entry shows disabled. */
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onHide: () => void;
  onCustomize?: () => void;
}

/**
 * The ⋯ button at the right end of a section heading, shown on hover or
 * focus, as in Notion. "Show" swaps the dropdown to the row counts (this
 * Mantine has no nested menus) with a back row to return.
 */
function SectionMenu({ label, limit, onLimit, onMoveUp, onMoveDown, onHide, onCustomize }: SectionMenuActions & { label: string }): React.ReactElement {
  const [opened, setOpened] = useState(false);
  const [view, setView] = useState<'main' | 'show'>('main');
  const close = () => setOpened(false);

  return (
    <Menu
      opened={opened}
      onChange={(next) => {
        setOpened(next);
        if (next) setView('main');
      }}
      shadow="md"
      width={220}
      position="bottom-end"
      withinPortal
    >
      <Menu.Target>
        <button
          type="button"
          className="sb-section-head__menu"
          aria-label={`${label} section options`}
          title="Section options"
        >
          <IconDots size={14} />
        </button>
      </Menu.Target>
      <Menu.Dropdown>
        {view === 'show' && onLimit ? (
          <>
            <Menu.Item
              leftSection={<IconChevronLeft size={16} />}
              closeMenuOnClick={false}
              onClick={() => setView('main')}
            >
              Show
            </Menu.Item>
            <Menu.Divider />
            {SECTION_LIMIT_OPTIONS.map((n) => (
              <Menu.Item
                key={n}
                rightSection={n === limit ? <IconCheck size={14} /> : null}
                aria-checked={n === limit}
                onClick={() => {
                  onLimit(n);
                  close();
                }}
              >
                {n} items
              </Menu.Item>
            ))}
          </>
        ) : (
          <>
            {onLimit && (
              <>
                <Menu.Item
                  leftSection={<IconHash size={16} />}
                  rightSection={
                    <span className="sb-section-menu__value">
                      {limit}
                      <IconChevronRight size={14} />
                    </span>
                  }
                  closeMenuOnClick={false}
                  onClick={() => setView('show')}
                >
                  Show
                </Menu.Item>
                <Menu.Divider />
              </>
            )}
            <Menu.Item
              leftSection={<IconArrowUp size={16} />}
              disabled={!onMoveUp}
              onClick={onMoveUp}
            >
              Move up
            </Menu.Item>
            <Menu.Item
              leftSection={<IconArrowDown size={16} />}
              disabled={!onMoveDown}
              onClick={onMoveDown}
            >
              Move down
            </Menu.Item>
            <Menu.Item leftSection={<IconEyeOff size={16} />} onClick={onHide}>
              Hide section
            </Menu.Item>
            {onCustomize && (
              <>
                <Menu.Divider />
                <Menu.Item leftSection={<IconAdjustmentsHorizontal size={16} />} onClick={onCustomize}>
                  Customize sidebar
                </Menu.Item>
              </>
            )}
          </>
        )}
      </Menu.Dropdown>
    </Menu>
  );
}

/**
 * A section heading: the name with a chevron beside it that folds the
 * section, and, when `menu` is given, the ⋯ menu at the right end.
 */
export function SectionHeading({
  sectionId,
  label,
  collapsed,
  onToggle,
  menu,
}: {
  sectionId: string;
  label: string;
  collapsed: boolean;
  onToggle: () => void;
  menu?: SectionMenuActions;
}): React.ReactElement {
  return (
    <div className={`sb-section-head ${menu ? 'sb-section-head--menu' : ''}`}>
      <button
        type="button"
        className="sb-section-header"
        aria-expanded={!collapsed}
        aria-controls={`sb-section-${sectionId}`}
        onClick={onToggle}
      >
        <span className="sb-section-header__label">{label}</span>
        <span className="sb-section-header__chevron" aria-hidden="true">
          <IconChevronDown size={12} />
        </span>
      </button>
      {menu && <SectionMenu label={label} {...menu} />}
    </div>
  );
}

/**
 * One configurable section: a heading that folds the items under it, the
 * fold persisted on the user's nav layout so it follows them between
 * devices. A section with a single item shows no heading at all — the
 * label would cost more than it tells. The rail ignores folds and headings
 * and shows every icon. The pinned shortcuts section never shows a heading:
 * its rows sit directly under the global ones, as in Notion.
 */
function NavSectionBlock({
  section,
  items,
  onToggleCollapsed,
  menu,
  workspaceId,
  workspaceSlug,
}: {
  section: NavSection;
  items: NavItem[];
  onToggleCollapsed: (sectionId: string) => void;
  menu?: SectionMenuActions;
  workspaceId: string;
  workspaceSlug: string;
}): React.ReactElement {
  const mode = useSidebarMode();
  const foldable = mode === 'full' && items.length > 1 && section.id !== SHORTCUTS_SECTION_ID;
  const showHeading = foldable;
  const collapsed = foldable && (section.collapsed ?? false);
  const itemsId = `sb-section-${section.id}`;

  return (
    <div className="sb-section">
      {showHeading && (
        <SectionHeading
          sectionId={section.id}
          label={section.name}
          collapsed={collapsed}
          onToggle={() => onToggleCollapsed(section.id)}
          menu={menu}
        />
      )}
      {!collapsed && (
        <div id={itemsId} className="sb-group">
          {items.map((item) => {
            if (isCustomNavItem(item)) {
              return (
                <NavLink key={item.id} href={item.href} icon={IconLink}>
                  {item.label ?? item.href}
                </NavLink>
              );
            }
            const itemId = item.id;
            const config = NAV_ITEM_CONFIG[itemId];
            if (!config) return null;
            const Icon = ITEM_ICONS[itemId];
            if (itemId === 'projects' || itemId === 'goals') {
              return (
                <DisclosableNavLink
                  key={itemId}
                  itemId={itemId}
                  href={config.href(workspaceSlug)}
                  icon={Icon}
                  label={config.label}
                  matchSegments={config.matchSegments}
                  workspaceId={workspaceId}
                  workspaceSlug={workspaceSlug}
                />
              );
            }
            return (
              <NavLink
                key={itemId}
                href={config.href(workspaceSlug)}
                icon={Icon}
                matchSegments={config.matchSegments}
              >
                {config.label}
              </NavLink>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * The last row of the workspace nav: "More". The default sidebar is short on
 * purpose, so this is the standing answer to "where did that page go?" and
 * "how do I change this?". It lists the built-in pages that are not in the
 * person's menu (each a link, so a hidden page is still one click away),
 * then the menu picker and, where the sidebar can be rearranged, the
 * customiser. That last entry matters beyond convenience: the customiser was
 * otherwise reachable only by right-click, which a touch screen does not have
 * and a keyboard user would not think to try.
 */
function MoreNavMenu({
  hiddenItemIds,
  hiddenListSections = [],
  onShowSection,
  workspaceSlug,
  onCustomize,
}: {
  hiddenItemIds: string[];
  /** Hidden Favourites / Recents: they hold no pages to list, so each gets a "Show" entry. */
  hiddenListSections?: NavSection[];
  onShowSection?: (sectionId: string) => void;
  workspaceSlug: string;
  onCustomize?: () => void;
}): React.ReactElement {
  return (
    <div className="sb-section">
      <div className="sb-group">
        <Menu shadow="md" width={250} position="top-start" withinPortal>
          <Menu.Target>
            <button
              type="button"
              className="sb-nav-item sb-nav-item--button"
              title="Pages not in your menu, and menu settings"
            >
              <span className="sb-nav-item__icon">
                <IconDots size={16} />
              </span>
              <span className="sb-nav-item__label">More</span>
            </button>
          </Menu.Target>
          <Menu.Dropdown>
            {hiddenItemIds.length > 0 && <Menu.Label>Not in your menu</Menu.Label>}
            {hiddenItemIds.map((id) => {
              const config = NAV_ITEM_CONFIG[id];
              if (!config) return null;
              const Glyph = ITEM_ICONS[id] ?? IconLink;
              return (
                <Menu.Item
                  key={id}
                  component={Link}
                  href={config.href(workspaceSlug)}
                  leftSection={<Glyph size={16} />}
                >
                  {config.label}
                </Menu.Item>
              );
            })}
            {hiddenItemIds.length > 0 && <Menu.Divider />}
            {hiddenListSections.map((section) => (
              <Menu.Item
                key={section.id}
                leftSection={<IconEye size={16} />}
                onClick={() => onShowSection?.(section.id)}
              >
                Show {section.name}
              </Menu.Item>
            ))}
            {hiddenListSections.length > 0 && <Menu.Divider />}
            <Menu.Item
              component={Link}
              href={MENU_PICKER_HREF}
              leftSection={<IconListCheck size={16} />}
            >
              Choose what&apos;s in my menu
            </Menu.Item>
            {onCustomize && (
              <Menu.Item
                leftSection={<IconAdjustmentsHorizontal size={16} />}
                onClick={onCustomize}
              >
                Rearrange my menu
              </Menu.Item>
            )}
          </Menu.Dropdown>
        </Menu>
      </div>
    </div>
  );
}

/**
 * The global rows every signed-in person gets: Inbox, Today, Time, and the
 * local wiki in the desktop shell.
 */
export function GlobalNavLinks(): React.ReactElement {
  const localWikiAvailable = useLocalWikiAvailable();
  return (
    <div className="sb-group">
      <NavLink href="/inbox" icon={IconInbox} count={<InboxCount />}>
        Inbox
      </NavLink>
      <NavLink href="/today" icon={IconClock} count={<TodayCount />}>
        Today
      </NavLink>
      <NavLink href="/time" icon={IconHourglass}>
        Time
      </NavLink>
      {/* Desktop shell only, and global — the wiki belongs to the device, not
          to a workspace. Absent in a browser, where its IPC doesn't exist. */}
      {localWikiAvailable && (
        <NavLink href={WIKI_ROUTE} icon={IconBook2}>
          Local wiki
        </NavLink>
      )}
    </div>
  );
}

/**
 * The Pillars row (ADR-0086), in a fixed slot above the configurable sections
 * rather than in the saved layout, so sidebars people have already arranged
 * get it too. Shown only while the workspace has an active Pillar.
 */
function PillarsNavSlot({
  workspaceId,
  workspaceSlug,
}: {
  workspaceId: string | null;
  workspaceSlug: string;
}): React.ReactElement | null {
  const { data: pillars } = api.pillar.list.useQuery(
    { workspaceId: workspaceId ?? "" },
    { enabled: !!workspaceId, staleTime: 5 * 60 * 1000 },
  );
  if (!pillars || pillars.length === 0) return null;
  return (
    <div className="sb-section">
      <div className="sb-group">
        <NavLink href={`/w/${workspaceSlug}/pillars`} icon={PillarIcon}>
          Pillars
        </NavLink>
      </div>
    </div>
  );
}

/**
 * Renders the workspace sidebar navigation from the layout in effect for the
 * current workspace (see {@link useWorkspaceNavLayout}): pinned shortcuts,
 * then the configurable sections/items, with plugin gating and a reduced
 * guest view. The global rows (Inbox/Today/Time) are {@link GlobalNavLinks},
 * so the shell can place Favourites and Recents between the two. Ends with
 * the "More" row; `onCustomize`, when the shell can open the customiser, adds
 * that entry to it.
 */
export function NavLinks({ onCustomize }: { onCustomize?: () => void } = {}): React.ReactElement {
  const { workspaceSlug, workspaceId, userRole } = useWorkspace();
  const isGuest = userRole === 'guest';

  const { data: enabledPlugins } = api.pluginConfig.getEnabled.useQuery(
    { workspaceId: workspaceId ?? undefined },
    { enabled: !!workspaceId && !isGuest, staleTime: 5 * 60 * 1000 },
  );

  // Folding a section writes the whole layout back through the per-workspace
  // saver, so a fold made in one workspace stays there. The saver updates the
  // cache first (the fold is instant) and refuses to write while the layout
  // is still loading, when it would only be the defaults and would erase the
  // user's renames, order and hidden items.
  const { layout, saveLayout } = useWorkspaceNavLayout(workspaceId);
  const mode = useSidebarMode();
  const favourites = useFavourites();
  const recents = useRecents(workspaceId);

  const updateSection = (sectionId: string, patch: Partial<NavSection>) => {
    saveLayout(layout.map((s) => (s.id === sectionId ? { ...s, ...patch } : s)));
  };
  const toggleCollapsed = (sectionId: string) => {
    const section = layout.find((s) => s.id === sectionId);
    updateSection(sectionId, { collapsed: !(section?.collapsed ?? false) });
  };

  const isPluginEnabled = (plugin?: string) => !plugin || (enabledPlugins?.includes(plugin) ?? false);
  const visibleItemsOf = (section: NavSection) =>
    section.items.filter((item) => {
      if (item.hidden) return false;
      if (isCustomNavItem(item)) return true;
      const config = NAV_ITEM_CONFIG[item.id];
      if (!config) return false;
      return isPluginEnabled(config.requiresPlugin);
    });

  /** Whether a section renders at all right now, so moves skip the ones that do not. */
  const isShown = (section: NavSection): boolean => {
    if (section.hidden) return false;
    if (section.id === FAVOURITES_SECTION_ID) return (favourites?.length ?? 0) > 0;
    if (section.id === RECENTS_SECTION_ID) return recents.length > 0;
    return visibleItemsOf(section).length > 0;
  };

  const menuFor = (section: NavSection): SectionMenuActions => {
    const up = moveSection(layout, section.id, 'up', isShown);
    const down = moveSection(layout, section.id, 'down', isShown);
    return {
      ...(isListSection(section.id)
        ? { limit: sectionLimit(section), onLimit: (limit: number) => updateSection(section.id, { limit }) }
        : {}),
      onMoveUp: up !== layout ? () => saveLayout(up) : undefined,
      onMoveDown: down !== layout ? () => saveLayout(down) : undefined,
      onHide: () => {
        updateSection(section.id, { hidden: true });
        notifications.show({
          title: `${section.name} hidden`,
          // More can unhide Favourites and Recents; for other sections it
          // only lists their pages, so point at the customiser instead.
          message: isListSection(section.id)
            ? 'Bring it back from More at the bottom of the sidebar, or from Customize sidebar.'
            : 'Bring it back from Customize sidebar. Its pages stay one click away under More.',
        });
      },
      onCustomize,
    };
  };

  if (!workspaceSlug) return <></>;

  // Guest: favourites, recents and projects; no layout to arrange.
  if (isGuest) {
    return (
      <>
      <FavouritesNav />
      <RecentsNav />
      <div className="sb-section">
        <div className="sb-group">
          <NavLink href={`/w/${workspaceSlug}/projects`} icon={IconStack2}>
            Projects
          </NavLink>
        </div>
      </div>
      </>
    );
  }

  // Built-in pages this workspace offers that the menu does not show: hidden
  // themselves, or sitting in a hidden section.
  const hiddenItemIds = layout.flatMap((section) =>
    section.items
      .filter((item) => {
        if (isCustomNavItem(item)) return false;
        if (!section.hidden && !item.hidden) return false;
        const config = NAV_ITEM_CONFIG[item.id];
        if (!config) return false;
        return !config.requiresPlugin || (enabledPlugins?.includes(config.requiresPlugin) ?? false);
      })
      .map((item) => item.id),
  );

  const renderSection = (section: NavSection): React.ReactNode => {
    if (section.hidden) return null;

    if (isListSection(section.id)) {
      const collapsed = mode === 'full' && (section.collapsed ?? false);
      const heading = (
        <SectionHeading
          sectionId={section.id}
          label={section.name}
          collapsed={collapsed}
          onToggle={() => toggleCollapsed(section.id)}
          menu={menuFor(section)}
        />
      );
      const limit = sectionLimit(section);
      return section.id === FAVOURITES_SECTION_ID
        ? <FavouritesNav key={section.id} heading={heading} collapsed={collapsed} limit={limit} />
        : <RecentsNav key={section.id} heading={heading} collapsed={collapsed} limit={limit} />;
    }

    const visibleItems = visibleItemsOf(section);
    if (visibleItems.length === 0) return null;

    return (
      <NavSectionBlock
        key={section.id}
        section={section}
        items={visibleItems}
        onToggleCollapsed={toggleCollapsed}
        menu={menuFor(section)}
        workspaceId={workspaceId ?? ''}
        workspaceSlug={workspaceSlug}
      />
    );
  };
  const pillarsAt = layout.findIndex((s) => !isListSection(s.id));

  return (
    <>
      {layout.map((section, index) => {
        // The Pillars row keeps its fixed slot: under Favourites and Recents,
        // above everything else.
        const pillars = index === pillarsAt
          ? <PillarsNavSlot key="pillars" workspaceId={workspaceId} workspaceSlug={workspaceSlug} />
          : null;
        const block = renderSection(section);
        return pillars ? [pillars, block] : block;
      })}
      {pillarsAt === -1 && <PillarsNavSlot workspaceId={workspaceId} workspaceSlug={workspaceSlug} />}

      <MoreNavMenu
        hiddenItemIds={hiddenItemIds}
        hiddenListSections={layout.filter((s) => s.hidden && isListSection(s.id))}
        onShowSection={(sectionId) => updateSection(sectionId, { hidden: false })}
        workspaceSlug={workspaceSlug}
        onCustomize={onCustomize}
      />
    </>
  );
}
