"use client";

import { useRef, useEffect, useCallback, useLayoutEffect } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Check, Sparkles, X, Loader2 } from "lucide-react";
import { toast } from "sonner";

// Import Monaco Editor properly
import { DiffEditor, useMonaco } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import { useTheme } from "next-themes";
import { getMonacoTheme } from "@/lib/monaco-config";

interface AIDiffViewerProps {
  originalScript: string;
  fixedScript: string;
  explanation: string;
  isVisible: boolean;
  onAccept: (acceptedScript: string) => void;
  onReject: () => void;
  onClose: () => void;
  isStreaming?: boolean;
  streamingContent?: string;
}

export function AIDiffViewer({
  originalScript,
  fixedScript,
  explanation,
  isVisible,
  onAccept,
  onReject,
  onClose,
  isStreaming = false,
  streamingContent = "",
}: AIDiffViewerProps) {
  const editorRef = useRef<editor.IStandaloneDiffEditor | null>(null);
  // True once the buffer differs from the text this dialog fed the editor, i.e. the person changed it
  // (typing, cut, drop, replace). A half-applied stream must never be what Accept saves.
  const userEdited = useRef(false);
  const expectedText = useRef("");
  // Layout effect: runs before the editor library's own effect applies the new text, so its edit is
  // recognised as ours. A new stream or result starts unedited.
  useLayoutEffect(() => {
    expectedText.current = isStreaming ? streamingContent : fixedScript;
    userEdited.current = false;
  }, [isStreaming, streamingContent, fixedScript]);
  const monaco = useMonaco();
  const isMountedRef = useRef(true);
  const { resolvedTheme } = useTheme();
  const isDarkTheme = resolvedTheme !== "light";
  const editorTheme = getMonacoTheme(resolvedTheme);

  const scrollEditorsToTop = useCallback(() => {
    if (!editorRef.current) return;
    const modifiedEditor = editorRef.current.getModifiedEditor?.();
    const originalEditor = editorRef.current.getOriginalEditor?.();
    modifiedEditor?.setScrollPosition({ scrollTop: 0, scrollLeft: 0 });
    originalEditor?.setScrollPosition({ scrollTop: 0, scrollLeft: 0 });
  }, []);

  // The `modified` prop carries the text (streaming or final). Writing the model here as well
  // raced the library's own edit and threw "Illegal value for lineNumber". Child effects run
  // first, so the library has applied the final text when this scrolls.
  useEffect(() => {
    if (isStreaming || !fixedScript) return;
    scrollEditorsToTop();
  }, [isStreaming, fixedScript, scrollEditorsToTop]);

  useEffect(() => {
    // Set again on mount: Strict Mode (dev) runs this cleanup once before the real mount.
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      editorRef.current = null;
    };
  }, []);

  // Configure Monaco when available
  useEffect(() => {
    if (monaco) {
      // Set JavaScript defaults similar to main editor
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

  const handleEditorDidMount = (editor: editor.IStandaloneDiffEditor) => {
    // Check if component is still mounted before proceeding
    if (!isMountedRef.current) {
      return;
    }

    editorRef.current = editor;
    // keepCurrent*Model stops the library disposing the models before the editor, which threw
    // "TextModel got disposed before DiffEditorWidget model got reset". They are disposed here,
    // after the editor, on every unmount (closing the dialog unmounts only the DiffEditor).
    const models = editor.getModel();
    editor.onDidDispose(() =>
      queueMicrotask(() => {
        for (const model of [models?.original, models?.modified]) {
          if (model && !model.isDisposed()) model.dispose();
        }
      }),
    );

    try {
      // Configure diff editor options properly
      editor.updateOptions({
        renderSideBySide: true,
        enableSplitViewResizing: false,
        renderOverviewRuler: false,
        diffCodeLens: false,
        originalEditable: false,
        ignoreTrimWhitespace: false,
        renderIndicators: true,
        maxComputationTime: 5000,
        maxFileSize: 20,
      });

      // Get both editors and configure them properly
      const modifiedEditor = editor.getModifiedEditor();
      const originalEditor = editor.getOriginalEditor();

      // Configure scrollbar options for both editors
      const scrollbarConfig = {
        vertical: "auto" as const,
        horizontal: "auto" as const,
        verticalScrollbarSize: 12,
        horizontalScrollbarSize: 12,
        useShadows: true,
        verticalHasArrows: false,
        horizontalHasArrows: false,
        alwaysConsumeMouseWheel: false,
      };

      if (modifiedEditor) {
        modifiedEditor.onDidChangeModelContent?.(() => {
          if (modifiedEditor.getValue() !== expectedText.current) userEdited.current = true;
        });
        modifiedEditor.updateOptions({
          scrollbar: scrollbarConfig,
          readOnly: false,
          wordWrap: "off",
          lineNumbers: "on",
          glyphMargin: false,
        });
        // Set focus to modified editor after a short delay, only if still mounted
        setTimeout(() => {
          if (isMountedRef.current && modifiedEditor) {
            modifiedEditor.focus();
          }
        }, 100);
      }

      if (originalEditor) {
        originalEditor.updateOptions({
          scrollbar: scrollbarConfig,
          readOnly: true,
          wordWrap: "off",
          lineNumbers: "on",
          glyphMargin: false,
        });
      }

      // Force layout update, only if still mounted
      setTimeout(() => {
        if (isMountedRef.current && editor) {
          editor.layout();
        }
      }, 200);
    } catch (error) {
      console.error("[AI Diff] Error configuring editor:", error);
    }
  };

  const handleAccept = () => {
    try {
      let acceptedScript = fixedScript; // Default to the fixed script

      // The editor's text only when the person changed it; otherwise the parsed fix, exactly as generated.
      if (userEdited.current && editorRef.current) {
        const modifiedEditor = editorRef.current.getModifiedEditor?.();
        if (modifiedEditor && typeof modifiedEditor.getValue === "function") {
          const editorContent = modifiedEditor.getValue();
          if (editorContent && editorContent.trim()) {
            acceptedScript = editorContent;
          }
        }
      }

      if (!acceptedScript || !acceptedScript.trim()) {
        toast.error("Cannot accept empty script");
        return;
      }

      // Let parent component handle success toast to avoid duplicates
      onAccept(acceptedScript);
    } catch (error) {
      console.error("Error accepting AI fix:", error);
      // Let parent handle error toast, just fallback to the fixed script
      onAccept(fixedScript);
    }
  };

  const handleReject = () => {
    toast.info("AI fix rejected", {
      description: "Original script remains unchanged.",
    });
    onReject();
  };

  if (!isVisible) {
    return null;
  }

  // Convert explanation to clean, professional bullet points
  const getBulletPoints = (text: string): string[] => {
    const fixes: string[] = [];

    // Try to split by natural sentence boundaries or line breaks first
    let points: string[] = [];

    // Check if the text has numbered lists (1. 2. 3.)
    if (text.match(/^\d+\./m)) {
      points = text.split(/(?=\d+\.)/g).filter((p) => p.trim().length > 10);
    }
    // Check if the text has bullet points (- or •)
    else if (text.match(/^[-•]/m)) {
      points = text.split(/(?=[-•])/g).filter((p) => p.trim().length > 10);
    }
    // Otherwise split by sentences but be more conservative
    else {
      points = text.split(/[.\n]/).filter((p) => p.trim().length > 20);
    }

    // Clean up each point minimally
    points.slice(0, 3).forEach((point) => {
      let cleanPoint = point
        .replace(/\*\*/g, "") // Remove markdown bold
        .replace(/^\d+\.\s*/, "") // Remove numbering
        .replace(/^[-•]\s*/, "") // Remove bullets
        .trim();

      // Only remove obvious action prefixes, keep the rest intact
      cleanPoint = cleanPoint.replace(
        /^(Fixed|Added|Updated|Changed):\s*/i,
        ""
      );

      // Ensure it starts with capital and ends properly
      if (cleanPoint && cleanPoint.length > 8) {
        cleanPoint = cleanPoint.charAt(0).toUpperCase() + cleanPoint.slice(1);

        // Only add period if it doesn't already end with punctuation
        if (!cleanPoint.match(/[.!?:]$/)) {
          cleanPoint += ".";
        }

        fixes.push(cleanPoint);
      }
    });

    return fixes.length > 0 ? fixes : ["Test script has been improved."];
  };

  const bulletPoints = getBulletPoints(explanation);
  const containerClasses = "bg-background text-foreground";
  const headerClasses = "border-b border-border text-foreground";
  const summaryClasses = "bg-muted/50 text-muted-foreground";
  const footerClasses = "border-t border-border text-muted-foreground";
  const badgeOriginal = isDarkTheme ? "bg-red-500/70" : "bg-red-500/40";
  const badgeFixed = isDarkTheme ? "bg-green-500/70" : "bg-green-500/40";
  const rejectButtonClasses = "h-9 px-4 text-sm";
  const acceptButtonClasses = "h-9 px-4 text-sm";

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
                Supercheck AI - Fix Review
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
                    className={`w-2 h-2 rounded-full mt-2 flex-shrink-0 ${badgeFixed}`}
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
          <style jsx>{`
            .monaco-diff-editor .editor.modified {
              border-left: 1px solid ${isDarkTheme ? "#404040" : "#e5e7eb"};
            }
          `}</style>
          <DiffEditor
            wrapperProps={{ "data-sentry-block": "" }}
            height="100%"
            language="typescript"
            original={originalScript}
            modified={isStreaming ? streamingContent : fixedScript}
            onMount={handleEditorDidMount}
            keepCurrentOriginalModel
            keepCurrentModifiedModel
            options={{
              fontSize: 12,
              fontFamily: 'Monaco, Menlo, "Ubuntu Mono", monospace',
              lineNumbers: "on",
              renderSideBySide: true,
              enableSplitViewResizing: false,
              readOnly: false,
              minimap: { enabled: false },
              wordWrap: "off",
              scrollBeyondLastLine: false,
              automaticLayout: true,
              renderOverviewRuler: false,
              diffCodeLens: false,
              renderIndicators: true,
              originalEditable: false,
              ignoreTrimWhitespace: false,
              folding: false,
              glyphMargin: false,
              contextmenu: false,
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
              hideCursorInOverviewRuler: true,
            }}
            theme={editorTheme}
          />
        </div>

        <div className={`flex-shrink-0 px-4 py-2 ${footerClasses}`}>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-4 text-sm">
              <div className="flex items-center gap-2">
                <div className={`w-3 h-3 rounded-full ${badgeOriginal}`} />
                <span>Original</span>
              </div>
              <div className="flex items-center gap-2">
                <div className={`w-3 h-3 rounded-full ${badgeFixed}`} />
                <span>AI Fixed</span>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center sm:gap-3">
              <Button
                variant="outline"
                type="button"
                onClick={handleReject}
                disabled={isStreaming}
                className={rejectButtonClasses}
              >
                <X className="h-4 w-4 mr-1" />
                Reject
              </Button>
              <Button
                type="button"
                onClick={handleAccept}
                disabled={isStreaming}
                className={acceptButtonClasses}
              >
                <Check className="h-4 w-4 mr-1" />
                Accept & Apply
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
