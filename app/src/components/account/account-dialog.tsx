"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { authClient, useSession } from "@/utils/auth-client";
import { useAppConfig } from "@/hooks/use-app-config";
import { UserAvatar } from "@/components/ui/user-cell";
import { Avatar, AvatarImage } from "@/components/ui/avatar";
import { AVATAR_PRESETS, defaultAvatarFor, isAvatarPreset } from "@/lib/avatar-presets";
import { nameSchema } from "@/lib/validations/auth";
import { cn } from "@/lib/utils";
import * as RadioGroup from "@radix-ui/react-radio-group";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ConnectedApps } from "@/components/connected-apps/connected-apps";
import { SecurityTab } from "@/components/account/security-tab";
import { LeaveOrganizationDialog } from "@/components/leave-organization-dialog";

const AVATAR_SIZE = 256;
const MAX_INPUT_BYTES = 10 * 1024 * 1024;
const ACCEPTED = ["image/png", "image/jpeg", "image/webp"];

/** Center-crop to a square and downscale, so the upload stays small and well under the server's 2 MB cap. */
async function toAvatarBlob(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = AVATAR_SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not process image");
  ctx.drawImage(
    bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, AVATAR_SIZE, AVATAR_SIZE,
  );
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.9));
  if (!blob) throw new Error("Could not process image");
  return blob;
}

function refreshSession() {
  authClient.$store.notify("$sessionSignal");
}

function ProfileTab({ onClose }: { onClose: () => void }) {
  const { data: session } = useSession();
  const { isCloudHosted, isFetched } = useAppConfig();
  const user = session?.user;
  // The server blocks photo changes while impersonating; keep the whole form read-only for consistency.
  const impersonating = !!(session?.session as { impersonatedBy?: string | null } | undefined)?.impersonatedBy;
  const [name, setName] = useState(user?.name ?? "");
  // A chosen preset is staged until Save; uploads and removals apply at once.
  const [preset, setPreset] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const trimmed = name.trim();
  const nameCheck = nameSchema.safeParse(trimmed);
  const nameError = nameCheck.success ? null : nameCheck.error.issues[0].message;
  const nameDirty = trimmed !== (user?.name ?? "");
  // The picture shown today: an uploaded photo, a chosen preset, or the default preset for the name.
  const current = user?.image ?? defaultAvatarFor(user?.id || user?.name || user?.email || "");
  const selected = preset ?? current;
  // Compared with the stored image, so picking the shown default saves it and a later rename keeps it.
  const presetDirty = preset !== null && preset !== user?.image;
  const dirty = nameDirty || presetDirty;

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!dirty || (nameDirty && nameError)) return;
    setSaving(true);
    try {
      if (presetDirty) {
        const response = await fetch("/api/users/me/avatar", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ preset }),
        });
        if (!response.ok) throw new Error("Could not update your avatar");
      }
      if (nameDirty) {
        const { error } = await authClient.updateUser({ name: trimmed });
        if (error) throw new Error("Could not update your name");
      }
      refreshSession();
      toast.success("Profile updated");
      onClose();
    } catch (error) {
      refreshSession(); // The avatar may have saved before the name failed.
      toast.error(error instanceof Error ? error.message : "Could not update your profile");
    } finally {
      setSaving(false);
    }
  }

  async function uploadPhoto(file: File) {
    if (!ACCEPTED.includes(file.type)) return void toast.error("Choose a PNG, JPEG or WebP image");
    if (file.size > MAX_INPUT_BYTES) return void toast.error("Image is too large");
    setPhotoBusy(true);
    try {
      const body = new FormData();
      body.append("file", await toAvatarBlob(file), "avatar.webp");
      const response = await fetch("/api/users/me/avatar", { method: "POST", body });
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error ?? "Upload failed");
      }
      setPreset(null);
      refreshSession();
      toast.success("Photo updated");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Upload failed");
    } finally {
      setPhotoBusy(false);
      if (fileInput.current) fileInput.current.value = "";
    }
  }

  async function removePhoto() {
    setPhotoBusy(true);
    try {
      const response = await fetch("/api/users/me/avatar", { method: "DELETE" });
      if (!response.ok) throw new Error("Could not remove photo");
      setPreset(null);
      refreshSession();
      toast.success("Photo removed");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not remove photo");
    } finally {
      setPhotoBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-4">
        <UserAvatar name={user?.name || user?.email} userId={user?.id} image={selected} allowExternalImage className="h-16 w-16" data-testid="account-avatar" />
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="sm" disabled={photoBusy || saving || impersonating} onClick={() => fileInput.current?.click()}>
            Upload photo
          </Button>
          {/* Only an uploaded or sign-in photo can be removed; presets are switched in the grid. */}
          {user?.image && !isAvatarPreset(user.image) && (
            <Button type="button" variant="ghost" size="sm" disabled={photoBusy || saving || impersonating} onClick={removePhoto}>
              Remove photo
            </Button>
          )}
          <input
            ref={fileInput}
            type="file"
            accept={ACCEPTED.join(",")}
            className="hidden"
            data-testid="account-photo-input"
            onChange={(e) => e.target.files?.[0] && void uploadPhoto(e.target.files[0])}
          />
        </div>
      </div>

      <form onSubmit={save} className="space-y-4">
        <fieldset className="space-y-2" disabled={!user || impersonating || saving || photoBusy}>
          <legend className="text-sm font-medium leading-none">Avatar</legend>
          <RadioGroup.Root
            value={selected}
            onValueChange={setPreset}
            className="grid grid-cols-6 gap-2 pt-2 sm:grid-cols-8"
          >
            {AVATAR_PRESETS.map((src, i) => (
              <RadioGroup.Item
                key={src}
                value={src}
                aria-label={`Avatar ${i + 1}`}
                // Radix skips onValueChange for the checked item; clicking the shown default should still save it.
                onClick={() => setPreset(src)}
                className={cn(
                  "w-fit rounded-full outline-none ring-offset-2 ring-offset-background transition focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                  "data-[state=checked]:ring-2 data-[state=checked]:ring-primary data-[state=unchecked]:hover:opacity-80",
                )}
              >
                <Avatar className="h-10 w-10">
                  <AvatarImage src={src} alt="" />
                </Avatar>
              </RadioGroup.Item>
            ))}
          </RadioGroup.Root>
        </fieldset>
        <div className="space-y-2">
          <Label htmlFor="account-name">Name</Label>
          <Input id="account-name" disabled={impersonating} value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!nameError} />
          {nameError && nameDirty && <p role="alert" className="text-xs text-destructive">{nameError}</p>}
        </div>
        <div className="space-y-2">
          <Label htmlFor="account-email">Email</Label>
          <Input id="account-email" value={user?.email ?? ""} readOnly disabled />
        </div>
        <div className="flex justify-end">
          <Button type="submit" disabled={impersonating || saving || photoBusy || !dirty || (nameDirty && !!nameError)}>{saving ? "Saving..." : "Save changes"}</Button>
        </div>
      </form>
      <LeaveOrganizationDialog />
      {!impersonating && isFetched && isCloudHosted && (
        <div className="flex items-center justify-between gap-4 rounded-md border p-3">
          <div className="min-w-0">
            <p className="text-sm font-medium">Delete account</p>
            <p className="text-sm text-muted-foreground">Removes your profile and sign-ins for good.</p>
          </div>
          <Button asChild variant="outline" size="sm" className="shrink-0 text-destructive">
            <Link href="/account/delete">Delete</Link>
          </Button>
        </div>
      )}
    </div>
  );
}

