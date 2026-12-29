"use client";

import { useCallback, useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { ArrowRight, Folder, Loader2 } from "lucide-react";
import { FieldGroup, Field } from "@/components/ui/field";
import { AuthCallout, AuthCard, AuthHeader, AuthLegal, AuthLoading, InviteBanner, formatInviteRole } from "@/components/auth/auth-shell";
import { AccessRow, ROLE_ICONS } from "@/components/first-run/member-screen";
import { isFirstScreenRole, roleWords } from "@/lib/first-run/role-words";
import { useSession } from "@/utils/auth-client";
import { parseInviteToken } from "@/lib/validations/auth";
import { rememberInviteAccepted, takeInviteAccepted } from "@/lib/auth/invite-accepted";
import { signOutAndClear } from "@/lib/auth/sign-out";
import { useAppConfig } from "@/hooks/use-app-config";
import { clearProjectsCache } from "@/hooks/use-project-context";
import { announceProjectChange, reloadProjectContext } from "@/lib/project-navigation";

const INVITEE_LANDING_PATH = "/setup/welcome";

interface InvitationData {
  organizationName: string;
  email?: string;
  role: string;
  expiresAt: string;
  inviterName?: string;
  inviterEmail?: string;
  /** Only for the invited account, and only for roles that are limited to projects. */
  projectNames?: string[];
  /** Whether this installation pages people. */
  onCall?: boolean;
}

/** What the invitation gives, in the words of the first screen that follows it. */
function InviteAccess({ invitation }: { invitation: InvitationData }) {
  const role = invitation.role.toLowerCase();
  if (!isFirstScreenRole(role)) return <InviteBanner organizationName={invitation.organizationName} role={invitation.role} />;
  const names = invitation.projectNames ?? [];
  const viewer = role === "project_viewer";
  const everywhere = viewer || role === "org_admin";
  const { label, can } = roleWords(role, names);
  const access = viewer ? "See everything and change nothing." : `${can.charAt(0).toUpperCase()}${can.slice(1)}.`;
  const onCall = viewer ? "Viewers are never on call." : `You can be put on call${everywhere ? "" : names.length === 1 ? " for it" : " for them"}.`;
  return (
    <ul className="divide-y rounded-lg border" data-testid="invite-access">
      <AccessRow icon={ROLE_ICONS[role]} tone="text-monitor" title={`Your role: ${label}`}>
        {access}
        {invitation.onCall ? ` ${onCall}` : ""}
      </AccessRow>
      {everywhere || names.length ? (
        <AccessRow icon={Folder} tone="text-muted-foreground" title="Projects">
          {everywhere ? (viewer ? "All projects, read only" : "All projects") : names.join(", ")}
        </AccessRow>
      ) : null}
    </ul>
  );
}

interface AcceptedData {
  organizationName: string;
  role: string;
  message: string;
}

export default function InvitePage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const [token, setToken] = useState<string>("");
  const [invitation, setInvitation] = useState<InvitationData | null>(null);
  const [accepted, setAccepted] = useState<AcceptedData | null>(null);
  const [loading, setLoading] = useState(true);
  const [accepting, setAccepting] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [declined, setDeclined] = useState(false);
  const [declineError, setDeclineError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorTitle, setErrorTitle] = useState("Invalid invitation");
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const [emailMismatch, setEmailMismatch] = useState(false);
  // Only a dead invitation drops the token from the recovery links; a transient failure keeps it.
  const [inviteDead, setInviteDead] = useState(false);
  const redirectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { data: session, isPending: sessionPending } = useSession();
  const router = useRouter();
  const { isCloudHosted, isFetched, error: configError } = useAppConfig();
  const shouldShowLegalFooter = isFetched && !configError && isCloudHosted;

  // Get token from params
  useEffect(() => {
    params.then(({ token }) => {
      const valid = parseInviteToken(token);
      if (!valid) {
        setInviteDead(true);
        setErrorTitle("Invalid invitation");
        setError("Invalid invitation token");
        setLoading(false);
        return;
      }
      setToken(valid);
    });
  }, [params]);

  useEffect(() => () => {
    if (redirectTimer.current) clearTimeout(redirectTimer.current);
  }, []);

  /** `returning`: Accept was pressed before signing in, and this is the way back. */
  const accept = useCallback(async (token: string, email: string | undefined, returning = false) => {
    setAccepting(true);
    try {
      const response = await fetch(`/api/invite/${token}`, {
        method: "POST",
      });
      const data = await response.json();

      if (data.success) {
        announceProjectChange();
        setAccepted(data.data);
        // Opens the first screen after 3 seconds
        redirectTimer.current = setTimeout(() => {
          reloadProjectContext(clearProjectsCache, INVITEE_LANDING_PATH);
        }, 3000);
      } else {
        if (data.code === "EMAIL_NOT_VERIFIED") {
          const inviteQuery = encodeURIComponent(token);
          router.push(`/verify-email?email=${encodeURIComponent(email || "")}&invite=${inviteQuery}`);
          return;
        }
        // The signed-in account is not the invitee: sign out is the only way forward, never sign-up.
        if (data.code === "EMAIL_MISMATCH") {
          setEmailMismatch(true);
          return;
        }
        if (data.code === "INVITE_UNAVAILABLE") {
          // Dead invitation: drop it so the error links don't carry the token.
          setInviteDead(true);
          setInvitation(null);
          setErrorTitle("Invalid invitation");
          setError(data.error);
          return;
        }
        const errorMessage = String(data.error ?? "").toLowerCase();
        if (
          response.status === 401 ||
          errorMessage.includes("sign in") ||
          errorMessage.includes("sign up") ||
          errorMessage.includes("authenticate")
        ) {
          // Sign-up is the common case; an existing account is told how to sign in by email,
          // and sign-up links to sign-in. Which one applies is deliberately not revealed here.
          if (!returning) rememberInviteAccepted(token);
          router.push(`/sign-up?invite=${encodeURIComponent(token)}`);
        } else {
          setErrorTitle(data.code === "INVITE_MEMBER_LIMIT" ? "Member limit reached" : "Couldn't accept invitation");
          setError(data.error || "Failed to accept invitation");
        }
      }
    } catch (error) {
      console.error("Error accepting invitation:", error);
      setErrorTitle("Couldn't accept invitation");
      setError("Failed to accept invitation");
    } finally {
      setAccepting(false);
    }
  }, [router]);

  // Fetch invitation details
  useEffect(() => {
    if (!token) return;

    async function fetchInvitation() {
      try {
        const response = await fetch(`/api/invite/${token}`);
        const data = await response.json();

        if (data.success) {
          setInvitation(data.data);
          // The email is sent only to the invited account, so nobody else is joined or sees an error for it.
          if (takeInviteAccepted(token) && data.data.email) await accept(token, data.data.email, true);
        } else {
          const dead = data.code === "INVITE_UNAVAILABLE" || response.status === 404;
          if (dead) setInviteDead(true);
          setErrorTitle(dead ? "Invalid invitation" : "Couldn't load invitation");
          setError(data.error || "Failed to load invitation");
        }
      } catch (error) {
        console.error("Error fetching invitation:", error);
        setErrorTitle("Couldn't load invitation");
        setError("Failed to load invitation");
      } finally {
        setLoading(false);
      }
    }

    fetchInvitation();
  }, [token, accept]);

  const handleDecline = async () => {
    setDeclining(true);
    setDeclineError(null);
    try {
      const response = await fetch(`/api/invite/${token}`, { method: "DELETE" });
      const data = await response.json();
      if (data.success) {
        setDeclined(true);
      } else if (data.code === "INVITE_UNAVAILABLE") {
        setInviteDead(true);
        setInvitation(null);
        setErrorTitle("Invitation is no longer open");
        setError(data.error);
      } else {
        setDeclineError(data.error || "Failed to decline invitation");
      }
    } catch (error) {
      console.error("Error declining invitation:", error);
      setDeclineError("Failed to decline invitation");
    } finally {
      setDeclining(false);
    }
  };

  const handleSignOut = async () => {
    setSignOutError(null);
    try {
      const result = await signOutAndClear();
      if (result?.error) throw new Error(result.error.message);
      setEmailMismatch(false);
    } catch (signOutFailure) {
      setSignOutError(signOutFailure instanceof Error && signOutFailure.message ? signOutFailure.message : "Failed to sign out. Please try again.");
    }
  };

  // Loading State
  if (loading) return <AuthLoading label={accepting ? "Joining…" : "Loading invitation…"} />;

  // Error State
  if (error) {
    // A dead (expired, used, unknown) invite must not travel on: it would loop back here after sign-in.
    const inviteQuery = token && !inviteDead ? `?invite=${encodeURIComponent(token)}` : "";
    return (
      <AuthCard footer={shouldShowLegalFooter ? <AuthLegal /> : undefined}>
        <FieldGroup>
          <AuthHeader status="error" title={errorTitle} description={error} />

          <Field className="flex flex-col gap-2">
            <Button size="lg" onClick={() => router.push(`/sign-in${inviteQuery}`)} className="w-full">
              Go to sign in
            </Button>
            <Button
              size="lg"
              variant="outline"
              onClick={() => router.push(`/sign-up${inviteQuery}`)}
              className="w-full"
            >
              Create new account
            </Button>
          </Field>
        </FieldGroup>
      </AuthCard>
    );
  }

  if (declined) {
    return (
      <AuthCard footer={shouldShowLegalFooter ? <AuthLegal /> : undefined}>
        <AuthHeader
          status="success"
          title="Invitation declined"
          description={`You won't join ${invitation?.organizationName ?? "the organization"}. If you change your mind, an organization admin can send you a new invitation.`}
        />
      </AuthCard>
    );
  }

  // Signed in as someone other than the invitee
  if (emailMismatch) {
    return (
      <AuthCard footer={shouldShowLegalFooter ? <AuthLegal /> : undefined}>
        <FieldGroup>
          <AuthHeader
            status="error"
            title="Wrong account"
            description={
              <>
                {session?.user?.email ? (
                  <>You are signed in as <span className="font-medium text-foreground">{session.user.email}</span>, but this invitation is for a different email address.</>
                ) : (
                  <>You are signed in with a different email address than this invitation is for.</>
                )}{" "}
                Sign out, then sign in with the invited account.
              </>
            }
          />
          {invitation ? (
            <InviteBanner organizationName={invitation.organizationName} role={invitation.role} email={invitation.email} />
          ) : null}
          {signOutError && <AuthCallout variant="error">{signOutError}</AuthCallout>}
          <Field>
            <Button size="lg" onClick={handleSignOut} className="w-full">
              Sign out
            </Button>
          </Field>
        </FieldGroup>
      </AuthCard>
    );
  }

  // Success State - Invitation Accepted
  if (accepted) {
    return (
      <AuthCard footer={shouldShowLegalFooter ? <AuthLegal /> : undefined}>
        <FieldGroup>
          <AuthHeader
            status="success"
            title={`Welcome to ${accepted.organizationName}`}
            description={
              <>
                You now have{" "}
                <span className="font-medium text-foreground">{formatInviteRole(accepted.role)}</span> access.
              </>
            }
          />

          <div role="status" className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            <span>Opening Supercheck…</span>
          </div>

          <Field>
            <Button size="lg" onClick={() => reloadProjectContext(clearProjectsCache, INVITEE_LANDING_PATH)} className="w-full">
              Continue
              <ArrowRight className="ml-2 h-4 w-4" />
            </Button>
          </Field>
        </FieldGroup>
      </AuthCard>
    );
  }

  // Invitation Details
  if (invitation) {
    const daysUntilExpiry = Math.ceil(
      (new Date(invitation.expiresAt).getTime() - new Date().getTime()) /
      (1000 * 60 * 60 * 24)
    );
    const isExpiringSoon = daysUntilExpiry <= 2;

    return (
      <AuthCard footer={shouldShowLegalFooter ? <AuthLegal action="accepting" /> : undefined}>
        <FieldGroup>
          <AuthHeader
            logoHref="/"
            title={invitation.inviterName ? `${invitation.inviterName} invited you to ${invitation.organizationName}` : `You're invited to ${invitation.organizationName}`}
            description={
              session?.user?.email ? <>You are signed in as {session.user.email}.</> : sessionPending ? null : "Accept to sign in or create your account."
            }
          />

          <InviteAccess invitation={invitation} />

          {isExpiringSoon && (
            <AuthCallout variant="warning">
              Expires in {daysUntilExpiry} day{daysUntilExpiry !== 1 ? "s" : ""}
            </AuthCallout>
          )}

          {declineError && <AuthCallout variant="error">{declineError}</AuthCallout>}

          <Field className="flex gap-3">
            <Button size="lg" onClick={() => void accept(token, invitation.email)} disabled={accepting || declining} className="flex-1">
              {accepting ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Joining...
                </>
              ) : (
                <>
                  Accept invitation
                  <ArrowRight className="ml-2 h-4 w-4" />
                </>
              )}
            </Button>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button size="lg" variant="outline" disabled={accepting || declining} className="flex-1">
                  {declining ? "Declining..." : "Decline"}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Decline this invitation?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This link will stop working. To join {invitation.organizationName} later, you will need a new invitation.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Keep invitation</AlertDialogCancel>
                  <AlertDialogAction onClick={() => void handleDecline()}>Decline invitation</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </Field>
        </FieldGroup>
      </AuthCard>
    );
  }

  return null;
}
