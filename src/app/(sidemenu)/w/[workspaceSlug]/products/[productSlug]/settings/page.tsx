"use client";

import { useEffect, useRef, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import {
  ActionIcon,
  Avatar,
  Badge,
  Button,
  Group,
  Select,
  Switch,
  Text,
  TextInput,
  Textarea,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
  IconArrowLeft,
  IconArrowsExchange,
  IconBrandNotion,
  IconLayoutList,
  IconMap2,
  IconPlus,
  IconRefresh,
  IconSettings,
  IconShieldExclamation,
  IconTags,
  IconTrash,
  IconUserCheck,
  IconX,
} from "@tabler/icons-react";
import { modals } from "@mantine/modals";
import { getTagMantineColor } from "~/utils/tagColors";
import { PILLAR_CATEGORY, type TagColor } from "~/types/tag";
import { Panel } from "~/app/_components/ui";
import { TagBadge } from "~/app/_components/TagBadge";
import { useWorkspace } from "~/providers/WorkspaceProvider";
import { api } from "~/trpc/react";
import { FavoriteButton } from "~/app/_components/shared/FavoriteButton";
import { AreaManagement } from "~/app/_components/product/AreaManagement";
import { buildProductFavoriteTarget } from "../favoriteTarget";
import {
  SettingsShell,
  SettingsHero,
  SettingsLayout,
  SettingsSidebar,
  SettingsSection,
  SettingsField,
  SettingsFieldButton,
  SettingsDangerRow,
  SettingsDangerZone,
  type SidebarGroup,
} from "~/app/_components/settings/SettingsShell";
import { NotionSyncSettings } from "~/app/_components/products/NotionSyncSettings";
import { ProductOwnersSettings } from "~/app/_components/products/ProductOwnersSettings";

type SectionId =
  | "general"
  | "owners"
  | "flow"
  | "areas"
  | "labels"
  | "notion-sync"
  | "workspace"
  | "danger";

// ---------------------------------------------------------------------------
// Small helpers used inside the design-system sections
// ---------------------------------------------------------------------------

function SectionCard({ children }: { children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-border-primary bg-surface-secondary overflow-hidden">
      {children}
    </div>
  );
}

function SubSectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <Text size="xs" fw={600} className="text-text-muted uppercase tracking-wider">
      {children}
    </Text>
  );
}

// ---------------------------------------------------------------------------
// Stage config row
// ---------------------------------------------------------------------------

const TICKET_STATUSES = ["Backlog", "Needs refinement", "Ready to plan", "Committed", "In progress", "Blocked", "QA", "Done", "Deployed", "Archived"];
const EPIC_STATUSES = ["Open", "In progress", "Done", "Cancelled"];
const CYCLE_STATUSES = ["Planned", "Active", "Completed", "Archived"];
const FEATURE_STATUSES = ["Idea", "Defined", "In progress", "Live", "Deprecated", "Archived"];

