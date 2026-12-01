import { z } from "zod"

export const PROJECT_NAME_MAX_LENGTH = 20

// Letters and digits of any script (so "Café" and "東京" work), plus space, hyphen and underscore.
// Emoji, "<" and other symbols are refused, on the client and by the API alike. Invisible letters and
// marks (Hangul filler, variation selectors) and enclosing marks (the keycap U+20E3) are refused too,
// so a name cannot look blank or like another, or carry an emoji.
const PROJECT_NAME_CHARACTERS = /^(?=.*[\p{L}\p{N}])(?!.*\p{Default_Ignorable_Code_Point})[\p{L}\p{Mn}\p{Mc}\p{N} _-]+$/u

export const projectNameSchema = z
  .string()
  .trim()
  .min(1, "Project name is required")
  .max(PROJECT_NAME_MAX_LENGTH, `Project name must be ${PROJECT_NAME_MAX_LENGTH} characters or less`)
  .regex(
    PROJECT_NAME_CHARACTERS,
    "Project name can only contain letters, numbers, spaces, hyphens and underscores (no emoji or symbols such as <)",
  )

const projectDescriptionSchema = z
  .string()
  .trim()
  .min(1, "Project description is required")
  .max(100, "Project description must be 100 characters or less")

export const createProjectSchema = z.object({
  name: projectNameSchema,
  description: projectDescriptionSchema,
})

export const updateProjectSchema = createProjectSchema

export type CreateProjectFormData = z.infer<typeof createProjectSchema>
export type UpdateProjectFormData = z.infer<typeof updateProjectSchema>
