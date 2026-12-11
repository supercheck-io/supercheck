"use client";

import { useState, useEffect, useCallback, useId } from "react";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { InfoPopover } from "@/components/ui/info-popover";
import { DollarSign, Bell, Save, Loader2, Mail, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import { BILLING_SETTINGS_SAVED_EVENT } from "@/components/spending-cap-banner";

// Matches the server-side cap in PATCH /api/billing/settings.
const MAX_NOTIFICATION_EMAILS = 10;

interface SpendingLimitsProps {
  organizationId?: string;
  onSaveButton?: (button: React.ReactNode) => void;
  className?: string;
  onSaved?: () => void | Promise<void>;
  /** Only the organization owner may change spending caps; others see them read-only. */
  canEditLimit?: boolean;
}

interface BillingSettings {
  id: string;
  organizationId: string;
  monthlySpendingLimitCents: number | null;
  monthlySpendingLimitDollars: number | null;
  enableSpendingLimit: boolean;
  hardStopOnLimit: boolean;
  effectiveSpendingLimit?: EffectiveSpendingLimit;
  notifyAt50Percent: boolean;
  notifyAt80Percent: boolean;
  notifyAt90Percent: boolean;
  notifyAt100Percent: boolean;
  notificationEmails: string[];
}

interface EffectiveSpendingLimit {
  source: "plan_default" | "custom";
  enabled: boolean;
  limitCents: number | null;
  hardStop: boolean;
  planDefaultCents: number | null;
}

interface SpendingStatus {
  currentDollars: number;
  limitDollars: number | null;
  limitEnabled: boolean;
  hardStopEnabled: boolean;
  percentageUsed: number;
  isAtLimit: boolean;
  remainingDollars: number | null;
}

export function SpendingLimits({ organizationId, className, onSaved, canEditLimit = true }: SpendingLimitsProps) {
  const [settings, setSettings] = useState<BillingSettings | null>(null);
  const [spending, setSpending] = useState<SpendingStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState(false);

  // Form state
  const [enableLimit, setEnableLimit] = useState(false);
  const [limitAmount, setLimitAmount] = useState("");
  const [hardStop, setHardStop] = useState(true);
  // A plan-default cap is sent only when edited, so saving alerts never turns it into a custom cap.
  const [capEdited, setCapEdited] = useState(false);
  const [thresholds, setThresholds] = useState([80, 90, 100]);
  const enableNotifications = thresholds.length > 0;
  const capSource = settings?.effectiveSpendingLimit?.source ?? null;
  const planDefaultCents = settings?.effectiveSpendingLimit?.planDefaultCents ?? null;
  const planDefaultDollars = planDefaultCents !== null ? planDefaultCents / 100 : null;
  const [emails, setEmails] = useState<string[]>([]);
  const [newEmail, setNewEmail] = useState("");
  const thresholdId = useId();
  const hardStopId = useId();

  // Lists saved before the cap may exceed it; never drop recipients silently.
  const tooManyEmails = emails.length > MAX_NOTIFICATION_EMAILS;
  const parsedLimitAmount = limitAmount.trim() ? Number(limitAmount) : null;
  const limitAmountInvalid =
    enableLimit &&
    (parsedLimitAmount === null ||
      !Number.isFinite(parsedLimitAmount) ||
      parsedLimitAmount <= 0 ||
      parsedLimitAmount > 21474836.47 ||
      Math.abs(parsedLimitAmount * 100 - Math.round(parsedLimitAmount * 100)) > 0.000001);

  const applyCap = (data: BillingSettings) => {
    const cap = data.effectiveSpendingLimit;
    setEnableLimit(cap ? cap.enabled : data.enableSpendingLimit);
    const dollars = cap ? (cap.limitCents ? cap.limitCents / 100 : null) : data.monthlySpendingLimitDollars;
    setLimitAmount(dollars?.toString() || "");
    setHardStop(cap ? cap.hardStop : (data.hardStopOnLimit ?? true));
    setCapEdited(false);
  };

  const fetchSettings = useCallback(async () => {
    try {
      setLoading(true);
      setLoadError(false);
      const [settingsRes, usageRes] = await Promise.all([
        fetch("/api/billing/settings"),
        fetch("/api/billing/usage"),
      ]);

      if (!settingsRes.ok) {
        throw new Error("Failed to load billing settings");
      }
      const settingsData: BillingSettings = await settingsRes.json();
      if (organizationId && settingsData.organizationId !== organizationId) {
        throw new Error("Selected organization changed");
      }
      setSettings(settingsData);
      applyCap(settingsData);
      setThresholds(([50, 80, 90, 100] as const).filter(
        (threshold) => settingsData[`notifyAt${threshold}Percent`],
      ));
      setEmails(settingsData.notificationEmails || []);

      if (usageRes.ok) {
        const usageData = await usageRes.json();
        setSpending(usageData.organizationId === settingsData.organizationId ? usageData.spending : null);
      }
    } catch {
      // Never allow default form values to overwrite existing spending controls
      // when the server's settings could not be loaded.
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, [organizationId]);

  useEffect(() => {
    fetchSettings();
  }, [fetchSettings]);

  const handleSave = async (resetCap = false) => {
    if (loading || loadError || saving || !settings) return;
    if (tooManyEmails) {
      toast.error("Too many alert recipients", {
        description: `Remove ${emails.length - MAX_NOTIFICATION_EMAILS} to keep at most ${MAX_NOTIFICATION_EMAILS} extra recipients.`,
        duration: 4000,
      });
      return;
    }
    if (canEditLimit && !resetCap && (capEdited || capSource !== "plan_default") && limitAmountInvalid) {
      toast.error("Overage cap is required", {
        description: "Enter a positive monthly overage cap before saving.",
        duration: 4000,
      });
      return;
    }

    try {
      setSaving(true);

      const response = await fetch("/api/billing/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          organizationId: settings.organizationId,
          // Non-owners never send cap fields: the API rejects them.
          ...(!canEditLimit ? {} : resetCap
            ? { resetSpendingLimitToPlanDefault: true }
            : (capEdited || capSource !== "plan_default") && {
              enableSpendingLimit: enableLimit,
              monthlySpendingLimitDollars: enableLimit ? parsedLimitAmount : null,
              hardStopOnLimit: hardStop,
            }),
          notifyAt50Percent: thresholds.includes(50),
          notifyAt80Percent: thresholds.includes(80),
          notifyAt90Percent: thresholds.includes(90),
          notifyAt100Percent: thresholds.includes(100),
          notificationEmails: emails,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.error || "Failed to save billing settings");
      }

      const updatedSettings: BillingSettings = await response.json();
      setSettings(updatedSettings);
      applyCap(updatedSettings);
      window.dispatchEvent(new Event(BILLING_SETTINGS_SAVED_EVENT));
      setSpending(null);
      // Saving succeeded even if the subsequent status refresh is unavailable.
      await Promise.allSettled([
        fetch("/api/billing/usage").then(async (result) => {
          if (result.ok) {
            const usageData = await result.json();
            setSpending(usageData.organizationId === settings.organizationId ? usageData.spending : null);
          }
        }),
        Promise.resolve().then(() => onSaved?.()),
      ]);

      toast.success("Overage settings saved", { duration: 4000 });
    } catch (error) {
      console.error("Error saving billing settings:", error);
      toast.error("Could not save overage settings", {
        description:
          error instanceof Error
            ? error.message
            : "An unexpected error occurred",
        duration: 5000,
      });
    } finally {
      setSaving(false);
    }
  };

  const addEmail = () => {
    const email = newEmail.trim().toLowerCase();
    if (!email) {
      toast.error("Email is required", {
        description: "Please enter an email address",
        duration: 3000,
      });
      return;
    }

    if (emails.includes(email)) {
      toast.error("Email already added", {
        description: "This email is already in the notification list",
        duration: 3000,
      });
      return;
    }

    // Basic email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      toast.error("Invalid email format", {
        description: "Please enter a valid email address",
        duration: 3000,
      });
      return;
    }

    if (emails.length >= MAX_NOTIFICATION_EMAILS) {
      toast.error("Recipient limit reached", {
        description: `You can add up to ${MAX_NOTIFICATION_EMAILS} extra recipients`,
        duration: 3000,
      });
      return;
    }

    setEmails([...emails, email]);
    setNewEmail("");
  };

  const removeEmail = (email: string) => {
    setEmails(emails.filter((e) => e !== email));
  };

  if (loading) {
    return (
      <div className={cn("flex items-center justify-center py-6", className)}>
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (loadError) {
    return (
      <Card className={className}>
        <CardContent className="space-y-3 pt-6" role="alert">
          <p className="text-sm">
            Billing controls could not be loaded. Retry before making changes.
          </p>
          <Button variant="outline" size="sm" onClick={fetchSettings}>
            Retry billing controls
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className={cn("", className)}>
      <CardContent className="space-y-3 pt-5">
        {/* Header with Save Button */}
        <div className="flex items-center justify-between">
          <div>
            <p className="flex items-center gap-1 text-base font-medium">
              Overage cap and alerts
              <InfoPopover
                label="About overage cap and alerts"
                title="Overage cap and alerts"
                description="Limit overage spending and choose who gets usage emails."
              />
            </p>
          </div>
          <Button
            onClick={() => void handleSave()}
            disabled={saving || (canEditLimit && limitAmountInvalid) || tooManyEmails}
            size="sm"
          >
            {saving ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Saving...
              </>
            ) : (
              <>
                <Save className="mr-2 h-4 w-4" />
                {canEditLimit ? "Save" : "Save alerts"}
              </>
            )}
          </Button>
        </div>

        {/* Side by Side Controls */}
        <div className="grid gap-4 md:grid-cols-2">
          {/* Spending Limit Column */}
          <div className="flex flex-col h-full">
            <div className="flex items-start gap-3 p-3 rounded-lg border bg-muted/30 flex-1">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10">
                <DollarSign className="h-4 w-4 text-primary" />
              </div>
              <div className="flex-1 space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="flex items-center gap-1 font-medium text-sm">
                      Monthly overage cap
                      <InfoPopover
                        label="About the monthly overage cap"
                        title="Monthly overage cap"
                        description={!enableLimit ? "No cap. All overage is billed."
                          : hardStop ? "The most overage billed in one billing period. Runs already in progress can go slightly past it."
                          : "Alerts go out at this amount. Usage keeps running past it."}
                        bullets={enableLimit ? ["Excludes your subscription fee and taxes. In-flight usage can go slightly past the cap."] : undefined}
                      />
                    </p>
                    {capSource && !capEdited && (
                      <Badge variant="secondary" className="mt-1 text-xs">
                        {capSource === "plan_default" ? "Plan default" : "Custom"}
                      </Badge>
                    )}
                    {canEditLimit && planDefaultDollars !== null && (capSource === "custom" || capEdited) && (
                      <Button type="button" variant="link" size="sm" className="block h-auto p-0 text-xs"
                        disabled={saving || loading || loadError}
                        onClick={() => void handleSave(true)}>
                        Use plan default (${planDefaultDollars.toFixed(2)}, hard stop)
                      </Button>
                    )}
                  </div>
                  <Switch
                    aria-label="Monthly overage cap"
                    disabled={!canEditLimit}
                    checked={enableLimit}
                    onCheckedChange={(checked) => { setEnableLimit(checked); setCapEdited(true); }}
                  />
                </div>

                {enableLimit && (
                  <div className="space-y-3">
                    <div className="flex items-center gap-3 pt-1">
                      <div className="relative w-32">
                        <DollarSign className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                        <Input
                          aria-label="Monthly overage cap in USD"
                          type="number"
                          min="0.01"
                          max="21474836.47"
                          step="0.01"
                          placeholder="100"
                          value={limitAmount}
                          onChange={(e) => { setLimitAmount(e.target.value); setCapEdited(true); }}
                          aria-invalid={limitAmountInvalid}
                          disabled={!canEditLimit}
                          className={cn(
                            "h-8 pl-7 text-sm",
                            limitAmountInvalid && "border-destructive",
                          )}
                        />
                      </div>
                      <span className="text-xs text-muted-foreground">
                        USD per billing period
                      </span>
                    </div>
                    {limitAmountInvalid && (
                      <p className="text-xs text-destructive">
                        Enter a cap from $0.01 to $21,474,836.47 in whole cents.
                      </p>
                    )}

                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-3 text-xs font-medium">
                        <span className="flex items-center gap-1">
                          <Label htmlFor={hardStopId} className="text-xs font-medium">Hard stop at the cap</Label>
                          <InfoPopover
                            label="About the hard stop"
                            title="Hard stop at the cap"
                            description={hardStop
                              ? "New browser checks, test and job runs, k6 load tests and full AI SRE investigations pause at the cap."
                              : "Usage keeps running and is billed at overage rates. Alerts still go out."}
                            bullets={["HTTP, website, ping, port, heartbeat and MCP monitors keep running."]}
                          />
                        </span>
                        <Switch id={hardStopId} checked={hardStop} disabled={!canEditLimit} onCheckedChange={(checked) => { setHardStop(checked); setCapEdited(true); }}
                          aria-label="Hard stop at the cap" />
                      </div>
                    </div>
                    {spending && spending.limitEnabled && (
                      <p className={cn("text-xs", spending.isAtLimit ? "text-destructive font-medium" : "text-muted-foreground")}>
                        {spending.remainingDollars !== null
                          ? `Overage so far: $${spending.currentDollars.toFixed(2)}. $${spending.remainingDollars.toFixed(2)} left before the cap.`
                          : `Overage so far: $${spending.currentDollars.toFixed(2)}.`}
                      </p>
                    )}
                  </div>
                )}
                {!canEditLimit && (
                  <p className="text-xs text-muted-foreground">
                    Only the organization owner can change the cap. You can change alerts.
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Usage Alerts Column */}
          <div className="flex flex-col h-full">
            <div className="flex items-start gap-3 p-3 rounded-lg border bg-muted/30 flex-1">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/10">
                <Bell className="h-4 w-4 text-primary" />
              </div>
              <div className="flex-1 space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="flex items-center gap-1 font-medium text-sm">
                      Usage alerts
                      <InfoPopover
                        label="About usage alerts"
                        title="Usage alerts"
                        description="Email alerts when usage reaches these shares of the plan allowance. With 80% and 90% checked, cap alerts go out at 80%, at 90% with the hard stop on, and always at 100%."
                        bullets={enableNotifications ? ["Organization owners and admins always get alerts."] : undefined}
                      />
                    </p>
                  </div>
                  <Switch
                    aria-label="Enable usage notification emails"
                    checked={enableNotifications}
                    onCheckedChange={(enabled) => setThresholds(enabled ? [80, 90, 100] : [])}
                  />
                </div>

                {enableNotifications && (
                  <div className="space-y-2 pt-1">
                    <div className="flex flex-wrap gap-3">
                      {[50, 80, 90, 100].map((threshold) => (
                        <div key={threshold} className="flex items-center gap-1.5">
                          <Checkbox id={`${thresholdId}-${threshold}`} checked={thresholds.includes(threshold)}
                            onCheckedChange={(checked) => setThresholds((current) => checked === true
                              ? [...current, threshold] : current.filter((value) => value !== threshold))} />
                          <Label htmlFor={`${thresholdId}-${threshold}`} className="text-xs font-normal">
                            {threshold}%
                          </Label>
                        </div>
                      ))}
                    </div>
                    <div className="flex gap-2">
                      <div className="relative flex-1">
                        <Mail className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                        <Input
                          aria-label="Usage notification recipient email"
                          type="email"
                          placeholder="Add recipient email"
                          value={newEmail}
                          onChange={(e) => setNewEmail(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              addEmail();
                            }
                          }}
                          className="h-8 pl-8 text-sm"
                        />
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={addEmail}
                        className="h-8"
                      >
                        Add
                      </Button>
                    </div>

                    {emails.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {emails.map((email) => (
                          <Badge
                            key={email}
                            variant="secondary"
                            className="gap-1 text-xs py-0.5"
                          >
                            {email}
                            <button
                              aria-label={`Remove ${email}`}
                              type="button"
                              onClick={() => removeEmail(email)}
                              className="ml-0.5 hover:text-destructive"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </Badge>
                        ))}
                      </div>
                    )}
                    {tooManyEmails && (
                      <p role="alert" className="text-xs text-destructive">
                        Remove {emails.length - MAX_NOTIFICATION_EMAILS} recipient(s) to save; up to {MAX_NOTIFICATION_EMAILS} are allowed.
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

export default SpendingLimits;
