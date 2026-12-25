"use client";

import { useState, useEffect, useRef } from "react";
import { readAiStream } from "./read-ai-stream";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Loader2, Sparkles } from "lucide-react";
import { toast } from "sonner";

interface AICreateButtonProps {
  currentScript: string;
  testType: string;
  isVisible: boolean;
  disabled?: boolean;
  onAICreateSuccess: (generatedScript: string, explanation: string) => void;
  onAnalyzing?: (isAnalyzing: boolean) => void;
  onStreamingStart?: () => void;
  onStreamingUpdate?: (text: string) => void;
  /** `generated` is false when no usable script came back. */
  onStreamingEnd?: (generated: boolean) => void;
  initialPrompt?: string;
  initialIsOpen?: boolean;
  isLoadingPrompt?: boolean;
}

const apiExample = "GET https://jsonplaceholder.typicode.com/todos/1. Expect status 200 and validate the response schema (userId, id, title, and completed).";
const performanceExample = "GET https://test-api.k6.io/public/crocodiles/ with 10 virtual users for 30 seconds. Expect status 200, response time below 500 ms, p95 below 500 ms, and error rate below 10%.";

export function AICreateButton({
  currentScript,
  testType,
  isVisible,
  disabled,
  onAICreateSuccess,
  onAnalyzing,
  onStreamingStart,
  onStreamingUpdate,
  onStreamingEnd,
  initialPrompt,
  initialIsOpen,
  isLoadingPrompt,
}: AICreateButtonProps) {
  const [isDialogOpen, setIsDialogOpen] = useState(initialIsOpen || false);
  const [userRequest, setUserRequest] = useState(initialPrompt || "");
  const [isProcessing, setIsProcessing] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  // Abort the in-flight request on unmount so the server stops generating.
  useEffect(() => () => abortRef.current?.abort(), []);

  // Update userRequest if initialPrompt changes
  useState(() => {
    if (initialPrompt) setUserRequest(initialPrompt);
  });

  // React to prop changes (optional, but good for dynamic updates)
  useEffect(() => {
    if (initialIsOpen) {
      setIsDialogOpen(true);
    }
  }, [initialIsOpen]);

  useEffect(() => {
    if (initialPrompt) {
      setUserRequest(initialPrompt);
    }
  }, [initialPrompt]);

  const handleOpenDialog = () => {
    setIsDialogOpen(true);
    // Don't clear userRequest if it was initialized
    if (!userRequest && initialPrompt) {
      setUserRequest(initialPrompt);
    } else if (!userRequest) {
      setUserRequest("");
    }
  };

  const handleCloseDialog = () => {
    if (!isProcessing) {
      setIsDialogOpen(false);
      setUserRequest("");
    }
  };

  const parseAIResponse = (
    fullText: string
  ): {
    script: string;
    explanation: string;
  } => {
    try {
      // Try to extract GENERATED_SCRIPT and EXPLANATION sections
      const scriptMatch = fullText.match(
        /GENERATED_SCRIPT:\s*```(?:javascript|typescript|js|ts)?\s*([\s\S]*?)```/i
      );
      const explanationMatch = fullText.match(
        /EXPLANATION:\s*([\s\S]*?)(?:$)/i
      );

      // If standard format fails, try to find any code block
      if (!scriptMatch) {
        const codeBlocks = fullText.match(
          /```(?:javascript|typescript|js|ts)?\s*([\s\S]*?)```/gi
        );

        if (codeBlocks && codeBlocks.length > 0) {
          // Find the largest code block (most likely the full script)
          let largestBlock = "";
          for (const block of codeBlocks) {
            const content = block
              .replace(/```(?:javascript|typescript|js|ts)?/gi, "")
              .replace(/```/g, "")
              .trim();
            if (content.length > largestBlock.length) {
              largestBlock = content;
            }
          }

          const explanation = explanationMatch
            ? explanationMatch[1].trim()
            : "AI-generated test code based on your request.";

          return {
            script: largestBlock,
            explanation,
          };
        }
      }

      const script = scriptMatch ? scriptMatch[1].trim() : "";
      const explanation = explanationMatch
        ? explanationMatch[1].trim()
        : "AI-generated test code based on your request.";

      return {
        script,
        explanation,
      };
    } catch {
      // Return empty to trigger error handling
      return {
        script: "",
        explanation: "Failed to parse AI response",
      };
    }
  };

  const handleGenerate = async () => {
    if (!userRequest.trim()) {
      toast.error("Please describe what you want", {
        description: "Enter a description of the test you want to create.",
      });
      return;
    }

    if (userRequest.trim().length < 10) {
      toast.error("Description too short", {
        description:
          "Please provide a more detailed description (at least 10 characters).",
      });
      return;
    }

    setIsProcessing(true);
    onAnalyzing?.(true);
    onStreamingStart?.(); // Notify parent that streaming has started

    const controller = new AbortController();
    abortRef.current = controller;
    let generated = false;

    try {
      const response = await fetch("/api/ai/create-test", {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          userRequest: userRequest.trim(),
          testType,
          currentScript: currentScript || "",
        }),
      });

      if (!response.ok) {
        let result;
        try {
          result = await response.json();
        } catch {
          throw new Error(
            `Server error: ${response.status} ${response.statusText}`
          );
        }

        switch (response.status) {
          case 401:
            toast.error("Authentication required", {
              description: "Please log in to use AI create feature.",
            });
            return;
          case 402:
            toast.error("Subscription required", {
              description:
                result.message || result.error || "An active subscription is required to use AI create.",
            });
            return;
          case 403:
            toast.error("Permission required", {
              description:
                result.message || result.error || "You do not have permission to create tests.",
            });
            return;
          case 429:
            if (result.reason === "ai_credits_exhausted") {
              toast.error("AI credits exhausted", {
                description:
                  result.message || "You have used all your AI credits for this period. Upgrade your plan or wait for the next billing cycle.",
              });
              return;
            }
            toast.error("Rate limit exceeded", {
              description:
                "Please wait before making another AI create request.",
            });
            return;
          case 400:
            toast.error("Invalid request", {
              description:
                result.message || "Please check your input and try again.",
            });
            return;
          default:
            throw new Error(
              result.message ||
              `Failed to generate test code (${response.status})`
            );
        }
      }

      const fullText = await readAiStream(response, onStreamingUpdate);

      const { script, explanation } = parseAIResponse(fullText);

      if (!script || script.length < 10) {
        throw new Error(
          `AI generated invalid or empty code. Received ${fullText.length} characters but could not extract valid code. Please try again with a more detailed description.`
        );
      }

      toast.success("Test code generated successfully", {
        description: "Review and apply the generated code to your editor.",
      });

      onAICreateSuccess(script, explanation);
      generated = true;
      setIsDialogOpen(false);
      setUserRequest("");
    } catch (error) {
      if (controller.signal.aborted) return; // unmounted
      // Provide specific error messages
      let errorDescription = "Please try again in a few moments.";
      if (error instanceof Error) {
        if (
          error.message.includes("network") ||
          error.message.includes("fetch")
        ) {
          errorDescription =
            "Network connection error. Please check your connection and try again.";
        } else if (error.message.includes("timeout")) {
          errorDescription = "Request timed out. Please try again.";
        } else if (error.message.includes("No output generated")) {
          errorDescription =
            "AI did not generate any output. Please try again or rephrase your request.";
        } else if (error.message.includes("invalid or empty code")) {
          errorDescription = error.message;
        } else {
          errorDescription = error.message;
        }
      }

      toast.error("AI create service unavailable", {
        description: errorDescription,
        duration: 5000,
      });
    } finally {
      onStreamingEnd?.(generated);
      setIsProcessing(false);
      onAnalyzing?.(false);
    }
  };

  if (!isVisible) {
    return null;
  }

  return (
    <>
      <Button
        size="sm"
        variant="outline"
        onClick={handleOpenDialog}
        disabled={disabled || isProcessing}
        className="flex items-center gap-2"
      >
        {/* Violet marks AI (DESIGN.md); the button itself stays a plain outline action. */}
        <Sparkles className="h-4 w-4 text-ai" />
        AI Create
      </Button>

      <Dialog open={isDialogOpen} onOpenChange={handleCloseDialog}>
        <DialogContent className="flex max-h-[90dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-[920px]">
          <DialogHeader className="shrink-0 border-b px-6 py-5 text-left">
            <DialogTitle className="flex items-center gap-2 pr-6">
              <Sparkles className="h-5 w-5 text-ai" aria-hidden="true" />
              Supercheck AI — Create test
            </DialogTitle>
            <DialogDescription className="pt-1 leading-relaxed">
              Describe your requirements to create a new test or improve your current script.
            </DialogDescription>
          </DialogHeader>

          <div className="min-h-0 space-y-5 overflow-y-auto px-6 py-5">
            <div className="space-y-2 text-sm leading-relaxed text-muted-foreground">
              <p>Choose the right template in Playground first: Browser, API, Database, Custom, Agent, or Performance. Then describe the actions, checks, and expected results.</p>
              {testType === "browser" && (
                <p>
                  <span className="font-medium text-foreground">Recommendation:</span> For browser tests, use the{" "}
                  <a href="https://chromewebstore.google.com/detail/playwright-crx/jambeljnbnfbkcpnoiaedcabbgmnnlcd" target="_blank" rel="noopener noreferrer" className="text-foreground underline underline-offset-4">Playwright Recorder</a>{" "}
                  to capture real interactions. Recorded flows typically give more reliable selectors and reflect actual user behavior.
                </p>
              )}
            </div>

            <div className="space-y-2">
              <Label htmlFor="user-request" className="text-sm font-medium">
                What do you want to test? <span className="text-destructive">*</span>
              </Label>
              {isLoadingPrompt ? (
                <div className="flex min-h-48 flex-col items-center justify-center rounded-md border bg-muted/30">
                  <Loader2 className="mb-2 h-6 w-6 animate-spin text-primary" />
                  <span className="text-sm text-muted-foreground">Loading requirement details...</span>
                </div>
              ) : (
                <Textarea
                  id="user-request"
                  placeholder="Describe your test requirements…"
                  value={userRequest}
                  onChange={(e) => setUserRequest(e.target.value)}
                  disabled={isProcessing}
                  className="min-h-48 resize-y text-sm leading-relaxed"
                  aria-describedby="request-hint"
                />
              )}
              <div className="flex items-center justify-between gap-3 text-xs text-muted-foreground">
                <p id="request-hint">Minimum 10 characters required</p>
                <p className="shrink-0 tabular-nums">{userRequest.length} characters</p>
              </div>
            </div>

            <div className="space-y-3 text-xs leading-relaxed text-muted-foreground">
              <p><span className="font-medium text-foreground">Playwright API test example:</span> {apiExample}</p>
              <p><span className="font-medium text-foreground">k6 performance test example:</span> {performanceExample}</p>
            </div>

            {isProcessing && (
              <p role="status" className="flex items-start gap-2 text-sm text-muted-foreground">
                <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin" />
                AI is analyzing your request and generating test code. This may take a few moments.
              </p>
            )}
          </div>

          <DialogFooter className="shrink-0 gap-2 border-t px-6 py-4 sm:items-center">
            <p className="text-xs text-muted-foreground sm:mr-auto">Review the generated script before applying it.</p>
            <Button variant="outline" onClick={handleCloseDialog} disabled={isProcessing}>Cancel</Button>
            <Button onClick={handleGenerate} disabled={isProcessing || isLoadingPrompt || userRequest.trim().length < 10}>
              {isProcessing ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" />Generating...</> : <><Sparkles className="mr-2 h-4 w-4" />Generate</>}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
