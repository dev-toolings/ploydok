// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from "bun:test"
import { applyImageUpdate, planImageUpdate } from "../../src/marketplace/image-update"

const stack = (
  app: string,
  db = "postgres:16",
  mount = "data:/data"
) => `services:
  app:
    image: ${app}
    environment:
      SECRET: __PLOYDOK_SECRET_0__
    volumes:
      - ${mount}
  db:
    image: ${db}
    volumes:
      - pg:/var/lib/postgresql/data
volumes:
  data: {}
  pg: {}
`

const held = (from: string, to: string) =>
  planImageUpdate(stack(from), stack(to)).images[0]!.held

describe("planImageUpdate", () => {
  it("moves the app but never a database across a major version", () => {
    const { images, blockedBy } = planImageUpdate(
      stack("n8nio/n8n:1.104.0"),
      stack("n8nio/n8n:3.7.6", "postgres:17")
    )
    expect(blockedBy).toBeUndefined()
    expect(images).toEqual([
      { service: "app", current: "n8nio/n8n:1.104.0", next: "n8nio/n8n:3.7.6" },
      {
        service: "db",
        current: "postgres:16",
        next: "postgres:17",
        held: "dataMajor",
      },
    ])
    const updated = applyImageUpdate(stack("n8nio/n8n:1.104.0"), images)
    expect(updated).toContain("n8nio/n8n:3.7.6")
    expect(updated).toContain("postgres:16")
    expect(updated).toContain("__PLOYDOK_SECRET_0__")
  })

  it("accepts a database patch release", () => {
    const { images } = planImageUpdate(
      stack("a:1", "postgres:16.2"),
      stack("a:1", "postgres:16.9")
    )
    expect(images[1]!.held).toBeUndefined()
  })

  it("never goes back to an older or unknown version", () => {
    expect(held("app:2.1.0", "app:2.0.9")).toBe("older")
    expect(held("app:latest", "app:1.0.0")).toBe("floating")
    expect(held("registry:5000/app:v1.9", "registry:5000/app:v1.10")).toBe(
      undefined
    )
  })

  it("blocks when the template moved its data folder or its services", () => {
    expect(
      planImageUpdate(stack("a:1"), stack("a:2", "postgres:16", "data:/new"))
        .blockedBy
    ).toBe("storage")
    expect(
      planImageUpdate(stack("a:1"), "services:\n  app:\n    image: a:2\n")
        .blockedBy
    ).toBe("services")
  })
})
