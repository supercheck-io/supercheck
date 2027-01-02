"use client";

import React, { useState, useEffect, useMemo, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { InfoPopover } from "@/components/ui/info-popover";
import {
  Eye,
  User,
  Shield,
  Crown,
  Info,
  UserPlus,
  Mail,
  Loader2,
  FolderOpen,
  CheckCircle2,
  XCircle,
  TriangleAlert,
  MinusCircle,
} from "lucide-react";
import { toast } from "sonner";
import { useOffCallPreview } from "@/hooks/use-on-call";
import { OffCallWarning } from "./off-call-warning";
import { Textarea } from "@/components/ui/textarea";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { CopyButton } from "@/components/ui/copy-button";
import { dollars, plusUpgradeHint } from "@/components/billing/member-seats";
import catalog from "@/lib/billing/plan-catalog.json";
import { UserAvatar } from "@/components/ui/user-cell";
import {
  inviteMemberSchema,
  parseInviteEmails,
  updateMemberSchema,
} from "@/lib/validations/member";
import { z } from "zod";
import { cn } from "@/lib/utils";

interface Project {
  id: string;
  name: string;
  description?: string;
}

interface MemberData {
  id?: string;
  name?: string;
  email: string;
  image?: string | null;
  role: string;
  selectedProjects: string[];
}

/** Seats as the server counts them: members plus unanswered invitations. */
export interface InviteSeats {
  plan: string | null;
  current: number;
  limit: number;
  extraMemberPriceCents: number;
}

/** What the invite or update request answered. A refused invitation has `error`; a thrown error also counts as refused. */
export interface MemberSubmitResult {
  successMessage?: string;
  warning?: string;
  error?: string;
  status?: number;
  code?: string;
  /** Seconds until the server accepts another invitation. */
  retryAfter?: number;
  /** Set when the invitation exists but its email could not be sent. */
  inviteLink?: string;
}

interface InviteResult {
  email: string;
  state: "sent" | "unmailed" | "failed" | "skipped" | "unknown";
  message: string;
  inviteLink?: string;
}

// An unsent email's link is shown nowhere else, so it survives the next send and a reopen.
const keptLinks = (results: InviteResult[]) => results.filter((r) => r.state === "unmailed");

// After these, the rest of the batch would be refused too.
const STOP_STATUSES = new Set([401, 403, 429, 503]);

function handOverLink(email: string, link: string) {
  toast.warning(`The invitation email to ${email} could not be sent. Copy the invite link and share it yourself.`, {
    duration: Infinity,
    action: { label: "Copy link", onClick: () => { void navigator.clipboard.writeText(link).then(() => toast.success("Invite link copied")); } },
  });
}

const resultIcons = {
  sent: { icon: CheckCircle2, color: "text-success" },
  unmailed: { icon: TriangleAlert, color: "text-warning" },
  failed: { icon: XCircle, color: "text-destructive" },
  skipped: { icon: MinusCircle, color: "text-muted-foreground" },
  unknown: { icon: TriangleAlert, color: "text-warning" },
};

interface MemberAccessDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: "invite" | "edit";
  member?: MemberData;
  projects: Project[];
  onSubmit: (
    memberData: MemberData
  ) => Promise<MemberSubmitResult | void>;
  /** Invite mode. Omit where there is no seat limit; `null` when the count cannot be read. */
  seats?: InviteSeats | null;
  maxPerBatch?: number;
  isLoading?: boolean;
  isCloudMode?: boolean;
  // Server only lets org owners assign org_admin.
  actorRole?: string;
}

const rolesRequiringProjectSelection = new Set([
  "project_editor",
  "project_admin",
]);

