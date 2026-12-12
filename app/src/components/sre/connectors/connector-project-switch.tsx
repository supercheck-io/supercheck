"use client";

import { ChevronsUpDown, FolderOpen } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useProjectContextSafe } from "@/hooks/use-project-context";
import { TYPE_TEXT, typeTone } from "@/lib/type-tones";

/** Switches the project whose connectors are listed; hidden for a single-project org. */
export function ConnectorProjectSwitch() {
  const context = useProjectContextSafe();
  if (!context?.currentProject || context.projects.length < 2) return null;

  const { currentProject, projects, switchProject } = context;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" className="max-w-56" aria-label={`Switch project, current project ${currentProject.name}`}>
          <FolderOpen className={`mr-2 h-4 w-4 shrink-0 ${TYPE_TEXT[typeTone("admin", "project")]}`} aria-hidden="true" />
          <span className="truncate" title={currentProject.name}>{currentProject.name}</span>
          <ChevronsUpDown className="ml-2 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-64 min-w-48 overflow-y-auto">
        {projects.map((project) => (
          <DropdownMenuItem
            key={project.id}
            disabled={project.id === currentProject.id}
            onClick={() => void switchProject(project.id, "/org-admin?tab=integrations")}
          >
            <span className="truncate">{project.name}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
