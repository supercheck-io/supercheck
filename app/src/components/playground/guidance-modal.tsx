"use client";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

interface GuidanceModalProps {
  isVisible: boolean;
  guidance: string;
  onClose: () => void;
}

/** The guidance is light markdown: `**heading**` lines, `• ` bullets, lines led by an emoji, and inline `**bold**`. */
function formatGuidanceText(text: string) {
  return text.split("\n").map((line, index) => {
    if (line.trim() === "") return null;
    if (line.startsWith("**") && line.endsWith("**")) {
      return (
        <h4 key={index} className="mt-4 font-semibold text-foreground first:mt-0">
          {line.slice(2, -2)}
        </h4>
      );
    }
    if (line.startsWith("• ")) {
      return (
        <li key={index} className="ml-4 list-disc">
          {line.slice(2)}
        </li>
      );
    }
    if (/^\p{Extended_Pictographic}/u.test(line)) {
      return (
        <p key={index} className="mt-3 font-medium text-foreground">
          {line}
        </p>
      );
    }
    return (
      <p key={index}>
        {line.split("**").map((part, partIndex) =>
          partIndex % 2 === 1 ? (
            <strong key={partIndex} className="font-semibold text-foreground">
              {part}
            </strong>
          ) : (
            part
          ),
        )}
      </p>
    );
  });
}

export function GuidanceModal({ isVisible, guidance, onClose }: GuidanceModalProps) {
  return (
    <Dialog open={isVisible} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Manual review required</DialogTitle>
          <DialogDescription>AI Fix cannot repair this failure. It needs a person to look into it.</DialogDescription>
        </DialogHeader>
        <div className="space-y-2 text-sm text-muted-foreground">{formatGuidanceText(guidance)}</div>
        <DialogFooter>
          <Button onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
