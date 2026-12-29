// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, expect, it } from "bun:test"
import { isRedirect } from "@tanstack/react-router"
import { applicationProjectsQuery } from "../../lib/application-projects"
import { getQueryClient } from "../../lib/query-client"
import { Route } from "../../routes/_authed/orgs/$orgSlug/projects/$projectId"

const org = "env-navigation-regression"
const key = applicationProjectsQuery(org).queryKey
afterEach(() => getQueryClient().removeQueries({ queryKey: key }))

async function openProject(environmentId?: string, production = false) {
  const types = ["app", "app", "database", "database"] as const
  const assignments = types.map((type, i) => ({
    type,
    id: String(i),
    projectId: "shop",
    environmentId: "named",
  }))
  getQueryClient().setQueryData(key, {
    projects: [
      {
        id: "shop",
        name: "Shop",
        environments: [{ id: "named", name: "Test" }],
      },
    ],
    assignments: [
      ...assignments,
      { type: "app", id: "99", projectId: production ? "shop" : "other" },
    ],
    canManage: true,
  })
  const loader = Route.options.loader
  if (typeof loader !== "function") throw new Error("Missing project loader")
  try {
    await loader({
      deps: { tab: "architecture", environmentId },
      params: { orgSlug: "demo", projectId: "shop" },
      parentMatchPromise: Promise.resolve({
        loaderData: { organization: { id: org } },
      }),
    } as Parameters<typeof loader>[0])
  } catch (error) {
    if (!isRedirect(error)) throw error
    return error.options
  }
  return undefined
}

it("resolves a bare project within its organization and preserves the tab", async () => {
  expect(await openProject()).toMatchObject({
    to: "/orgs/$orgSlug/projects/$projectId",
    params: { orgSlug: "demo", projectId: "shop" },
    search: { tab: "architecture", environmentId: "named" },
    replace: true,
  })
})
it("does not override explicit Production, named or stale environment IDs", async () => {
  for (const id of ["production", "named", "deleted"])
    expect(await openProject(id)).toBeUndefined()
})
it("leaves a populated Production environment in place", async () => {
  expect(await openProject(undefined, true)).toBeUndefined()
})
