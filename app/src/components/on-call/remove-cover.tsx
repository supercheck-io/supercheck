"use client";

import { ConfirmDelete } from "@/components/on-call/confirm-delete";
import { personName, shiftRange } from "@/components/on-call/format";
import { useOnCallSave, type Person } from "@/hooks/use-on-call";

/** Asks first: removing cover changes who is on call at once. */
export function RemoveCover({ scheduleId, cover, currentUserId, onClose }: { scheduleId: string; cover: { id: string; person: Person; startsAt: string; endsAt: string }; currentUserId: string | undefined; onClose: () => void }) {
  const { save } = useOnCallSave();
  return (
    <ConfirmDelete
      title={cover.person.id === currentUserId ? "Remove your cover?" : `Remove cover by ${personName(cover.person, currentUserId)}?`}
      description={`${shiftRange(cover)}. The rotation, or other cover, applies again for this time.`}
      action="Remove cover"
      onClose={onClose}
      onConfirm={() => void save("DELETE", `/api/on-call/schedules/${scheduleId}/covers/${cover.id}`, undefined, { success: "Cover removed" })}
    />
  );
}