const allAccessLevels = [
  {
    role: "project_viewer",
    label: "Viewer",
    fullLabel: "Project Viewer",
    description: "Sees all projects, changes nothing. Never on call.",
    fullDescription:
      "Sees all projects, changes nothing. Never on call.",
    icon: Eye,
    color: "text-slate-500",
    bgColor: "bg-slate-500/10",
    borderColor: "border-slate-500/20",
  },
  {
    role: "project_editor",
    label: "Editor",
    fullLabel: "Project Editor",
    description: "Creates and edits in the projects you pick. Can be on call for them.",
    fullDescription:
      "Creates and edits in the projects you pick. Can be on call for them.",
    icon: User,
    color: "text-blue-500",
    bgColor: "bg-blue-500/10",
    borderColor: "border-blue-500/20",
  },
  {
    role: "project_admin",
    label: "Project Admin",
    fullLabel: "Project Admin",
    description: "Runs the projects you pick and decides who is paged. Can be on call.",
    fullDescription:
      "Runs the projects you pick and decides who is paged. Can be on call.",
    icon: Shield,
    color: "text-amber-500",
    bgColor: "bg-amber-500/10",
    borderColor: "border-amber-500/20",
  },
  {
    role: "org_admin",
    label: "Org Admin",
    fullLabel: "Organization Admin",
    description: "Manages every project and member access. Can be on call.",
    fullDescription:
      "Manages every project and member access. Can be on call.",
    icon: Crown,
    color: "text-purple-500",
    bgColor: "bg-purple-500/10",
    borderColor: "border-purple-500/20",
  },
];

// Role Info Popover Component
function RoleInfoPopover() {
  return (
    <InfoPopover
      label="Role permissions"
      title="Role permissions"
      icon={Shield}
      items={allAccessLevels.map((level) => ({
        icon: level.icon,
        iconClassName: level.color,
        title: level.fullLabel,
        description: level.fullDescription,
      }))}
    />
  );
}

