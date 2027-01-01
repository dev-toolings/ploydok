// SPDX-License-Identifier: AGPL-3.0-only
import { apiFetch } from "./api"
import type { WebhookEvent, WebhookSummary } from "@ploydok/shared"

export type EventWebhookSummary = Omit<
  WebhookSummary,
  "last_triggered_at" | "created_at"
> & {
  last_triggered_at: string | null
  created_at: string
}

export async function listEventWebhooks(
  orgSlug: string
): Promise<Array<EventWebhookSummary>> {
  const data = await apiFetch<{ webhooks: Array<EventWebhookSummary> }>(
    `/orgs/${orgSlug}/event-webhooks`
  )
  return data.webhooks || []
}

export async function createEventWebhook(
  orgSlug: string,
  payload: {
    name: string
    url: string
    events: Array<WebhookEvent>
    secret?: string
  }
): Promise<EventWebhookSummary & { secret?: string }> {
  return apiFetch<EventWebhookSummary & { secret?: string }>(
    `/orgs/${orgSlug}/event-webhooks`,
    {
      method: "POST",
      body: payload,
    }
  )
}

export async function updateEventWebhook(
  orgSlug: string,
  webhookId: string,
  payload: Partial<{
    name: string
    url: string
    events: Array<WebhookEvent>
    enabled: boolean
    secret: string
  }>
): Promise<EventWebhookSummary> {
  return apiFetch<EventWebhookSummary>(
    `/orgs/${orgSlug}/event-webhooks/${webhookId}`,
    {
      method: "PATCH",
      body: payload,
    }
  )
}

export async function deleteEventWebhook(
  orgSlug: string,
  webhookId: string
): Promise<void> {
  await apiFetch(`/orgs/${orgSlug}/event-webhooks/${webhookId}`, {
    method: "DELETE",
  })
}

export async function testEventWebhook(
  orgSlug: string,
  webhookId: string
): Promise<{ status: number; latency_ms: number; error?: string }> {
  return apiFetch<{ status: number; latency_ms: number; error?: string }>(
    `/orgs/${orgSlug}/event-webhooks/${webhookId}/test`,
    {
      method: "POST",
    }
  )
}
