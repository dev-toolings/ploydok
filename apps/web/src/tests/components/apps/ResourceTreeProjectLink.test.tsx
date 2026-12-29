// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, expect, it } from "bun:test"
import {
  RouterContextProvider,
  createMemoryHistory,
  createRootRoute,
  createRouter,
} from "@tanstack/react-router"
import { cleanup, fireEvent, render } from "@testing-library/react"
import { ResourceTree } from "../../../components/apps/ResourceTree"

afterEach(cleanup)

function renderTree(withProduction = false) {
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/orgs/demo/apps"] }),
  })
  const environments = [{ id: "env-preview", name: "Preview" }]
  const ids = withProduction
    ? ["preview-cache", "live-cache"]
    : ["preview-cache"]
  return render(
    <RouterContextProvider router={router}>
      <ResourceTree
        orgSlug="demo"
        inventory={{
          projects: [{ id: "shop", name: "Shop", environments }],
          assignments: ids.map((id) => ({
            type: "service",
            id,
            projectId: "shop",
            environmentId: id === "preview-cache" ? "env-preview" : undefined,
          })),
          canManage: true,
        }}
        services={ids.map((id) => ({
          id,
          name: id,
          slug: id,
          project_id: "demo",
          template_id: "redis",
          template_version: null,
          status: "running",
          domain: null,
          publicUrl: null,
          created_at: "2026-01-01",
        }))}
        apps={[]}
        containers={[]}
        databases={[]}
        loadingExtras={false}
        selected={new Set()}
        setSelected={() => {}}
        onOpen={() => {}}
      />
    </RouterContextProvider>
  )
}

it("links to the only populated environment when Production is empty", () => {
  const view = renderTree()
  const link = view.getByRole("link", { name: "Shop" })
  expect(link.getAttribute("href")).toBe(
    "/orgs/demo/projects/shop?environmentId=env-preview"
  )
})

it("keeps Production selected even when search hides its resources", () => {
  const view = renderTree(true)
  const href = () =>
    view.getByRole("link", { name: "Shop" }).getAttribute("href")
  const production = "/orgs/demo/projects/shop?environmentId=production"
  expect(href()).toBe(production)
  fireEvent.change(view.getByRole("searchbox"), {
    target: { value: "preview-cache" },
  })
  expect(view.queryByText("live-cache")).toBeNull()
  expect(href()).toBe(production)
})