function StageRow({
  label,
  description,
  stages,
}: {
  label: string;
  description: string;
  stages: string[];
}) {
  return (
    <div className="border-t border-border-primary py-3.5 first:border-t-0 first:pt-0.5">
      <Text size="sm" fw={600} className="text-text-primary">
        {label}
      </Text>
      <Text size="xs" className="text-text-muted mt-0.5">
        {description}
      </Text>
      <div className="flex flex-wrap gap-1.5 mt-3">
        {stages.map((s) => (
          <span
            key={s}
            className="rounded-full border border-border-primary px-2.5 py-0.5 text-xs text-text-secondary"
          >
            {s}
          </span>
        ))}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tag management for Labels & Areas
// ---------------------------------------------------------------------------

const COLOR_OPTIONS: { key: TagColor; mantine: string }[] = [
  { key: "avatar-red", mantine: "red" },
  { key: "avatar-teal", mantine: "teal" },
  { key: "avatar-blue", mantine: "blue" },
  { key: "avatar-green", mantine: "green" },
  { key: "avatar-yellow", mantine: "yellow" },
  { key: "avatar-plum", mantine: "grape" },
  { key: "avatar-orange", mantine: "orange" },
  { key: "avatar-lightBlue", mantine: "cyan" },
  { key: "avatar-lavender", mantine: "violet" },
  { key: "avatar-lightPink", mantine: "pink" },
];

interface OptimisticTag {
  id: string;
  name: string;
  color: string;
  category: string | null;
  isSystem: boolean;
  isOptimistic?: boolean;
}

/**
 * One label in the Labels list. Click the name to rename it in place:
 * Enter or leaving the field saves, Escape cancels.
 */
function LabelChip({
  tag,
  onDelete,
  onRename,
}: {
  tag: OptimisticTag;
  onDelete: (id: string) => void;
  onRename: (id: string, name: string) => Promise<boolean>;
}) {
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(tag.name);
  const canEdit = !tag.isSystem && !tag.isOptimistic;

  const startEditing = () => {
    if (!canEdit) return;
    setDraft(tag.name);
    setIsEditing(true);
  };

  // The ref stops Enter-then-blur from saving twice; the state makes the field
  // read-only while a save is in flight, so nothing typed then can be lost.
  const isSavingRef = useRef(false);
  const [isSaving, setIsSaving] = useState(false);

  const save = async () => {
    if (isSavingRef.current) return;
    const trimmed = draft.trim();
    if (!trimmed || trimmed === tag.name) {
      setIsEditing(false);
      return;
    }
    isSavingRef.current = true;
    setIsSaving(true);
    const saved = await onRename(tag.id, trimmed);
    isSavingRef.current = false;
    setIsSaving(false);
    if (saved) setIsEditing(false);
  };

  if (isEditing) {
    return (
      <TextInput
        size="xs"
        autoFocus
        value={draft}
        maxLength={50}
        readOnly={isSaving}
        aria-busy={isSaving}
        aria-label={`Rename label ${tag.name}`}
        onChange={(e) => setDraft(e.currentTarget.value)}
        onFocus={(e) => e.currentTarget.select()}
        onBlur={() => void save()}
        onKeyDown={(e) => {
          if (e.key === "Enter") void save();
          if (e.key === "Escape" && !isSaving) setIsEditing(false);
        }}
        styles={{ input: { minHeight: 26, height: 26, width: 160 } }}
      />
    );
  }

  return (
    <Badge
      size="md"
      variant="light"
      color={getTagMantineColor(tag.color)}
      className={tag.isOptimistic ? "opacity-60" : canEdit ? "cursor-text" : ""}
      title={canEdit ? "Click to rename" : undefined}
      onClick={startEditing}
      role={canEdit ? "button" : undefined}
      tabIndex={canEdit ? 0 : undefined}
      aria-label={canEdit ? `Rename label ${tag.name}` : undefined}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          startEditing();
        }
      }}
      rightSection={
        !tag.isSystem ? (
          <ActionIcon
            size={16}
            radius="xl"
            variant="transparent"
            color={getTagMantineColor(tag.color)}
            aria-label={`Delete label ${tag.name}`}
            onClick={(e) => {
              e.stopPropagation();
              onDelete(tag.id);
            }}
          >
            <IconX size={12} />
          </ActionIcon>
        ) : undefined
      }
    >
      {tag.name}
    </Badge>
  );
}

