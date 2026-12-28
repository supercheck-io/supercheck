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

/**
 * Splits a pasted list on commas, semicolons, spaces and new lines; lower-cased, without repeats.
 * `Name <address>`, as mail apps copy it, gives only the address.
 */
export function parseInviteEmails(text: string) {
  const entries = new Set<string>()
  let words: string[] = []
  const addWords = () => {
    for (const word of words) entries.add(word.replace(/^"|"$/g, "").trim())
    words = []
  }
  for (const token of text.toLowerCase().match(/"[^"]*"|<[^<>]*>|[^\s,;<>"]+|[,;\r\n]/g) ?? []) {
    if (/^[,;\r\n]$/.test(token)) addWords()
    else if (token.startsWith("<")) {
      // The words before it are the name. An address among them belongs to someone else.
      words = words.filter((word) => word.includes("@") && !word.startsWith('"'))
      addWords()
      for (const address of token.slice(1, -1).split(/[\s,;]+/)) entries.add(address)
    } else words.push(token)
  }
  addWords()
  entries.delete("")
  const emails: string[] = []
  const invalid: string[] = []
  for (const entry of entries) {
    (inviteMemberSchema.shape.email.safeParse(entry).success ? emails : invalid).push(entry)
  }
  return { emails, invalid }
}

export type InviteMemberFormData = z.infer<typeof inviteMemberSchema>
export type UpdateMemberFormData = z.infer<typeof updateMemberSchema>





