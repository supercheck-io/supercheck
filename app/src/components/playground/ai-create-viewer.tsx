"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { X, Check, Sparkles, Loader2 } from "lucide-react";
import { Editor, useMonaco } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import { useTheme } from "next-themes";
import { getMonacoTheme } from "@/lib/monaco-config";

interface AICreateViewerProps {
  currentScript: string;
  generatedScript: string;
  explanation: string;
  isVisible: boolean;
  onAccept: (script: string) => void;
  onReject: () => void;
  onClose: () => void;
  isStreaming?: boolean;
  streamingContent?: string;
}

export function AICreateViewer({
  currentScript,
  generatedScript,
  explanation,
  isVisible,
  onAccept,
  onReject,
  onClose,
  isStreaming = false,
  streamingContent = "",
}: AICreateViewerProps) {
  // The text has one writer: the `value` prop below, which the library applies with executeEdits.
  // Writing the model directly raced the library's own edit and left Monaco laying out stale line
  // numbers ("Illegal value for lineNumber"). Edits are kept against the generation they belong to.
  const [edit, setEdit] = useState<{ base: string; value: string } | null>(
    null
  );
  // A new generation starts streaming: the previous generation's edit no longer applies, and its base
  // can equal the next result, which would otherwise resurface the old edit. Adjusted during render
  // (React's prop-change pattern) rather than in an effect, so there is no cascading render.
  const [streamingNow, setStreamingNow] = useState(isStreaming);
  if (streamingNow !== isStreaming) {
    setStreamingNow(isStreaming);
    if (isStreaming) setEdit(null);
  }
  const currentGeneratedScript = isStreaming
    ? streamingContent
    : edit?.base === generatedScript
      ? edit.value
      : generatedScript;
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const monaco = useMonaco();
  const { resolvedTheme } = useTheme();
  const editorTheme = getMonacoTheme(resolvedTheme);

  useEffect(() => {
    return () => {
      // Let Monaco handle its own cleanup
      try {
        if (
          editorRef.current &&
          typeof editorRef.current.dispose === "function"
        ) {
          editorRef.current.dispose();
        }
      } catch {
        // Silently ignore cleanup errors
      }
    };
  }, []);

  useEffect(() => {
    if (monaco) {
      monaco.languages.typescript.javascriptDefaults.setEagerModelSync(true);
      monaco.languages.typescript.javascriptDefaults.setCompilerOptions({
        target: monaco.languages.typescript.ScriptTarget.ESNext,
        allowNonTsExtensions: true,
        moduleResolution:
          monaco.languages.typescript.ModuleResolutionKind.NodeJs,
        module: monaco.languages.typescript.ModuleKind.CommonJS,
        lib: ["es2020", "dom"],
      });
    }
  }, [monaco]);

  useEffect(() => {
    if (monaco && editorTheme) {
      monaco.editor.setTheme(editorTheme);
    }
  }, [monaco, editorTheme]);

  if (!isVisible) {
    return null;
  }

  const getBulletPoints = (text: string): string[] => {
    const points: string[] = [];
    const raw =
      text ||
      "Review the generated script before applying it to your test.";

    const segments = raw
      .split(/[.\n]/)
      .map((s) => s.trim())
      .filter((p) => p.length > 20)
      .slice(0, 3);

    if (segments.length === 0) {
      return [raw];
    }

    segments.forEach((s) => {
      let clean = s.replace(/\*\*/g, "");
      if (!clean.match(/[.!?:]$/)) clean += ".";
      points.push(clean);
    });

    return points;
  };

  const bulletPoints = getBulletPoints(explanation);

  const containerClasses = "bg-background text-foreground";
  const headerClasses = "border-b border-border text-foreground";
  const summaryClasses = "bg-muted/50 text-muted-foreground";
  const bulletDotClasses = "bg-purple-500";
  const footerClasses = "border-t border-border text-muted-foreground";
  const discardButtonClasses = "h-9 px-4 text-sm";

  return (
    <Dialog open={isVisible} onOpenChange={(open) => { if (!open && !isStreaming) onClose(); }}>
      <DialogContent
        hideClose
        onInteractOutside={(event) => event.preventDefault()}
        className={`sm:max-w-5xl h-[85dvh] max-h-[850px] flex flex-col p-0 gap-0 overflow-hidden ${containerClasses}`}
      >
        <div className={`flex-shrink-0 px-4 py-3 ${headerClasses}`}>
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-2">
              <div className="rounded-md bg-gradient-to-r from-purple-500/20 to-pink-500/20 p-1.5">
                <Sparkles className="h-4 w-4 text-ai" />
              </div>
              <DialogTitle className="text-base font-semibold flex items-center gap-2 leading-snug">
                Supercheck AI - Generated Script
                {isStreaming && (
                  <Loader2 className="h-4 w-4 animate-spin text-purple-500" />
                )}
              </DialogTitle>
            </div>
            <Button
              variant="ghost"
              size="sm"
              onClick={onClose}
              className="h-8 w-8 p-0 text-muted-foreground hover:text-foreground"
              disabled={isStreaming}
              aria-label="Close"
            >
              <X className="h-3 w-3" />
            </Button>
          </div>

          <DialogDescription className="sr-only">Review the suggested code before applying it to your test.</DialogDescription>
          <div className={`max-h-[22dvh] overflow-y-auto rounded-lg px-3 py-3 ${summaryClasses}`}>
            <div className="text-sm space-y-2">
              {bulletPoints.map((point, index) => (
                <div key={index} className="flex items-start gap-3">
                  <div
                    className={`w-2 h-2 rounded-full mt-2 flex-shrink-0 ${bulletDotClasses}`}
                  />
                  <span className="leading-relaxed break-words">{point}</span>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div
          className="relative min-h-0 flex-1 bg-background"
        >
          <Editor
            wrapperProps={{ "data-sentry-block": "" }}
            height="100%"
            defaultLanguage="typescript"
            theme={editorTheme}
            value={currentGeneratedScript}
            onChange={(value) => {
              if (value !== undefined && !isStreaming) {
                setEdit({ base: generatedScript, value });
              }
            }}
            onMount={(instance) => {
              editorRef.current = instance;
            }}
            loading={
              <div role="status" className="flex h-full w-full items-center justify-center bg-card">
                <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                <span className="sr-only">Loading...</span>
              </div>
            }
            options={{
              minimap: { enabled: false },
              scrollBeyondLastLine: false,
              wordWrap: "on",
              fontSize: 13,
              automaticLayout: true,
              smoothScrolling: true,
              scrollbar: {
                vertical: "auto",
                horizontal: "auto",
                verticalScrollbarSize: 12,
                horizontalScrollbarSize: 12,
                useShadows: true,
                verticalHasArrows: false,
                horizontalHasArrows: false,
                alwaysConsumeMouseWheel: false,
              },
              overviewRulerBorder: false,
            }}
          />
        </div>

        <div className={`flex-shrink-0 px-4 py-2 ${footerClasses}`}>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="text-xs flex flex-wrap items-center gap-3">
              <span>Original: {currentScript.length} chars</span>
              <span className="hidden sm:inline">•</span>
              <span>Generated: {currentGeneratedScript.length} chars</span>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center sm:gap-3">
              <Button
                variant="outline"
                onClick={onReject}
                disabled={isStreaming}
                className={discardButtonClasses}
              >
                <X className="h-4 w-4 mr-1" />
                Discard
              </Button>
              <Button
                onClick={() => onAccept(currentGeneratedScript)}
                disabled={isStreaming}
                className="h-9 px-4 text-sm"
              >
                <Check className="h-4 w-4 mr-1" />
                {isStreaming ? "Generating..." : "Apply to editor"}
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
