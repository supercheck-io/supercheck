"use client";

import { useEffect, useRef, useState } from "react";
import Editor, { type Monaco, useMonaco } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import { Copy, Download, Loader2, Sparkles } from "lucide-react";
import { useTheme } from "next-themes";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ReportMarkdown } from "@/components/shared/report-markdown";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { getMonacoTheme, registerMonacoThemes } from "@/lib/monaco-config";
import { ACTION_ICON } from "@/lib/action-icons";

type MarkdownReportDialogProps = {
  open: boolean;
  onClose: () => void;
  content: string;
  isStreaming: boolean;
  title: string;
  description: string;
  downloadFilename: string;
  loadingMessage: string;
  /** Why generation failed, from the stream's error event; replaces the empty-report text. */
  error?: string;
};

/** A consistent, read-only Markdown report experience for AI-generated reports. */
export function MarkdownReportDialog({
  open,
  onClose,
  content,
  isStreaming,
  title,
  description,
  downloadFilename,
  loadingMessage,
  error,
}: MarkdownReportDialogProps) {
  const [view, setView] = useState<"report" | "source">("report");
  const [shown, setShown] = useState(content);
  const reportRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const monaco = useMonaco();
  const { resolvedTheme } = useTheme();
  const editorTheme = getMonacoTheme(resolvedTheme);

  useEffect(() => {
    if (monaco && editorRef.current) {
      monaco.editor.setTheme(editorTheme);
    }
  }, [monaco, editorTheme]);

  // Start on the formatted report each time the dialog opens.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setView("report");
  }

  // Re-render the Markdown at most every 100ms while streaming; the final text renders at once.
  // An interval, not a debounce: chunks arriving faster than 100ms must not hold the text back.
  const latestContent = useRef(content);
  useEffect(() => {
    latestContent.current = content;
  }, [content]);
  useEffect(() => {
    if (!isStreaming) return;
    const id = setInterval(() => setShown(latestContent.current), 100);
    return () => clearInterval(id);
  }, [isStreaming]);
  const rendered = isStreaming ? shown : content;

  useEffect(() => {
    if (view === "report") {
      editorRef.current = null;
      const el = reportRef.current;
      if (el && isStreaming) el.scrollTop = el.scrollHeight;
    }
    if (view === "source" && editorRef.current && content && isStreaming) {
      const lineCount = editorRef.current.getModel()?.getLineCount() ?? 1;
      editorRef.current.revealLine(lineCount);
    }
  }, [rendered, content, isStreaming, view]);

  const handleEditorMount = (
    instance: editor.IStandaloneCodeEditor,
    editorMonaco: Monaco,
  ) => {
    editorRef.current = instance;
    registerMonacoThemes(editorMonaco);
    editorMonaco.editor.setTheme(editorTheme);
    editorMonaco.languages.setLanguageConfiguration("markdown", {
      wordPattern:
        /(-?\d*\.\d\w*)|([^\`\~\!\@\#\%\^\&\*\(\)\-\=\+\[\{\]\}\\\|\;\:\'\"\,\.\<\>\/\?\s]+)/g,
    });
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      toast.success("Report copied to clipboard");
    } catch {
      toast.error("Failed to copy report");
    }
  };

  const handleDownload = () => {
    try {
      const blob = new Blob([content], { type: "text/markdown" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = downloadFilename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      toast.success("Report downloaded");
    } catch {
      toast.error("Failed to download report");
    }
  };

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <DialogContent className="h-[85dvh] max-h-[900px] sm:max-w-6xl flex flex-col">
        <DialogHeader className="flex flex-col items-start justify-between gap-3 border-b pb-4 text-left sm:flex-row sm:items-center">
          <div className="flex min-w-0 items-center gap-3 pr-6">
            <div className="rounded-md bg-gradient-to-r from-purple-500/20 to-pink-500/20 p-1.5">
              <Sparkles className="h-4 w-4 text-ai" />
            </div>
            <div className="min-w-0">
              <DialogTitle className="flex items-center gap-2 leading-snug">
                {title}
                {isStreaming && (
                  <Loader2 className="h-4 w-4 animate-spin text-purple-500" />
                )}
              </DialogTitle>
              <DialogDescription className="text-xs">
                {description}
              </DialogDescription>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2 sm:mr-6">
            <Tabs
              value={view}
              onValueChange={(v) => setView(v as "report" | "source")}
            >
              <TabsList>
                <TabsTrigger value="report">Report</TabsTrigger>
                <TabsTrigger value="source">Source</TabsTrigger>
              </TabsList>
            </Tabs>
            <Button
              variant="outline"
              size="sm"
              onClick={handleCopy}
              disabled={!content || isStreaming}
              className="flex items-center gap-1"
            >
              <Copy className={`h-3.5 w-3.5 ${ACTION_ICON.copy}`} />
              Copy
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={handleDownload}
              disabled={!content || isStreaming}
              className="flex items-center gap-1"
            >
              <Download className={`h-3.5 w-3.5 ${ACTION_ICON.download}`} />
              Download
            </Button>
          </div>
        </DialogHeader>

        {content && error ? (
          <p role="alert" data-testid="report-error" className="mb-2 text-sm text-muted-foreground">
            The analysis stopped early, so this report is incomplete: {error}
          </p>
        ) : null}

        <div className="min-h-0 flex-1 overflow-hidden rounded-md border">
          {content && view === "report" ? (
            <div
              ref={reportRef}
              data-sentry-block=""
              className="h-full overflow-y-auto p-4"
              data-testid="report-rendered"
            >
              <ReportMarkdown content={rendered} />
            </div>
          ) : content ? (
            <Editor
              wrapperProps={{ "data-sentry-block": "" }}
              height="100%"
              language="markdown"
              theme={editorTheme}
              value={content}
              onMount={handleEditorMount}
              options={{
                readOnly: true,
                minimap: { enabled: false },
                wordWrap: "on",
                lineNumbers: "off",
                scrollBeyondLastLine: false,
                fontSize: 14,
                padding: { top: 16, bottom: 16 },
                folding: true,
                renderWhitespace: "none",
                automaticLayout: true,
                scrollbar: {
                  vertical: "visible",
                  horizontal: "hidden",
                  verticalScrollbarSize: 8,
                },
              }}
            />
          ) : (
            <div className="flex h-full items-center justify-center text-muted-foreground">
              {isStreaming ? (
                <div className="flex items-center gap-2">
                  <Loader2 className="h-5 w-5 animate-spin" />
                  <span>{loadingMessage}</span>
                </div>
              ) : error ? (
                <span data-testid="report-error">The analysis failed: {error}</span>
              ) : (
                <span>The analysis returned no content. Try again.</span>
              )}
            </div>
          )}
        </div>

        <div className="flex justify-end border-t pt-4">
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