export function MemberAccessDialog({
  open,
  onOpenChange,
  mode,
  member,
  projects,
  onSubmit,
  isLoading = false,
  isCloudMode = true,
  actorRole,
  seats,
  maxPerBatch = 10,
}: MemberAccessDialogProps) {
  const accessLevels = allAccessLevels.filter(
    (l) => l.role !== "org_admin" || actorRole === "org_owner"
  );
  const [formData, setFormData] = useState<MemberData>({
    email: "",
    role: "project_editor",
    selectedProjects: [],
  });

  const [emailText, setEmailText] = useState("");
  const [emailFocused, setEmailFocused] = useState(false);
  const [results, setResults] = useState<InviteResult[]>([]);
  const [stopReason, setStopReason] = useState("");
  const [sending, setSending] = useState(false);
  const resultsRef = useRef<HTMLDivElement>(null);
  const { emails, invalid } = parseInviteEmails(emailText);
  // The last batch left addresses unsent: a reopen shows them again with the reason.
  const unfinished = useRef(false);
  const gone = useRef(false);
  const unsentLinks = useRef(new Map<string, string>());

  // Leaving the page or tab unmounts the dialog: stop the batch and hand over the links it was showing.
  useEffect(() => {
    gone.current = false;
    const links = unsentLinks.current;
    return () => {
      gone.current = true;
      links.forEach((link, email) => handOverLink(email, link));
    };
  }, []);

  useEffect(() => {
    if (results.length > 0) resultsRef.current?.focus();
  }, [results]);

  const memberId = member?.id;
  const memberName = member?.name;
  const memberEmail = member?.email;
  const memberRole = member?.role;
  const memberSelectedProjects = useMemo(
    () => member?.selectedProjects ?? [],
    [member?.selectedProjects]
  );
  const memberSelectedProjectsKey = memberSelectedProjects.join("|");

  // Initialize form data when dialog opens.
  // Depend on member id (not full member object) to avoid resetting form on every re-render.
  useEffect(() => {
    if (!open || (mode === "invite" && unfinished.current)) {
      return;
    }

    const timer = window.setTimeout(() => {
      if (mode === "edit" && memberId && memberEmail && memberRole) {
        setFormData({
          id: memberId,
          name: memberName,
          email: memberEmail,
          role: memberRole,
          selectedProjects: memberSelectedProjects,
        });
        return;
      }

      setFormData({
        email: "",
        role: "project_editor",
        selectedProjects: [],
      });
      setEmailText("");
      setResults(keptLinks);
      setStopReason("");
    }, 0);

    return () => window.clearTimeout(timer);
  }, [
    open,
    mode,
    memberId,
    memberName,
    memberEmail,
    memberRole,
    memberSelectedProjects,
    memberSelectedProjectsKey,
  ]);

  // With one project there is nothing to choose, so an invitation starts with it ticked. It can still be unticked.
  const onlyProjectId = projects.length === 1 ? projects[0].id : undefined;
  const ticksOnlyProject = open && mode === "invite" && rolesRequiringProjectSelection.has(formData.role);
  useEffect(() => {
    if (!ticksOnlyProject || !onlyProjectId) return;
    // After the reset above, which also waits for a timeout.
    const timer = window.setTimeout(() => setFormData((prev) => ({ ...prev, selectedProjects: [onlyProjectId] })), 0);
    return () => window.clearTimeout(timer);
  }, [ticksOnlyProject, onlyProjectId, formData.role]);

  // Handle role change - clear projects when project_viewer is selected
  const handleRoleChange = (newRole: string) => {
    setFormData((prev) => ({
      ...prev,
      role: newRole,
      selectedProjects: rolesRequiringProjectSelection.has(newRole)
        ? prev.selectedProjects
        : [],
    }));
  };

  const handleProjectToggle = (projectId: string) => {
    setFormData((prev) => ({
      ...prev,
      selectedProjects: prev.selectedProjects.includes(projectId)
        ? prev.selectedProjects.filter((id) => id !== projectId)
        : [...prev.selectedProjects, projectId],
    }));
  };

  const handleSelectAllProjects = () => {
    const activeProjectIds = projects.map((project) => project.id);
    setFormData((prev) => ({
      ...prev,
      selectedProjects: activeProjectIds,
    }));
  };

  const handleClearProjectSelection = () => {
    setFormData((prev) => ({
      ...prev,
      selectedProjects: [],
    }));
  };

  const sendInvitations = async () => {
    if (emails.length === 0 || invalid.length > 0) {
      toast.error(emailText.trim() ? "Please enter a valid email address" : "Email is required");
      return;
    }
    const checked = inviteMemberSchema.safeParse({ ...formData, email: emails[0] });
    if (!checked.success) {
      toast.error(checked.error.issues[0].message);
      return;
    }

    setSending(true);
    unfinished.current = false;
    let kept = keptLinks(results);
    setResults(kept);
    setStopReason("");
    const done: InviteResult[] = [];
    let stopped = "";
    // One at a time through the single invite request, so every server check applies to each address.
    for (const email of emails) {
      if (gone.current) return;
      if (stopped) {
        done.push({ email, state: "skipped", message: "Not sent" });
        continue;
      }
      try {
        const result = await onSubmit({ ...formData, email });
        if (result?.error) {
          // Only this 409 is about the whole batch; the others are about one address.
          const stops = result.code === "organization_changed" || (result.status !== undefined && STOP_STATUSES.has(result.status));
          // A stopping answer is about the whole batch: it is said once, under the list.
          done.push(stops ? { email, state: "skipped", message: "Not sent" } : { email, state: "failed", message: result.error });
          if (stops) {
            const minutes = Math.ceil((result.retryAfter ?? 0) / 60);
            stopped = result.status === 429 && minutes > 0
              ? `${result.error} Try again in about ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`
              : result.error;
          }
          continue;
        }
        // A new invitation replaces the one an older link points to.
        kept = kept.filter((k) => k.email !== email);
        unsentLinks.current.delete(email);
        setResults(kept);
        if (result?.inviteLink) {
          if (gone.current) handOverLink(email, result.inviteLink);
          else unsentLinks.current.set(email, result.inviteLink);
          done.push({ email, state: "unmailed", message: "Invited, but the email could not be sent. Share the link yourself.", inviteLink: result.inviteLink });
        } else {
          done.push({ email, state: "sent", message: "Invitation sent" });
        }
      } catch (error) {
        console.error("Error inviting member:", error);
        // The server may have created it, so it is not offered for another send.
        done.push({ email, state: "unknown", message: "No clear answer from the server. Check the Members list before you send it again." });
        if (email !== emails.at(-1)) stopped = "The server had a problem, so the rest was not sent.";
      }
    }
    if (gone.current) return;
    unfinished.current = done.some((r) => r.state === "failed" || r.state === "skipped");
    setEmailText(done.filter((r) => r.state === "failed" || r.state === "skipped").map((r) => r.email).join("\n"));
    setStopReason(stopped);
    setResults([...kept, ...done]);
    setSending(false);
  };

  const handleSubmit = async () => {
    if (mode === "invite") return sendInvitations();
    try {
      updateMemberSchema.parse({
        role: formData.role,
        selectedProjects: formData.selectedProjects,
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        if (error.issues && error.issues.length > 0) {
          toast.error(error.issues[0].message);
          return;
        }
      }
      toast.error("Please fix the form errors");
      return;
    }

    try {
      const result = await onSubmit(formData);
      const selectedRoleLabel = accessLevels.find(
        (level) => level.role === formData.role
      )?.fullLabel;

      onOpenChange(false);
      toast.success(
        result?.successMessage ??
          (selectedRoleLabel
            ? `Member access updated to ${selectedRoleLabel}`
            : "Member access updated successfully")
      );
      // Last, so that it lies on top.
      if (result?.warning) toast.warning(result.warning);
    } catch (error) {
      console.error("Error updating member:", error);
      toast.error(error instanceof Error ? error.message : "Failed to update member access");
    }
  };

  const overBatch = emails.length - maxPerBatch;
  const overSeats = seats && emails.length > 0 ? seats.current + emails.length > seats.limit : false;

  const requiresProjectSelection = rolesRequiringProjectSelection.has(
    formData.role
  );
  const selectedRole = accessLevels.find((l) => l.role === formData.role);
  // Not before the form holds this member, nor while the choice can't be saved.
  const offCall = useOffCallPreview(
    memberId,
    formData,
    open && mode === "edit" && formData.id === memberId && (!requiresProjectSelection || formData.selectedProjects.length > 0)
  );

  return (
    // Closing mid-batch would hide which invitations went out.
    <Dialog open={open} onOpenChange={(next) => { if (!sending) onOpenChange(next); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader className="space-y-3">
          <DialogTitle className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10">
              <UserPlus className="h-5 w-5 text-primary" />
            </div>
            <div className="min-w-0">
              <span className="text-lg block truncate">
                {mode === "invite"
                  ? "Invite member"
                  : `Edit ${member?.name || "Member"}`}
              </span>
              <p className="text-sm font-normal text-muted-foreground mt-0.5">
                {mode === "invite"
                  ? "Add people to your organization"
                  : "Update member access and permissions"}
              </p>
            </div>
          </DialogTitle>
        </DialogHeader>

        <div className="space-y-5 py-4 overflow-hidden">
          {mode === "invite" && results.length > 0 && (
            <div ref={resultsRef} tabIndex={-1} role="status" className="space-y-2 outline-none">
              <p className="text-sm font-medium">
                {results.filter((r) => r.state === "sent" || r.state === "unmailed").length} of {results.length} invited
              </p>
              <ul className="divide-y rounded-lg border">
                {results.map((result) => {
                  const { icon: Icon, color } = resultIcons[result.state];
                  return (
                    <li key={`${result.state}:${result.email}`} className="flex items-start gap-2 p-2.5">
                      <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", color)} aria-hidden />
                      <div className="min-w-0 flex-1 text-sm">
                        <p className="break-all font-medium">{result.email}</p>
                        <p className="text-xs text-muted-foreground">{result.message}</p>
                      </div>
                      {result.inviteLink && <CopyButton value={result.inviteLink} className="h-6 w-6 opacity-100" aria-label={`Copy invite link for ${result.email}`} />}
                    </li>
                  );
                })}
              </ul>
              {stopReason && (
                <Alert variant="warning">
                  <TriangleAlert />
                  <AlertDescription>{stopReason}</AlertDescription>
                </Alert>
              )}
            </div>
          )}

          {mode === "invite" && (
            <div className="space-y-2">
              <Label
                htmlFor="email"
                className="text-sm font-medium flex items-center gap-2"
              >
                <Mail className="h-4 w-4 text-muted-foreground" />
                Email addresses
              </Label>
              <Textarea
                id="email"
                value={emailText}
                onChange={(e) => setEmailText(e.target.value)}
                onFocus={() => setEmailFocused(true)}
                onBlur={() => setEmailFocused(false)}
                placeholder="colleague@company.com"
                rows={2}
                className="max-h-32"
                aria-describedby="email-help"
                aria-invalid={!emailFocused && invalid.length > 0}
                disabled={sending}
              />
              <p id="email-help" className="text-xs text-muted-foreground">
                Separate several addresses with commas, spaces or new lines. They all get the same access.
              </p>
              {!emailFocused && invalid.length > 0 && (
                <p className="break-all text-xs text-destructive">
                  Not an email address: {invalid.join(", ")}
                </p>
              )}
              {seats === null && (
                <p className="text-sm text-muted-foreground">
                  Seat count unavailable. The member limit is still checked when you send.
                </p>
              )}
              {seats && (
                <p className="text-sm text-muted-foreground" aria-live="polite">
                  {seats.current} of {seats.limit} seats used.
                  {emails.length > 0 && ` This sends ${emails.length} ${emails.length === 1 ? "invitation" : "invitations"}.`}{" "}
                  Viewers and pending invitations use a seat.
                </p>
              )}
              {seats && overSeats && (
                <Alert variant="warning">
                  <TriangleAlert />
                  <AlertDescription>
                    <p>
                      {seats.current + emails.length} seats needed, your plan has {seats.limit}.
                    </p>
                    {seats.plan === "pro" && (
                      <p>
                        {seats.current + emails.length > catalog.pro.maxTotalMembers
                          ? `Need more than ${catalog.pro.maxTotalMembers} members? Contact us at hello@supercheck.io.`
                          : `Extra members are ${dollars(seats.extraMemberPriceCents)} per member per month. The organization owner can add seats on the Subscription tab.`}
                      </p>
                    )}
                    {seats.plan === "plus" && <p>{plusUpgradeHint(seats.limit)}</p>}
                  </AlertDescription>
                </Alert>
              )}
              {overBatch > 0 && (
                <Alert variant="error">
                  <XCircle />
                  <AlertDescription>
                    You can send {maxPerBatch} invitations an hour. Remove {overBatch} {overBatch === 1 ? "address" : "addresses"} and send the rest later.
                  </AlertDescription>
                </Alert>
              )}
            </div>
          )}

          {/* Member Info - only for edit mode */}
          {mode === "edit" && member && (
            <div className="space-y-2">
              <Label className="text-sm font-medium">Member</Label>
              <div className="flex items-center gap-3 p-3 bg-muted/50 rounded-lg border">
                <UserAvatar name={member.name || member.email} userId={member.id} image={member.image} className="h-10 w-10" />
                <div className="flex-1 min-w-0">
                  <div className="font-medium truncate">{member.name}</div>
                  <div className="text-sm text-muted-foreground truncate">
                    {member.email}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Role Selection - Visual Cards */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <Label className="text-sm font-medium flex items-center gap-2">
                <Shield className="h-4 w-4 text-muted-foreground" />
                Access level
              </Label>
              <RoleInfoPopover />
            </div>
            <div className="grid grid-cols-2 gap-2">
              {accessLevels.map((level) => {
                const isSelected = formData.role === level.role;
                return (
                  <button
                    key={level.role}
                    type="button"
                    disabled={sending}
                    aria-pressed={isSelected}
                    onClick={() => handleRoleChange(level.role)}
                    className={cn(
                      "relative flex flex-col items-start p-3 rounded-lg border-2 transition-all text-left",
                      isSelected
                        ? cn("border-primary bg-primary/5", level.borderColor)
                        : "border-border hover:border-muted-foreground/30 hover:bg-muted/50"
                    )}
                  >
                    {isSelected && (
                      <div className="absolute top-2 right-2">
                        <CheckCircle2 className="h-4 w-4 text-primary" />
                      </div>
                    )}
                    <div className={cn("p-1.5 rounded-md mb-2", level.bgColor)}>
                      <level.icon className={cn("h-4 w-4", level.color)} />
                    </div>
                    <span className="font-medium text-sm">{level.label}</span>
                    <span className="text-xs text-muted-foreground mt-0.5">
                      {level.description}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Project Selection - only for editor/admin roles */}
          {requiresProjectSelection && (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">They can open only the projects you tick.</p>
              <div className="flex items-center justify-between">
                <Label className="text-sm font-medium flex items-center gap-2">
                  <FolderOpen className="h-4 w-4 text-muted-foreground" />
                  Project permissions
                  <span className="text-xs font-normal text-muted-foreground">
                    ({formData.selectedProjects.length} selected)
                  </span>
                </Label>
                <div className="flex gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={handleSelectAllProjects}
                    disabled={sending}
                  >
                    Select all
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    onClick={handleClearProjectSelection}
                    disabled={sending}
                  >
                    Clear
                  </Button>
                </div>
              </div>

              <div className="max-h-[180px] overflow-y-auto border rounded-lg bg-muted/30">
                {projects.length === 0 ? (
                  <div className="flex flex-col items-center justify-center py-8 text-center">
                    <FolderOpen className="h-8 w-8 text-muted-foreground/50 mb-2" />
                    <p className="text-sm text-muted-foreground">
                      No projects available
                    </p>
                  </div>
                ) : (
                  <div className="p-2 space-y-1">
                    {projects.map((project) => {
                      const isChecked = formData.selectedProjects.includes(
                        project.id
                      );
                      return (
                        <label
                          key={project.id}
                          className={cn(
                            "flex items-center gap-3 p-2.5 rounded-md cursor-pointer transition-colors",
                            isChecked ? "bg-primary/10" : "hover:bg-muted"
                          )}
                        >
                          <Checkbox
                            id={`project-${project.id}`}
                            checked={isChecked}
                            onCheckedChange={() =>
                              handleProjectToggle(project.id)
                            }
                            disabled={sending}
                          />
                          <div className="flex-1 min-w-0">
                            <div className="font-medium text-sm truncate">
                              {project.name}
                            </div>
                            {project.description && (
                              <div className="text-xs text-muted-foreground truncate">
                                {project.description}
                              </div>
                            )}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
              {requiresProjectSelection &&
                formData.selectedProjects.length === 0 && (
                  <p className="text-xs text-warning flex items-center gap-1">
                    <Info className="h-3 w-3" />
                    Select at least one project for this role
                  </p>
                )}
            </div>
          )}

          {/* Org Admin / Viewer Info */}
          {(formData.role === "project_viewer" ||
            formData.role === "org_admin") && (
              <div
                className={cn(
                  "flex items-start gap-3 p-3 rounded-lg border",
                  selectedRole?.bgColor,
                  selectedRole?.borderColor
                )}
              >
                <Info className={cn("h-4 w-4 mt-0.5", selectedRole?.color)} />
                <p className="text-sm text-muted-foreground">
                  {formData.role === "project_viewer"
                    ? "Viewers automatically get read-only access to all projects."
                    : "Organization admins have full access to all projects and settings."}
                </p>
              </div>
            )}

          {mode === "edit" && offCall.isEnabled && (
            <OffCallWarning name={member?.name || "This member"} schedules={offCall.data} failed={offCall.isError} />
          )}
        </div>

        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={sending}>
            {results.length > 0 ? "Close" : "Cancel"}
          </Button>
          <Button onClick={handleSubmit} disabled={isLoading || sending || offCall.isFetching || (mode === "invite" && (overBatch > 0 || overSeats))}>
            {isLoading || sending ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                {mode === "invite" ? "Sending..." : "Updating..."}
              </>
            ) : (
              <>
                {mode === "invite" ? (
                  <>
                    <Mail className="mr-2 h-4 w-4" />
                    {emails.length > 1 ? `Send ${emails.length} invitations` : "Send invitation"}
                  </>
                ) : (
                  "Update access"
                )}
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
