import { z } from "zod"
import { isUuid } from "@/lib/uuid"

const rolesRequiringProjectAssignments = new Set([
  "project_editor",
  "project_admin",
])

export const inviteMemberSchema = z.object({
  email: z
    .string()
    .min(1, "Email is required")
    .email("Please enter a valid email address")
    .max(255, "Email must be 255 characters or less"),
  role: z
    .enum(["project_viewer", "project_editor", "project_admin", "org_admin"], {
      error: "Please select a valid role"
    }),
  selectedProjects: z
    .array(z.string().refine(isUuid, "Invalid project id"))
    .max(50, "Cannot select more than 50 projects"),
}).refine((data) => {
  if (!rolesRequiringProjectAssignments.has(data.role)) {
    return true
  }
  return data.selectedProjects.length > 0
}, {
  message: "At least one project must be selected for project-specific roles",
  path: ["selectedProjects"]
})

export const updateMemberSchema = z.object({
  role: z
    .enum(["project_viewer", "project_editor", "project_admin", "org_admin"], {
      error: "Please select a valid role"
    }),
  selectedProjects: z
    .array(z.string().refine(isUuid, "Invalid project id"))
    .max(50, "Cannot select more than 50 projects"),
}).refine((data) => {
  if (!rolesRequiringProjectAssignments.has(data.role)) {
    return true
  }
  return data.selectedProjects.length > 0
}, {
  message: "At least one project must be selected for project-specific roles",
  path: ["selectedProjects"]
})

/** Splits a pasted list on commas, semicolons, spaces and new lines; lower-cased, without repeats. */
export function parseInviteEmails(text: string) {
  const emails: string[] = []
  const invalid: string[] = []
  for (const entry of new Set(text.toLowerCase().split(/[\s,;<>]+/).filter(Boolean))) {
    (inviteMemberSchema.shape.email.safeParse(entry).success ? emails : invalid).push(entry)
  }
  return { emails, invalid }
}

export type InviteMemberFormData = z.infer<typeof inviteMemberSchema>
export type UpdateMemberFormData = z.infer<typeof updateMemberSchema>





