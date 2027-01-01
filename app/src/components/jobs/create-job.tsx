"use client";

import React, { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { Test } from "./schema";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
} from "@/components/ui/card";
import { SaveIcon, TriangleAlert } from "lucide-react";
import { createJob } from "@/actions/create-job";
import { toast } from "sonner";
import { z } from "zod";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/form";
import { ControllerRenderProps } from "react-hook-form";
import TestSelector from "@/components/shared/test-selector";
import CronScheduler from "./cron-scheduler";
import { Loader2 } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { cn } from "@/lib/utils";
import NextRunDisplay from "./next-run-display";
import { useQueryClient } from "@tanstack/react-query";
import { invalidateJobCaches } from "@/hooks/use-jobs";

const jobFormSchema = z.object({
  name: z.string().min(1, "Title is required").max(255, "Title must be 255 characters or fewer"),
  description: z.string().max(2000, "Description must be 2000 characters or fewer"),
  cronSchedule: z.string().optional(),
});

type FormData = z.infer<typeof jobFormSchema>;

interface CreateJobProps {
  hideAlerts?: boolean;
  onSave?: (data: Record<string, unknown>) => void;
  /** Wizard: saves from this step, with the alert settings as they are. */
  onCreate?: (data: Record<string, unknown>) => void;
  /** Wizard: opens the alert step, also when the form is not finished. */
  onChangeAlerts?: (data: Record<string, unknown>) => void;
  /** Wizard: what is typed so far, when the page is left or reloaded. */
  onKeep?: (data: FormData) => void;
  /** Wizard: the "When it fails" line, with the button that opens the alert step. */
  whenItFails?: (change: React.ReactNode) => React.ReactNode;
  creating?: boolean;
  createDisabled?: boolean;
  notice?: string | null;
  onCancel?: () => void;
  initialValues?: {
    name?: string;
    description?: string;
    cronSchedule?: string;
  };
  selectedTests?: Test[];
  setSelectedTests?: (tests: Test[]) => void;
  performanceMode?: boolean;
}

