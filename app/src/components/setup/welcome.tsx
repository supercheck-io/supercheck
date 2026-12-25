"use client";

import { useEffect, useRef, useState } from "react";
import { LayoutGrid, Rocket, Terminal, type LucideIcon } from "lucide-react";
import { toast } from "sonner";

import { PageHeader } from "@/components/shared/page-header";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { IconChip, type IconTone } from "@/components/ui/icon-chip";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useAppConfig } from "@/hooks/use-app-config";
import { useSaveAttribution, useSavePersona } from "@/hooks/use-project-setup";
import { HEARD_ABOUT_OPTIONS, attributionFromQuery } from "@/lib/attribution";
import { isTracking, track } from "@/lib/analytics/track";
import { NAV } from "@/lib/nav-areas";
import { PERSONA_OPTIONS, SETUP_STEP_SHORT_LABEL, isUserPersona, stepOrder, type UserPersona } from "@/lib/setup/persona";
import { ADMIN_TYPES, TYPE_TONE } from "@/lib/type-tones";

/** Each persona's icon is the area it starts in (same icons as the sidebar); this page shows them all in one neutral tone. */
const PERSONA_ICON: Record<UserPersona, LucideIcon> = {
  sre: NAV.monitors.icon,
  qa: NAV.tests.icon,
  developer: Terminal,
  leader: ADMIN_TYPES.member.icon,
};

const NEUTRAL_TONE: IconTone = TYPE_TONE.admin.cliToken;

/** "default" is the no-persona choice, shown as a card instead of a separate button. */
type Choice = UserPersona | "default";
const OPTIONS: Array<{ id: Choice; title: string; description: string; icon: LucideIcon; tone: IconTone }> = [
  // One neutral tone (the CLI card's) on this page: the cards are choices, not product areas.
  ...PERSONA_OPTIONS.map((o) => ({ ...o, icon: PERSONA_ICON[o.id], tone: NEUTRAL_TONE })),
  { id: "default", title: "A bit of everything", description: "Setup in the usual order.", icon: LayoutGrid, tone: NEUTRAL_TONE },
];
const toPersona = (choice: Choice | null): UserPersona | null => (choice && choice !== "default" ? choice : null);

/** What a choice changes: the first setup steps. */
function ChoicePreview({ choice }: { choice: Choice }) {
  // Same flag filter as the wizard, so the preview never names a step the wizard will not show.
  const { setupFeatures } = useAppConfig();
  const steps = stepOrder(toPersona(choice), (step) => (step === "tests" ? setupFeatures.aiTests : step === "aiSre" ? setupFeatures.aiSre : true)).slice(0, 3);
  return (
    <span className="mt-5 block border-t pt-4 text-xs">
      <span className="mb-2 block font-medium text-muted-foreground">Setup starts with</span>
      <span className="block space-y-1">
        {steps.map((step, index) => (
          <span key={step} className="flex items-center gap-1.5 text-foreground">
            <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-muted text-[10px] tabular-nums text-muted-foreground">
              {index + 1}
            </span>
            {SETUP_STEP_SHORT_LABEL[step]}
          </span>
        ))}
      </span>
    </span>
  );
}

interface WelcomeProps {
  /** creator: Start setup / Skip. member: persona only, Go to dashboard / Skip. */
  mode: "creator" | "member" | "change";
  /** change: the persona already saved, preselected. */
  initialPersona?: UserPersona | null;
  projectName: string;
  organizationName?: string | null;
  /** Called after the persona (or its skip) is saved. */
  onDone: () => void;
}

const SIGNUP_SENT_KEY = "sc_signup_finished_sent";

function clearSessionFlag(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // Storage blocked: nothing was stored.
  }
}

/** Sets a flag in sessionStorage and returns whether it was already set (false when storage is unavailable). */
function sessionFlag(key: string): boolean {
  try {
    if (sessionStorage.getItem(key)) return true;
    sessionStorage.setItem(key, "1");
  } catch {
    // Storage blocked: send the event rather than lose it.
  }
  return false;
}

