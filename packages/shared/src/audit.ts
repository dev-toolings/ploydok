// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod"

export const AuditOutcomeSchema = z.enum(["success", "failed", "denied"])
export type AuditOutcome = z.infer<typeof AuditOutcomeSchema>

export const AuditActorSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  email: z.string(),
})
export type AuditActor = z.infer<typeof AuditActorSchema>

export const AuditTargetSchema = z.object({
  type: z.string(),
  id: z.string(),
  name: z.string().nullable(),
  slug: z.string().nullable(),
  exists: z.boolean(),
})
export type AuditTarget = z.infer<typeof AuditTargetSchema>

export const AuditFacetsSchema = z.object({
  actors: z.array(AuditActorSchema),
  targetTypes: z.array(z.string()),
  actionPrefixes: z.array(z.string()),
})
export type AuditFacets = z.infer<typeof AuditFacetsSchema>

export const AuditEventSchema = z.object({
  id: z.number(),
  user_id: z.string().nullable(),
  action: z.string(),
  target_type: z.string(),
  target_id: z.string(),
  metadata: z.string(),
  created_at: z.coerce.date(),
  prev_hash: z.string().nullable(),
  hash: z.string().nullable(),
  org_id: z.string().nullable(),
  actor: AuditActorSchema.nullable().default(null),
  target: AuditTargetSchema.optional(),
  outcome: AuditOutcomeSchema.default("success"),
  parsed_metadata: z.record(z.string(), z.unknown()).default({}),
  signed: z.boolean().default(false),
})

export type AuditEvent = z.infer<typeof AuditEventSchema>

export const AuditEventResponseSchema = z.object({
  event: AuditEventSchema,
})

export type AuditEventResponse = z.infer<typeof AuditEventResponseSchema>

export const AuditListResponseSchema = z.object({
  events: z.array(AuditEventSchema),
  nextCursor: z.number().int().nullable(),
  total: z.number().int().nonnegative().default(0),
  retentionDays: z.number().int().positive().default(30),
  facets: AuditFacetsSchema.optional(),
})

export type AuditListResponse = z.infer<typeof AuditListResponseSchema>
