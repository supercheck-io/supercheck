"use client";

import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { TagSelector, type Tag } from "@/components/ui/tag-selector";
import { useMonitorTags, useTags, useTagMutations } from "@/hooks/use-tags";
import { useHydrated } from "@/hooks/use-hydrated";
import { useProjectContext } from "@/hooks/use-project-context";
import { useSession } from "@/utils/auth-client";
import { normalizeRole } from "@/lib/rbac/role-normalizer";
import { canCreateTags, canDeleteTags } from "@/lib/rbac/client-permissions";

/** Project tag picker for the monitor form, with the same create and delete rights as the test and requirement forms. */
export function MonitorTagsField({
  value,
  onChange,
  disabled,
}: {
  value: Tag[];
  onChange: (tags: Tag[]) => void;
  disabled?: boolean;
}) {
  const { tags: availableTags, isLoading } = useTags();
  const { createTag, deleteTag } = useTagMutations();
  const { currentProject } = useProjectContext();
  const { data: session } = useSession();
  const role = currentProject?.userRole ? normalizeRole(currentProject.userRole) : null;

  // Project editors delete only their own tags; admins and above delete any.
  const canDeleteTag = (tag: Tag) =>
    !!role && canDeleteTags(role) && (role.toString() !== "project_editor" || tag.createdByUserId === session?.user?.id);

  return (
    <TagSelector
      value={value}
      onChange={onChange}
      availableTags={availableTags}
      onCreateTag={role && canCreateTags(role) ? (name, color) => createTag.mutateAsync({ name, color }) : undefined}
      onDeleteTag={
        role && canDeleteTags(role)
          ? async (tagId) => {
              const result = await deleteTag.mutateAsync(tagId);
              toast.success(`${result.deletedTag?.name || "Tag"} deleted successfully`);
            }
          : undefined
      }
      canDeleteTag={canDeleteTag}
      placeholder="Select or create tags to organize monitors..."
      disabled={disabled || isLoading}
    />
  );
}

/** Read-only tags under the monitor detail title; wraps when there are many, long names truncate with the full name on hover. */
export function MonitorTagList({ monitorId }: { monitorId: string }) {
  const { data } = useMonitorTags(monitorId);
  // A restored cache can hold tags the server HTML never had (#418): show them after hydration.
  const tags = useHydrated() ? data : undefined;
  if (!tags?.length) return null;
  return (
    <ul className="mt-1.5 flex flex-wrap gap-1" aria-label="Tags" data-testid="monitor-detail-tags">
      {tags.map((tag) => (
        <li key={tag.id} className="min-w-0">
          <Badge
            variant="secondary"
            className="block max-w-[12rem] truncate text-xs"
            title={tag.name}
            style={tag.color ? { backgroundColor: tag.color + "20", color: tag.color } : {}}
          >
            {tag.name}
          </Badge>
        </li>
      ))}
    </ul>
  );
}
