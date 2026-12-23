"use client";

import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { UserAvatar } from "@/components/ui/user-cell";
import { Crown, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { clearProjectsCache } from "@/hooks/use-project-context";
import { reloadProjectContext } from "@/lib/project-navigation";
import { ACTION_ICON } from "@/lib/action-icons";
import { signInAgainForOrganization } from "@/lib/sign-in-again";

type Member = { id: string; name: string; email: string; role: string; image?: string | null };

/** The same words as the role badges in the members table behind this dialog. */
const ROLE_LABEL: Record<string, string> = {
  org_admin: "Org Admin",
  project_admin: "Project Admin",
  project_editor: "Project Editor",
  project_viewer: "Project Viewer",
};

interface TransferOwnershipDialogProps {
  organizationId: string;
  organizationName: string;
  members: Member[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onInvite: () => void;
}

/** Owner-only: hands the organization to an existing member. Remount with a new `key` per opening so it starts clean. */
export function TransferOwnershipDialog({ organizationId, organizationName, members, open, onOpenChange, onInvite }: TransferOwnershipDialogProps) {
  const [memberId, setMemberId] = useState("");
  const [typedName, setTypedName] = useState("");
  const [isTransferring, setIsTransferring] = useState(false);
  const [needsReauth, setNeedsReauth] = useState(false);
  const [newOwnerName, setNewOwnerName] = useState<string | null>(null);
  const candidates = members.filter((member) => member.role !== "org_owner");
  const selected = candidates.find((member) => member.id === memberId);
  const selectedName = selected ? selected.name || selected.email : null;
  const expectedName = organizationName.trim();
  const confirmed = !!selected && typedName.trim() !== "" && typedName.trim() === expectedName;

  const transfer = async () => {
    if (!confirmed || isTransferring) return;
    setIsTransferring(true);
    try {
      const response = await fetch(`/api/organizations/${organizationId}/transfer-ownership`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ memberId, confirmName: typedName.trim() }),
      });
      const data = await response.json().catch(() => null);
      if (!data) toast.error("No response from the server. Reload the page to see who owns the organization.");
      else if (data.code === "REAUTH_REQUIRED") setNeedsReauth(true);
      else if (!data.success) toast.error(data.error || "Failed to transfer ownership");
      else setNewOwnerName(selectedName);
    } catch {
      toast.error("Lost contact with the server. Reload the page to see who owns the organization.");
    }
    setIsTransferring(false);
  };

  const close = (next: boolean) => {
    if (isTransferring) return;
    onOpenChange(next);
    // The whole app still shows owner-only actions until it loads the new role.
    if (!next && newOwnerName) reloadProjectContext(clearProjectsCache, "/org-admin?tab=members");
  };

  if (newOwnerName) {
    return (
      <Dialog open={open} onOpenChange={close}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Ownership transferred</DialogTitle>
            <DialogDescription className="break-words">
              {newOwnerName} now owns {organizationName}. You are an Org Admin.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button onClick={() => close(false)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Crown className={`h-5 w-5 shrink-0 ${ACTION_ICON.settings}`} />
            Transfer ownership
          </DialogTitle>
          <DialogDescription className="break-words">
            {candidates.length > 0
              ? `Make another member the owner of ${organizationName}.`
              : "There is no one to transfer to yet. Invite the new owner first. Once they accept, you can choose them here."}
          </DialogDescription>
        </DialogHeader>
        {candidates.length > 0 ? (
          <form
            id="transfer-ownership-form"
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void transfer();
            }}
          >
            <div className="space-y-2">
              <Label htmlFor="transfer-owner-member">New owner</Label>
              <Select value={memberId} onValueChange={setMemberId} disabled={isTransferring}>
                <SelectTrigger id="transfer-owner-member">
                  <SelectValue placeholder="Choose a member">
                    {selected && (
                      <span className="flex min-w-0 items-center gap-2">
                        <UserAvatar name={selectedName} userId={selected.id} image={selected.image} className="h-5 w-5" />
                        <span className="truncate">{selectedName}</span>
                      </span>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent className="w-[var(--radix-select-trigger-width)]">
                  {candidates.map((member) => (
                    <SelectItem key={member.id} value={member.id} textValue={member.name || member.email}>
                      <span className="flex max-w-[calc(var(--radix-select-trigger-width)-3.5rem)] items-center gap-2">
                        <UserAvatar name={member.name || member.email} userId={member.id} image={member.image} className="h-6 w-6" />
                        <span className="min-w-0">
                          <span className="block truncate">{member.name || member.email}</span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {ROLE_LABEL[member.role] ?? "Project Viewer"}{member.name ? `, ${member.email}` : ""}
                          </span>
                        </span>
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <Alert>
              <AlertTitle>What changes</AlertTitle>
              <AlertDescription>
                <ul className="mt-1 list-disc space-y-1 pl-5">
                  <li>The new owner controls billing and can delete the organization</li>
                  <li>You become an Org Admin and keep access to every project</li>
                  <li>Only the new owner can transfer it back</li>
                </ul>
              </AlertDescription>
            </Alert>
            {needsReauth && (
              <Alert role="alert">
                <AlertTitle>Sign in again to continue</AlertTitle>
                <AlertDescription className="space-y-2">
                  <p>For your safety, sign in again, then reopen this dialog and confirm within a few minutes.</p>
                  <Button type="button" size="sm" variant="outline" onClick={() => void signInAgainForOrganization(organizationId)}>
                    Sign in again
                  </Button>
                </AlertDescription>
              </Alert>
            )}
            <div className="space-y-2">
              <Label htmlFor="transfer-owner-confirm">Type the organization name to confirm</Label>
              <Input
                id="transfer-owner-confirm"
                value={typedName}
                onChange={(event) => setTypedName(event.target.value)}
                placeholder={expectedName}
                autoComplete="off"
                disabled={isTransferring}
              />
            </div>
          </form>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => close(false)} disabled={isTransferring}>
            Cancel
          </Button>
          {candidates.length > 0 ? (
            <Button type="submit" form="transfer-ownership-form" disabled={!confirmed || isTransferring}>
              {isTransferring && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Transfer ownership
            </Button>
          ) : (
            <Button type="button" onClick={() => { onOpenChange(false); onInvite(); }}>Invite member</Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
