"use client";

import { useState } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { useSession } from "@/utils/auth-client";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MoreHorizontal, UserCheck, UserX, Loader2, Trash2, ShieldOff } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { toast } from "sonner";
import { ImpersonateDialog } from "./impersonate-dialog";
import { BanUserDialog } from "./ban-user-dialog";
import { DeleteUserDialog } from "./delete-user-dialog";
import { AdminUser } from "./user-columns";

interface UserActionsProps {
  user: AdminUser;
  onUserUpdate: () => void;
}

const handleUnbanUser = async (userId: string, onUpdate: () => void) => {
  try {
    const response = await fetch("/api/admin/users", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        userId,
        action: "unban",
      }),
    });

    const data = await response.json();

    if (data.success) {
      toast.success("User unbanned successfully");
      onUpdate();
    } else {
      toast.error(data.error || "Failed to unban user");
    }
  } catch (error) {
    console.error("Error unbanning user:", error);
    toast.error("Failed to unban user");
  }
};

export function UserActions({ user, onUserUpdate }: UserActionsProps) {
  const { data: session } = useSession();
  const [impersonateDialogOpen, setImpersonateDialogOpen] = useState(false);
  const [banDialogOpen, setBanDialogOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [isUnbanning, setIsUnbanning] = useState(false);
  const [resetDialogOpen, setResetDialogOpen] = useState(false);
  const [isResetting, setIsResetting] = useState(false);

  const handleResetTwoFactor = async () => {
    setIsResetting(true);
    try {
      const response = await fetch(`/api/admin/users/${user.id}/two-factor`, { method: "DELETE" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) return void toast.error(data.error || "Failed to reset two-factor authentication");
      toast.success("Two-factor authentication reset");
      setResetDialogOpen(false);
      onUserUpdate();
    } catch {
      toast.error("Failed to reset two-factor authentication");
    } finally {
      setIsResetting(false);
    }
  };

  const currentUser = session?.user;
  const isCurrentUser = currentUser?.id === user.id;
  const isSuperAdminRow = user.role === "super_admin";

  const handleUnban = async () => {
    setIsUnbanning(true);
    try {
      await handleUnbanUser(user.id, onUserUpdate);
    } finally {
      setIsUnbanning(false);
    }
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" className="h-8 w-8 p-0">
            <span className="sr-only">Open actions for {user.name || user.email}</span>
            <MoreHorizontal className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuLabel>Actions</DropdownMenuLabel>
          <DropdownMenuItem
            onClick={() => setImpersonateDialogOpen(true)}
            disabled={isCurrentUser || isSuperAdminRow}
            title={isSuperAdminRow ? "Super admins can't be impersonated" : undefined}
          >
            <UserCheck className="mr-2 h-4 w-4" />
            {isCurrentUser ? "Can't Impersonate Yourself" : isSuperAdminRow ? "Can't Impersonate a Super Admin" : "Impersonate"}
          </DropdownMenuItem>
          {user.twoFactorEnabled && !isCurrentUser && (
            <DropdownMenuItem onClick={() => setResetDialogOpen(true)} variant="destructive">
              <ShieldOff className="mr-2 h-4 w-4" />
              Reset two-factor
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          {user.banned ? (
            <DropdownMenuItem
              onClick={handleUnban}
              disabled={isCurrentUser || isUnbanning}
            >
              {isUnbanning ? (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              ) : (
                <UserCheck className="mr-2 h-4 w-4" />
              )}
              {isCurrentUser ? "Can't Unban Yourself" : "Unban User"}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem
              onClick={() => setBanDialogOpen(true)}
              variant="destructive"
              disabled={isCurrentUser}
            >
              <UserX className="mr-2 h-4 w-4" />
              {isCurrentUser ? "Can't Ban Yourself" : "Ban User"}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            onClick={() => setDeleteDialogOpen(true)}
            variant="destructive"
            disabled={isCurrentUser}
          >
            <Trash2 className="mr-2 h-4 w-4" />
            {isCurrentUser ? "Can't Delete Yourself" : "Delete User"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <AlertDialog open={resetDialogOpen} onOpenChange={setResetDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Reset two-factor for {user.name || user.email}?</AlertDialogTitle>
            <AlertDialogDescription>
              Only do this after verifying the request came from {user.email}. It removes their authenticator and backup
              codes, signs them out everywhere, revokes their CLI tokens and connected apps, and emails them.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isResetting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className={buttonVariants({ variant: "destructive" })}
              onClick={(event) => {
                event.preventDefault();
                void handleResetTwoFactor();
              }}
              disabled={isResetting}
            >
              {isResetting && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Reset two-factor
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <ImpersonateDialog
        open={impersonateDialogOpen}
        onOpenChange={setImpersonateDialogOpen}
        userId={user.id}
        userName={user.name}
        userEmail={user.email}
      />

      <BanUserDialog
        open={banDialogOpen}
        onOpenChange={setBanDialogOpen}
        userId={user.id}
        userName={user.name}
        userEmail={user.email}
        onSuccess={onUserUpdate}
      />

      <DeleteUserDialog
        open={deleteDialogOpen}
        onOpenChange={setDeleteDialogOpen}
        userId={user.id}
        userName={user.name}
        userEmail={user.email}
        onSuccess={onUserUpdate}
      />
    </>
  );
}