/** The one persona question (D13). Saving also marks it as seen, so it is shown once per user. */
export function Welcome({ mode, projectName, organizationName, initialPersona = null, onDone }: WelcomeProps) {
  // Change mode always has a current choice: the saved persona, or "A bit of everything" when there is none.
  const [choice, setChoice] = useState<Choice | null>(mode === "change" ? initialPersona ?? "default" : null);
  const { isSelfHosted, isFetched, error: configError } = useAppConfig();
  // A failed load falls back to the Cloud defaults, which would be wrong on a self-hosted install.
  const configLoaded = isFetched && !configError;
  const [heardAbout, setHeardAbout] = useState("");
  const [noSetupEmails, setNoSetupEmails] = useState(false);
  // UK and EU rules: a chance to say no when signing up. Only a new Cloud account starts a trial and gets these emails.
  const asksSetupEmails = mode === "creator" && configLoaded && !isSelfHosted;
  const save = useSavePersona();
  const saveAttribution = useSaveAttribution();
  // The campaign tags of the signup link arrive in the page query (/setup?utm_source=...); send them once.
  const sentTags = useRef(false);
  const { mutate: sendAttribution } = saveAttribution;
  useEffect(() => {
    // Wait for the config: until it loads, a self-hosted install looks like the cloud.
    if (sentTags.current || mode === "change" || !configLoaded || isSelfHosted) return;
    sentTags.current = true;
    // The welcome step is the first page every new account reaches. The analytics event reads the same
    // sanitized tags from this page's URL (see posthog-privacy), so PostHog and user_attribution agree.
    const attribution = attributionFromQuery(new URLSearchParams(window.location.search));
    // Once per tab: a reload of this step before answering must not count the signup twice. The marker is
    // written only while analytics runs (see the privacy policy).
    if (isTracking() && !sessionFlag(SIGNUP_SENT_KEY)) {
      void track("signup_finished", { role: mode === "member" ? "member" : "creator", referrer_host: attribution?.referrerHost }).then((sent) => {
        // posthog-js failed to load: drop the marker so a reload can still count the signup.
        if (!sent) clearSessionFlag(SIGNUP_SENT_KEY);
      });
    }
    if (attribution?.source) sendAttribution({ attribution });
  }, [mode, isSelfHosted, configLoaded, sendAttribution]);

  const submit = (value: UserPersona | null) => {
    // The answer does not depend on the persona save.
    if (heardAbout) {
      saveAttribution.mutate({ heardAbout });
      track("heard_about_answered", { answer: heardAbout });
    }
    save.mutate({ persona: value, ...(asksSetupEmails ? { setupEmails: !noSetupEmails } : {}) }, {
      onSuccess: () => {
        onDone();
      },
      onError: (error) => {
        if ("status" in error && error.status === 403 && error.message === "impersonated") {
          toast.error("Preferences weren’t saved because you’re impersonating this user.");
          onDone();
          return;
        }
        toast.error("Could not save your choice. Try again.");
      },
    });
  };

  const title =
    mode === "creator"
      ? "Welcome to Supercheck"
      : mode === "change"
        ? "Choose your focus"
        : `You joined ${organizationName || "the organization"}. What will you mostly do here?`;
  const description =
    mode === "creator"
      ? `Let's set up ${projectName}. What will you mostly do here?`
      : mode === "change"
        ? "This orders the setup steps for you. Nothing is hidden, and you can change it any time from your user menu."
        : "This orders the setup steps for you. Nothing is hidden; change it any time from your user menu.";

  return (
    <div className="space-y-6" data-testid="setup-welcome">
      <PageHeader
        title={title}
        description={
          mode === "creator" ? (
            <>
              {description}
              <span className="mt-1 block text-xs">Your pick orders the setup steps. Nothing is hidden; change it any time from your user menu.</span>
            </>
          ) : (
            description
          )
        }
        icon={NAV.projectSetup.icon}
        tone={NAV.projectSetup.tone}
      />

      <RadioGroup
        aria-label="What will you mostly do here?"
        value={choice ?? ""}
        onValueChange={(value) => {
          if (value !== "default" && !isUserPersona(value)) return;
          setChoice(value);
        }}
        className="grid-cols-1 gap-6 md:grid-cols-2 xl:grid-cols-3"
      >
        {OPTIONS.map((option) => (
          <label
            key={option.id}
            htmlFor={`persona-${option.id}`}
            className="flex h-full cursor-pointer flex-col rounded-xl border border-border/60 bg-card p-6 transition-all hover:border-primary/70 hover:shadow-md has-[button[data-state=checked]]:border-primary has-[button[data-state=checked]]:bg-accent has-[button:focus-visible]:ring-2 has-[button:focus-visible]:ring-ring"
          >
            <span className="flex items-start gap-4">
              <IconChip icon={option.icon} tone={option.tone} size="lg" />
              <span className="min-w-0 flex-1">
                <span className="block text-base font-semibold leading-tight">{option.title}</span>
                <span className="mt-2 block text-sm leading-relaxed text-muted-foreground">{option.description}</span>
              </span>
              <RadioGroupItem id={`persona-${option.id}`} value={option.id} className="mt-1" />
            </span>
            <span className="mt-auto block">
              <ChoicePreview choice={option.id} />
            </span>
          </label>
        ))}
      </RadioGroup>

      {mode !== "change" && configLoaded && !isSelfHosted && (
        <div className="max-w-xs space-y-2">
          <Label htmlFor="heard-about">How did you hear about us? (optional)</Label>
          <Select value={heardAbout} onValueChange={setHeardAbout}>
            <SelectTrigger id="heard-about" data-testid="heard-about">
              <SelectValue placeholder="Choose one" />
            </SelectTrigger>
            <SelectContent>
              {HEARD_ABOUT_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      {asksSetupEmails && (
        <div className="flex items-start gap-2">
          <Checkbox
            id="no-setup-emails"
            className="mt-0.5 border-muted-foreground"
            checked={noSetupEmails}
            disabled={save.isPending}
            onCheckedChange={(checked) => setNoSetupEmails(checked === true)}
            aria-describedby="no-setup-emails-help"
          />
          <div className="space-y-1">
            <Label htmlFor="no-setup-emails">Don&apos;t email me setup reminders or tips</Label>
            <p id="no-setup-emails-help" className="text-xs text-muted-foreground">
              We may send you one or two during your free trial. Each one has an unsubscribe link.
            </p>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 border-t pt-6">
        {mode === "creator" ? (
          <Button disabled={!choice || save.isPending} onClick={() => choice && submit(toPersona(choice))}>
            <Rocket /> Start setup
          </Button>
        ) : (
          // Members can continue without a pick: no persona keeps the usual setup order, the same as Skip.
          <Button disabled={save.isPending} onClick={() => submit(toPersona(choice))}>
            {mode === "change" ? "Save" : "Go to dashboard"}
          </Button>
        )}
        {mode === "change" ? (
          <Button
            variant="ghost"
            disabled={save.isPending}
            onClick={() => {
              onDone();
            }}
          >
            Cancel
          </Button>
        ) : (
          <Button variant="ghost" disabled={save.isPending} onClick={() => submit(null)}>
            Skip
          </Button>
        )}
      </div>
    </div>
  );
}
