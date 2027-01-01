import { z } from "zod";
import type { TestLastResult } from "@/lib/test-last-result";

// Schema for tags
const tagSchema = z.object({
  id: z.string(),
  name: z.string(),
  color: z.string().nullable(),
});

// Schema for tests matching the database schema
export const testSchema = z.object({
  createdByName: z.string().nullable().optional(),
  createdByImage: z.string().nullable().optional(),
  id: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  script: z.string().optional(),
  priority: z.enum(["low", "medium", "high"]).default("medium"),
  type: z.enum(["browser", "api", "custom", "database", "agent", "performance"]).default("browser"),
  tags: z.array(tagSchema).default([]),
  // Job runs of the last 30 days that included this test, and how many passed only after a retry.
  // Only sent with ?include=flaky; null when the stats query failed.
  flakyRuns: z.number().nullable().optional(),
  flakyWindowRuns: z.number().nullable().optional(),
  // Only sent with ?include=lastResult; null when it could not be loaded.
  lastResult: z.custom<TestLastResult>().nullable().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});

export type Test = z.infer<typeof testSchema>;
export type Tag = z.infer<typeof tagSchema>;