function TagManagementSection({
  workspaceId,
  workspaceSlug,
}: {
  workspaceId: string;
  workspaceSlug: string;
}) {
  const utils = api.useUtils();
  const { data: tags } = api.tag.list.useQuery(
    { workspaceId },
    { enabled: !!workspaceId },
  );

  // Optimistic state
  const [optimisticAdds, setOptimisticAdds] = useState<OptimisticTag[]>([]);
  const [optimisticDeletes, setOptimisticDeletes] = useState<Set<string>>(new Set());

  const createTag = api.tag.create.useMutation({
    onSuccess: (created) => {
      void utils.tag.list.invalidate();
      // Remove the optimistic entry that matches this name
      setOptimisticAdds((prev) => prev.filter((t) => t.id !== `optimistic-${created.name}`));
    },
    onError: (_err, variables) => {
      // Remove failed optimistic entry
      setOptimisticAdds((prev) => prev.filter((t) => t.id !== `optimistic-${variables.name}`));
    },
  });

  const deleteTag = api.tag.delete.useMutation({
    onSuccess: () => {
      void utils.tag.list.invalidate();
    },
    onError: (_err, variables) => {
      // Restore on failure
      setOptimisticDeletes((prev) => {
        const next = new Set(prev);
        next.delete(variables.id);
        return next;
      });
    },
  });

  const renameTag = api.tag.update.useMutation({
    onSuccess: () => {
      void utils.tag.list.invalidate();
    },
  });

  const handleRename = async (id: string, name: string): Promise<boolean> => {
    try {
      await renameTag.mutateAsync({ id, name });
      return true;
    } catch (err) {
      notifications.show({
        title: "Label not renamed",
        message: err instanceof Error ? err.message : "Something went wrong",
        color: "red",
      });
      return false;
    }
  };

  const [newName, setNewName] = useState("");
  const [newColor, setNewColor] = useState<TagColor>("avatar-blue");

  // Merge server tags with optimistic state
  const serverTags: OptimisticTag[] = (tags?.workspaceTags ?? []).map((t) => ({
    id: t.id,
    name: t.name,
    color: t.color,
    category: t.category ?? null,
    isSystem: t.isSystem,
  }));

  const allTags = [
    ...serverTags.filter((t) => !optimisticDeletes.has(t.id)),
    ...optimisticAdds,
  ];

  // Pillars (ADR-0086) are managed in workspace settings; this page makes labels.
  const pillars = allTags.filter((t) => t.category === PILLAR_CATEGORY);
  const labels = allTags.filter((t) => t.category !== PILLAR_CATEGORY);

  const handleCreate = () => {
    const trimmed = newName.trim();
    if (!trimmed || !workspaceId) return;

    // Add optimistic entry immediately
    const optimisticId = `optimistic-${trimmed}`;
    setOptimisticAdds((prev) => [
      ...prev,
      {
        id: optimisticId,
        name: trimmed,
        color: newColor,
        category: null,
        isSystem: false,
        isOptimistic: true,
      },
    ]);

    createTag.mutate({
      name: trimmed,
      color: newColor,
      workspaceId,
    });

    setNewName("");
  };

  const handleDelete = (id: string) => {
    // If it's an optimistic entry that hasn't been saved yet, just remove it
    if (id.startsWith("optimistic-")) {
      setOptimisticAdds((prev) => prev.filter((t) => t.id !== id));
      return;
    }

    // Optimistic delete - hide immediately
    setOptimisticDeletes((prev) => new Set(prev).add(id));
    deleteTag.mutate({ id });
  };

  return (
    <div className="space-y-6">
      {/* Add new bar */}
      <SectionCard>
        <div className="px-5 py-3">
          <div className="flex items-center gap-2">
            <TextInput
              placeholder="Add a label..."
              size="xs"
              value={newName}
              onChange={(e) => setNewName(e.currentTarget.value)}
              maxLength={50}
              onKeyDown={(e) => { if (e.key === "Enter") handleCreate(); }}
              styles={{ root: { flex: 1 }, input: { minHeight: 30, height: 30 } }}
            />
            <div className="flex items-center gap-1">
              {COLOR_OPTIONS.map(({ key, mantine }) => (
                <ActionIcon
                  key={key}
                  size="xs"
                  radius="xl"
                  variant={newColor === key ? "filled" : "light"}
                  color={mantine}
                  onClick={() => setNewColor(key)}
                />
              ))}
            </div>
            <Button
              size="xs"
              variant="light"
              leftSection={<IconPlus size={14} />}
              onClick={handleCreate}
              disabled={!newName.trim()}
            >
              Add
            </Button>
          </div>
        </div>
      </SectionCard>

      {/* Two-column grid: Labels left, Areas right */}
      <div className="grid grid-cols-2 gap-4">
        {/* Labels */}
        <div className="space-y-3">
          <SubSectionLabel>Labels</SubSectionLabel>
          <div className="rounded-lg border border-border-primary bg-surface-secondary p-4 min-h-[100px]">
            {labels.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {labels.map((tag) => (
                  <LabelChip
                    key={tag.id}
                    tag={tag}
                    onDelete={handleDelete}
                    onRename={handleRename}
                  />
                ))}
              </div>
            ) : (
              <Text size="xs" className="text-text-muted">
                No labels yet
              </Text>
            )}
          </div>
        </div>

        {/* Pillars: shown here, managed in workspace settings */}
        <div className="space-y-3">
          <SubSectionLabel>Pillars</SubSectionLabel>
          <Panel padding="md" className="min-h-[100px]">
            {pillars.length > 0 && (
              <div className="mb-3 flex flex-wrap gap-2">
                {pillars.map((tag) => (
                  <TagBadge key={tag.id} tag={tag} size="md" />
                ))}
              </div>
            )}
            <Text size="xs" className="text-text-muted">
              Standing areas of the whole workspace, such as DevOps.{" "}
              <Link href={`/w/${workspaceSlug}/settings?section=pillars`} className="underline">
                Manage Pillars in workspace settings
              </Link>
            </Text>
          </Panel>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

const CYCLE_DURATION_OPTIONS = [
  { value: "1", label: "1 week" },
  { value: "2", label: "2 weeks" },
  { value: "3", label: "3 weeks" },
  { value: "4", label: "4 weeks" },
  { value: "6", label: "6 weeks" },
];

const START_DAY_OPTIONS = [
  { value: "1", label: "Monday" },
  { value: "2", label: "Tuesday" },
  { value: "3", label: "Wednesday" },
  { value: "4", label: "Thursday" },
  { value: "5", label: "Friday" },
  { value: "6", label: "Saturday" },
  { value: "0", label: "Sunday" },
];


export default function ProductSettingsPage() {
  const router = useRouter();
  const params = useParams();
  const productSlug = params.productSlug as string;
  const { workspace, workspaceId } = useWorkspace();
  const utils = api.useUtils();

  const { data: product } = api.product.product.getBySlug.useQuery(
    { workspaceId: workspaceId ?? "", slug: productSlug },
    { enabled: !!workspaceId && !!productSlug },
  );

  // `?section=owners` deep-links from the cycle brief's "set a Product owner" prompt.
  const searchParams = useSearchParams();
  const [section, setSection] = useState<SectionId>(
    searchParams.get("section") === "owners" ? "owners" : "general",
  );
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [funTicketIds, setFunTicketIds] = useState(true);
  const [enableCycles, setEnableCycles] = useState(true);
  const [autoCreateLookahead, setAutoCreateLookahead] = useState("2");
  const [cycleDuration, setCycleDuration] = useState("2");
  const [cycleStartDay, setCycleStartDay] = useState("1");
  const [error, setError] = useState<string | null>(null);
  const [targetWorkspaceId, setTargetWorkspaceId] = useState<string | null>(
    null,
  );
  const [moveError, setMoveError] = useState<string | null>(null);
  const [isUploadingLogo, setIsUploadingLogo] = useState(false);
  const logoInputRef = useRef<HTMLInputElement>(null);

  const { data: workspaces } = api.workspace.list.useQuery();

  useEffect(() => {
    if (product) {
      setName(product.name);
      setSlug(product.slug);
      setDescription(product.description ?? "");
      setFunTicketIds(product.funTicketIds);
    }
  }, [product]);

  const updateProduct = api.product.product.update.useMutation({
    onSuccess: async (updated) => {
      if (workspaceId) {
        await utils.product.product.list.invalidate({ workspaceId });
        await utils.product.product.getBySlug.invalidate({
          workspaceId,
          slug: productSlug,
        });
      }
      // The page is keyed by slug - follow it to the new URL if it changed.
      if (workspace && updated.slug !== productSlug) {
        router.replace(
          `/w/${workspace.slug}/products/${updated.slug}/settings`,
        );
      }
    },
    onError: (err) => setError(err.message),
  });

  const invalidateProduct = async () => {
    if (workspaceId) {
      await utils.product.product.list.invalidate({ workspaceId });
      await utils.product.product.getBySlug.invalidate({
        workspaceId,
        slug: productSlug,
      });
    }
  };

  const uploadLogo = api.product.product.uploadLogo.useMutation({
    onSuccess: async () => {
      await invalidateProduct();
      notifications.show({
        title: "Logo updated",
        message: "Product logo has been saved.",
        color: "green",
        autoClose: 3000,
      });
    },
    onError: (err) =>
      notifications.show({
        title: "Upload failed",
        message: err.message,
        color: "red",
        autoClose: 5000,
      }),
  });

  const removeLogo = api.product.product.removeLogo.useMutation({
    onSuccess: async () => {
      await invalidateProduct();
      notifications.show({
        title: "Logo removed",
        message: "Product will use the default icon.",
        color: "blue",
        autoClose: 3000,
      });
    },
    onError: (err) =>
      notifications.show({
        title: "Remove failed",
        message: err.message,
        color: "red",
        autoClose: 5000,
      }),
  });

  const deleteProduct = api.product.product.delete.useMutation({
    onSuccess: async () => {
      if (workspaceId) {
        await utils.product.product.list.invalidate({ workspaceId });
      }
      if (workspace) {
        router.push(`/w/${workspace.slug}/products`);
      }
    },
    onError: (err) => setError(err.message),
  });

  const moveProduct = api.product.product.moveToWorkspace.useMutation({
    onSuccess: async (result) => {
      if (workspaceId) {
        await utils.product.product.list.invalidate({ workspaceId });
      }
      if (targetWorkspaceId) {
        await utils.product.product.list.invalidate({
          workspaceId: targetWorkspaceId,
        });
      }
      // Dependencies on Products left behind cannot cross workspaces (ADR-0002).
      if (result.droppedDependencies > 0) {
        notifications.show({
          title: "Cross-product dependencies removed",
          message: `${result.droppedDependencies} ticket ${result.droppedDependencies === 1 ? "dependency" : "dependencies"} on products in the old workspace ${result.droppedDependencies === 1 ? "was" : "were"} removed.`,
          color: "yellow",
        });
      }
      router.push(`/w/${result.workspaceSlug}/products/${result.slug}`);
    },
    onError: (err) => setMoveError(err.message),
  });

  if (!product || !workspace) return null;

  const trimmedSlug = slug.trim();
  const slugValid = /^[a-z0-9-]+$/.test(trimmedSlug);

  const onSave = () => {
    setError(null);
    updateProduct.mutate({
      id: product.id,
      name: name.trim(),
      slug: trimmedSlug,
      description: description.trim() || undefined,
      funTicketIds,
    });
  };

  const handleLogoFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    if (!file.type.startsWith("image/")) {
      notifications.show({
        title: "Invalid file",
        message: "Please select an image file.",
        color: "red",
      });
      return;
    }

    if (file.size > 5 * 1024 * 1024) {
      notifications.show({
        title: "File too large",
        message: "Please select an image under 5MB.",
        color: "red",
      });
      return;
    }

    setIsUploadingLogo(true);
    const reader = new FileReader();
    reader.onloadend = () => {
      const base64 = (reader.result as string | null)?.split(",")[1];
      if (!base64) {
        setIsUploadingLogo(false);
        return;
      }
      uploadLogo.mutate(
        { id: product.id, base64Data: base64, contentType: file.type },
        { onSettled: () => setIsUploadingLogo(false) },
      );
    };
    reader.onerror = () => {
      setIsUploadingLogo(false);
      notifications.show({
        title: "Upload failed",
        message: "Could not read the selected file.",
        color: "red",
      });
    };
    reader.readAsDataURL(file);
  };

  const onDelete = () => {
    modals.openConfirmModal({
      title: "Delete product",
      children: (
        <Text size="sm">
          This will permanently delete the product and all of its features,
          tickets, research, and retrospectives. This cannot be undone.
        </Text>
      ),
      labels: { confirm: "Delete", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => deleteProduct.mutate({ id: product.id }),
    });
  };

  const backPath = `/w/${workspace.slug}/products/${productSlug}`;

  const moveTargets = (workspaces ?? []).filter(
    (w) =>
      w.id !== workspaceId &&
      w.currentUserRole !== null &&
      w.currentUserRole !== "guest",
  );

  const onMove = () => {
    if (!targetWorkspaceId) return;
    const target = moveTargets.find((w) => w.id === targetWorkspaceId);
    setMoveError(null);
    modals.openConfirmModal({
      title: "Move product",
      children: (
        <Text size="sm">
          Move <strong>{product.name}</strong> to{" "}
          <strong>{target?.name ?? "another workspace"}</strong>? All of its
          tickets, features, research, and insights move with it.
        </Text>
      ),
      labels: { confirm: "Move", cancel: "Cancel" },
      onConfirm: () =>
        moveProduct.mutate({ id: product.id, targetWorkspaceId }),
    });
  };

  const groups: SidebarGroup<SectionId>[] = [
    {
      title: "Product",
      items: [
        { id: "general", label: "General", icon: IconSettings },
        { id: "owners", label: "Product owners", icon: IconUserCheck },
        { id: "flow", label: "Delivery Flow", icon: IconRefresh },
        { id: "areas", label: "Areas", icon: IconMap2 },
        { id: "labels", label: "Labels", icon: IconTags },
        { id: "notion-sync", label: "Notion sync", icon: IconBrandNotion },
      ],
    },
    {
      items: [
        { id: "workspace", label: "Workspace", icon: IconArrowsExchange },
        { id: "danger", label: "Danger zone", icon: IconTrash },
      ],
    },
  ];

  return (
    <SettingsShell>
      <div className="px-6 md:px-10 pt-6 flex items-center justify-between">
        <Link
          href={backPath}
          className="inline-flex items-center gap-1.5 text-sm text-text-muted hover:text-text-primary transition-colors"
        >
          <IconArrowLeft size={16} />
          Back to {product.name}
        </Link>
        {workspaceId && (
          <FavoriteButton
            entityType="page"
            {...buildProductFavoriteTarget({
              pathname: `${backPath}/settings`,
              workspaceSlug: workspace.slug,
              productSlug,
              productName: product.name,
            })}
            workspaceId={workspaceId}
          />
        )}
      </div>

      <SettingsHero
        eyebrow={`Product · ${product.name}`}
        icon={IconSettings}
        title="Settings"
        description="Configure this product's general information, delivery flow, labels, and workspace."
      />

      <SettingsLayout
        sidebar={
          <SettingsSidebar<SectionId>
            groups={groups}
            activeId={section}
            onSelect={setSection}
          />
        }
      >
        {section === "general" && (
          <SettingsSection
            icon={IconSettings}
            title="General"
            description="Basic product information."
          >
            <SettingsField
              label="Logo"
              sublabel="Shown in the products list. PNG or JPG, up to 5MB."
              action={
                <Group gap="xs">
                  <SettingsFieldButton
                    onClick={() => logoInputRef.current?.click()}
                  >
                    {isUploadingLogo
                      ? "Uploading…"
                      : product.logoUrl
                        ? "Replace"
                        : "Upload"}
                  </SettingsFieldButton>
                  {product.logoUrl && (
                    <SettingsFieldButton
                      onClick={() => removeLogo.mutate({ id: product.id })}
                    >
                      Remove
                    </SettingsFieldButton>
                  )}
                </Group>
              }
            >
              <Group gap="sm" align="center">
                <Avatar
                  src={product.logoUrl ?? null}
                  size={48}
                  radius="md"
                  color="brand"
                  className="bg-surface-tertiary text-text-primary"
                >
                  {product.name.charAt(0).toUpperCase()}
                </Avatar>
                <span className="text-text-muted text-[12px]">
                  {product.logoUrl ? "Custom logo" : "Using the default icon"}
                </span>
              </Group>
              <input
                ref={logoInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={handleLogoFileChange}
              />
            </SettingsField>

            <SettingsField
              label="Name"
              sublabel="The display name for this product."
            >
              <TextInput
                value={name}
                onChange={(e) => setName(e.currentTarget.value)}
                size="xs"
                maxLength={120}
                className="max-w-xs"
              />
            </SettingsField>

            <SettingsField
              label="Slug"
              sublabel="Used in this product's URL. Lowercase letters, numbers, and hyphens only. Existing links using the old slug will stop working."
            >
              <TextInput
                value={slug}
                onChange={(e) =>
                  setSlug(e.currentTarget.value.toLowerCase())
                }
                size="xs"
                maxLength={60}
                className="max-w-xs"
                error={
                  trimmedSlug && !slugValid
                    ? "Lowercase letters, numbers, and hyphens only"
                    : undefined
                }
              />
            </SettingsField>

            <SettingsField
              label="Fun ticket IDs"
              sublabel="Use memorable word pairs (e.g. swift.falcon) instead of sequential IDs."
            >
              <Switch
                checked={funTicketIds}
                onChange={(e) => setFunTicketIds(e.currentTarget.checked)}
                size="sm"
              />
            </SettingsField>

            <SettingsField
              label="Description"
              sublabel="A short summary shown on the product overview."
            >
              <Textarea
                value={description}
                onChange={(e) => setDescription(e.currentTarget.value)}
                size="xs"
                autosize
                minRows={1}
                maxRows={3}
                maxLength={2000}
                className="max-w-md"
              />
            </SettingsField>

            {error && (
              <Text size="sm" c="red" className="mt-3">
                {error}
              </Text>
            )}

            <div className="mt-4 flex justify-end">
              <Button
                size="xs"
                color="brand"
                onClick={onSave}
                loading={updateProduct.isPending}
                disabled={!name.trim() || !slugValid}
              >
                Save changes
              </Button>
            </div>
          </SettingsSection>
        )}

        {section === "flow" && (
          <>
            <SettingsSection
              icon={IconRefresh}
              title="Cycles"
              description="Time-boxed iterations to group and track tickets."
            >
              <SettingsField
                label="Enable cycles"
                sublabel="Group and track tickets in time-boxed iterations."
              >
                <Switch
                  checked={enableCycles}
                  onChange={(e) => setEnableCycles(e.currentTarget.checked)}
                  size="sm"
                />
              </SettingsField>
              {enableCycles && (
                <>
                  <SettingsField
                    label="Auto-create cycles"
                    sublabel="How many upcoming cycles to pre-generate. Set to Off to create cycles manually."
                  >
                    <Select
                      value={autoCreateLookahead}
                      onChange={(v) => v && setAutoCreateLookahead(v)}
                      data={[
                        { value: "0", label: "Off" },
                        { value: "1", label: "1 ahead" },
                        { value: "2", label: "2 ahead" },
                        { value: "3", label: "3 ahead" },
                      ]}
                      size="xs"
                      comboboxProps={{ withinPortal: true }}
                      className="max-w-[160px]"
                    />
                  </SettingsField>
                  {autoCreateLookahead !== "0" && (
                    <>
                      <SettingsField
                        label="Cadence"
                        sublabel="Default length for each cycle."
                      >
                        <Select
                          value={cycleDuration}
                          onChange={(v) => v && setCycleDuration(v)}
                          data={CYCLE_DURATION_OPTIONS}
                          size="xs"
                          comboboxProps={{ withinPortal: true }}
                          className="max-w-[160px]"
                        />
                      </SettingsField>
                      <SettingsField
                        label="Start day"
                        sublabel="Which day of the week cycles begin."
                      >
                        <Select
                          value={cycleStartDay}
                          onChange={(v) => v && setCycleStartDay(v)}
                          data={START_DAY_OPTIONS}
                          size="xs"
                          comboboxProps={{ withinPortal: true }}
                          className="max-w-[160px]"
                        />
                      </SettingsField>
                    </>
                  )}
                </>
              )}
            </SettingsSection>

            <SettingsSection
              icon={IconLayoutList}
              title="Stages"
              description="Workflow stages for each entity type."
            >
              <StageRow
                label="Tickets"
                description="Workflow stages for tickets."
                stages={TICKET_STATUSES}
              />
              <StageRow
                label="Epics"
                description="Lifecycle stages for epics."
                stages={EPIC_STATUSES}
              />
              <StageRow
                label="Cycles"
                description="Lifecycle stages for cycles."
                stages={CYCLE_STATUSES}
              />
              <StageRow
                label="Features"
                description="Lifecycle stages for features."
                stages={FEATURE_STATUSES}
              />
            </SettingsSection>
          </>
        )}

        {section === "owners" && (
          <SettingsSection
            icon={IconUserCheck}
            title="Product owners"
            description="The people accountable for what this product aims for. They sign off its Cycle briefs: the plan's first publish, later changes to its outcomes, and carry-overs."
          >
            <ProductOwnersSettings productId={product.id} />
          </SettingsSection>
        )}

        {section === "areas" && (
          <SettingsSection
            icon={IconMap2}
            title="Areas"
            description="Areas divide this product into its major parts, and every feature belongs to exactly one - for example: Onboarding, Billing, Notifications, Search, Admin. Define 5-10 areas along a single principle (product parts, platforms, or journey steps - not a mix). Use labels for anything that applies across areas, like a technology or a team. Deleting an area does not delete its features; they just become unassigned."
          >
            <AreaManagement productId={product?.id ?? ""} />
          </SettingsSection>
        )}

        {section === "labels" && (
          <SettingsSection
            icon={IconTags}
            title="Labels"
            description="Freeform tags for filtering (e.g. tech-debt, urgent, mobile). Click a label to rename it. Feature registry Areas are managed in the Areas section; the workspace's Pillars, its standing areas of work, in workspace settings."
          >
            <TagManagementSection workspaceId={workspaceId ?? ""} workspaceSlug={workspace?.slug ?? ""} />
          </SettingsSection>
        )}

        {section === "notion-sync" && (
          <SettingsSection
            icon={IconBrandNotion}
            title="Notion sync"
            description="Link this product's ticket board to a Notion backlog database. Rows in the database sync as tickets in this product."
          >
            <NotionSyncSettings productId={product.id} />
          </SettingsSection>
        )}

        {section === "workspace" && (
          <SettingsSection
            icon={IconArrowsExchange}
            title="Move to another workspace"
            description="Move this product and all of its data (tickets, features, research, and insights) to a workspace you belong to."
          >
            <SettingsField
              label="Destination workspace"
              sublabel="Only workspaces you're a member of are listed."
              action={
                <Button
                  size="xs"
                  variant="light"
                  leftSection={<IconArrowsExchange size={14} />}
                  onClick={onMove}
                  loading={moveProduct.isPending}
                  disabled={!targetWorkspaceId}
                >
                  Move
                </Button>
              }
            >
              <Select
                value={targetWorkspaceId}
                onChange={setTargetWorkspaceId}
                placeholder={
                  moveTargets.length > 0
                    ? "Select a workspace…"
                    : "No other workspaces available"
                }
                disabled={moveTargets.length === 0}
                data={moveTargets.map((w) => ({ value: w.id, label: w.name }))}
                size="xs"
                comboboxProps={{ withinPortal: true }}
                className="max-w-xs"
              />
            </SettingsField>
            {moveError && (
              <Text size="sm" c="red" className="mt-3">
                {moveError}
              </Text>
            )}
          </SettingsSection>
        )}

        {section === "danger" && (
          <SettingsDangerZone icon={IconShieldExclamation}>
            <SettingsDangerRow
              title="Delete this product"
              description="Permanently removes all features, tickets, research, and retrospectives. This cannot be undone."
              action={
                <Button
                  color="red"
                  variant="outline"
                  size="xs"
                  onClick={onDelete}
                  loading={deleteProduct.isPending}
                >
                  Delete
                </Button>
              }
            />
          </SettingsDangerZone>
        )}
      </SettingsLayout>
    </SettingsShell>
  );
}