export function AccountDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { isMcpEnabled } = useAppConfig();
  const { data: session } = useSession();
  // Remount once the session loads, so the name field starts from the real name.
  const profile = <ProfileTab key={session?.user?.id ?? "loading"} onClose={() => onOpenChange(false)} />;
  const [guarded, setGuarded] = useState(false);
  const keepOpen = (event: Event) => {
    if (guarded) event.preventDefault();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg" hideClose={guarded} onEscapeKeyDown={keepOpen} onInteractOutside={keepOpen}>
        <DialogHeader>
          <DialogTitle>Account</DialogTitle>
          <DialogDescription>Manage your profile, sign-in security{isMcpEnabled ? " and connected apps" : ""}.</DialogDescription>
        </DialogHeader>
        <Tabs defaultValue="profile">
          <TabsList>
            <TabsTrigger value="profile">Profile</TabsTrigger>
            <TabsTrigger value="security">Security</TabsTrigger>
            {isMcpEnabled && <TabsTrigger value="connected-apps">Connected apps</TabsTrigger>}
          </TabsList>
          <TabsContent value="profile" forceMount className="pt-4 data-[state=inactive]:hidden">{profile}</TabsContent>
          {/* Kept mounted so backup codes on screen survive a tab switch. */}
          <TabsContent value="security" forceMount className="pt-4 max-h-[60vh] overflow-y-auto data-[state=inactive]:hidden"><SecurityTab onGuardChange={setGuarded} /></TabsContent>
          {isMcpEnabled && <TabsContent value="connected-apps" className="pt-4 max-h-[60vh] overflow-y-auto"><ConnectedApps /></TabsContent>}
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