export function CreateJob({
  hideAlerts = false,
  onSave,
  onCreate,
  onChangeAlerts,
  onKeep,
  whenItFails,
  creating = false,
  createDisabled = false,
  notice,
  onCancel,
  initialValues = {},
  selectedTests = [], // Default to empty array
  setSelectedTests,
  performanceMode = false
}: CreateJobProps) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [isSubmitting, setIsSubmitting] = useState(false);
  // "No tests selected" is only a warning once the person has tried to go on.
  const [triedToGoOn, setTriedToGoOn] = useState(false);

  const form = useForm<FormData>({
    resolver: zodResolver(jobFormSchema),
    mode: "onSubmit", // Only validate on submit, not on every change
    defaultValues: {
      name: initialValues.name || "",
      description: initialValues.description || "",
      cronSchedule: initialValues.cronSchedule || "",
    },
  });

  // Sync form with initialValues when they change (e.g., navigating back in wizard)
  useEffect(() => {
    form.reset({
      name: initialValues.name || "",
      description: initialValues.description || "",
      cronSchedule: initialValues.cronSchedule || "",
    });
  }, [initialValues.name, initialValues.description, initialValues.cronSchedule, form]);

  useEffect(() => {
    if (!onKeep) return;
    const keep = () => onKeep(form.getValues());
    window.addEventListener("pagehide", keep);
    return () => window.removeEventListener("pagehide", keep);
  }, [onKeep, form]);

  const createNow = () => {
    setTriedToGoOn(true);
    void form.handleSubmit((values) => {
      if (selectedTests.length > 0) onCreate?.(values);
    })();
  };

  // Handle form submission
  const onSubmit = form.handleSubmit(async (values: FormData) => {
    if (hideAlerts && selectedTests.length === 0) {
      // Enter in a field submits without pressing the button.
      setTriedToGoOn(true);
      return;
    }
    setIsSubmitting(true);
    try {
      const jobData = {
        name: values.name.trim(),
        description: values.description.trim(),
        cronSchedule: values.cronSchedule?.trim() || "",
        tests: Array.isArray(selectedTests)
          ? selectedTests.map((test) => ({ id: test.id }))
          : [],
        jobType: (performanceMode ? "k6" : "playwright") as "playwright" | "k6",
      };

      if (onSave) {
        onSave(jobData);
        return;
      }

      const response = await createJob(jobData);
      if (response.success) {
        if ("warning" in response && response.warning) {
          toast.warning("Job created without a schedule", { description: response.warning });
        } else {
          toast.success("Success", {
            description: `Job \"${jobData.name}\" has been created.`,
          });
        }

        // Invalidate Jobs cache to ensure fresh data on jobs page
        invalidateJobCaches(queryClient);

        router.push("/jobs");
      } else {
        console.error("Failed to create job:", response.error);
        toast.error("Failed to create job", {
          description:
            typeof response.error === "string" ? response.error : response.message || "An unknown error occurred",
        });
      }
    } catch (error) {
      console.error("Error creating job:", error);
      toast.error("Error", {
        description: error instanceof Error ? error.message : "An unexpected error occurred",
      });
    } finally {
      setIsSubmitting(false);
    }
  });

  return (
    <div className="flex flex-1 flex-col p-4">
      <Card className="flex-1">
        <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-6">
          <div>
            <h1 className="text-2xl font-semibold leading-none tracking-tight">Create job</h1>
            <CardDescription className="mt-2">Configure a new automated or manual job</CardDescription>
          </div>
        </CardHeader>
        <CardContent className="space-y-6">
          <Form {...form}>
            <form onSubmit={onSubmit} className="space-y-6">
              {notice && (
                <Alert variant="warning">
                  <TriangleAlert aria-hidden="true" className="h-4 w-4" />
                  <AlertDescription>{notice}</AlertDescription>
                </Alert>
              )}
              {/* Main grid: Left column for Name/Desc, Right for Cron */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {/* Left Column: Name and Description */}
                <div className="space-y-4">
                  <FormField
                    control={form.control}
                    name="name"
                    render={({
                      field,
                    }: {
                      field: ControllerRenderProps<FormData, "name">;
                    }) => (
                      <FormItem>
                        <FormLabel>Title</FormLabel>
                        <FormControl>
                          <Input {...field} placeholder="Enter job name" />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />

                  <FormField
                    control={form.control}
                    name="description"
                    render={({ field }: { field: ControllerRenderProps<FormData, "description"> }) => (
                      <FormItem>
                        <FormLabel>Description</FormLabel>
                        <FormControl>
                          <Textarea
                            {...field}
                            placeholder="Enter job description"
                            className="min-h-[100px]"
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>

                {/* Right Column: Cron Scheduler */}
                <div className="space-y-4">
                  <FormField
                    control={form.control}
                    name="cronSchedule"
                    render={({
                      field,
                    }: {
                      field: ControllerRenderProps<FormData, "cronSchedule">;
                    }) => (
                      <FormItem>
                        <FormLabel className="mb-6">
                          Cron Schedule (UTC){" "}
                          <span className="text-xs text-muted-foreground bg-muted px-1.5 py-0.5 rounded">Optional</span>
                        </FormLabel>
                        <FormControl>
                          <CronScheduler
                            value={field.value || ""}
                            onChange={field.onChange}
                          />
                        </FormControl>
                        <NextRunDisplay cronExpression={field.value} />
                        <p className="text-xs text-muted-foreground mt-4 flex items-center">
                          <span>Leave empty for manual execution</span>
                        </p>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </div>
              </div>

              {/* Test Selector - now guaranteed to receive an array */}
              <TestSelector
                selectedTests={selectedTests}
                onTestsSelected={setSelectedTests || (() => { })}
                buttonLabel={performanceMode ? "Select performance test" : "Select tests"}
                emptyStateMessage={performanceMode ? "No performance test selected" : "No tests selected"}
                required={triedToGoOn}
                performanceMode={performanceMode}
              />

              {whenItFails?.(
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label="Change what happens when it fails"
                  disabled={creating}
                  onClick={() => onChangeAlerts?.(form.getValues())}
                >
                  Change
                </Button>,
              )}

              <div className="flex flex-wrap justify-end gap-x-2 gap-y-3 mt-6 sm:gap-x-4">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    if (onCancel) onCancel();
                    else router.push("/jobs");
                  }}
                  disabled={isSubmitting || creating}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant={onCreate ? "outline" : "default"}
                  className={cn("flex items-center", onCreate && "max-sm:grow")}
                  disabled={isSubmitting || creating}
                  onClick={() => setTriedToGoOn(true)}
                >
                  {isSubmitting ? (
                    <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  ) : (
                    !hideAlerts && <SaveIcon className="h-4 w-4 mr-2" />
                  )}
                  {isSubmitting
                    ? "Processing..."
                    : hideAlerts
                      ? "Next: alert settings"
                      : "Create job"}
                </Button>
                {onCreate && (
                  <Button type="button" className="max-sm:w-full" disabled={isSubmitting || creating || createDisabled} onClick={createNow}>
                    {creating ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <SaveIcon className="mr-2 h-4 w-4" />}
                    {creating ? "Creating..." : "Create job"}
                  </Button>
                )}
              </div>
            </form>
          </Form>
        </CardContent>
      </Card>
    </div>
  );
}

// Default export for backward compatibility
export default CreateJob;
