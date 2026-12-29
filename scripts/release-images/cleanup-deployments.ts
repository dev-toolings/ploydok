// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync } from "node:child_process"

const repository = "dev-toolings/ploydok"
const environment = "image-release"
const endpoint = "repos/" + repository + "/deployments"
const keep = 10

type Deployment = {
  id: number
  created_at: string
  environment: string
  original_environment: string
  task: string
  production_environment: boolean
  transient_environment: boolean
}

type Api = (...args: string[]) => string

function inventory(api: Api) {
  // Finish all pages before deleting anything. Mutating a page shifts later pages.
  const pages: Deployment[][] = JSON.parse(
    api(
      "--paginate",
      "--slurp",
      endpoint + "?environment=" + environment + "&per_page=100"
    )
  )
  const entries = pages.flat().filter((d) => d.environment === environment)
  const ids = new Set<number>()
  for (const d of entries) {
    if (
      !Number.isSafeInteger(d.id) ||
      d.id < 1 ||
      ids.has(d.id) ||
      !Number.isFinite(Date.parse(d.created_at))
    )
      throw new Error("Invalid or duplicate deployment in GitHub inventory")
    ids.add(d.id)
  }
  return entries.sort(
    (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id
  )
}

export async function cleanup(api: Api, pause = () => Bun.sleep(1000)) {
  const before = inventory(api)
  const retained = before.slice(0, keep).map((d) => d.id)
  for (const d of before.slice(keep)) {
    const path = endpoint + "/" + d.id
    if (
      d.original_environment !== environment ||
      d.task !== "deploy" ||
      d.production_environment !== false ||
      d.transient_environment !== false
    )
      throw new Error("Protected deployment: " + d.id)

    const [latest] = JSON.parse(api(path + "/statuses?per_page=1"))
    if (
      latest?.environment !== environment ||
      !["success", "failure", "error", "inactive"].includes(latest.state)
    )
      throw new Error("Deployment " + d.id + " has no terminal status")

    if (latest.state !== "inactive") {
      const status = JSON.parse(
        api(
          "--method",
          "POST",
          path + "/statuses",
          "-f",
          "state=inactive",
          "-F",
          "auto_inactive=false"
        )
      )
      if (status.state !== "inactive" || status.environment !== environment)
        throw new Error("Cannot confirm deactivation of deployment " + d.id)
      await pause()
    }
    api("--method", "DELETE", path)
    await pause()
  }

  const after = inventory(api).map((d) => d.id)
  if (
    after.length !== retained.length ||
    after.some((id, i) => id !== retained[i])
  )
    throw new Error(
      "Remaining image-release deployments differ from the newest ten"
    )
  return { removed: before.length - after.length, retained }
}

if (import.meta.main) {
  if (
    process.env.GITHUB_ACTIONS !== "true" ||
    process.env.GITHUB_REPOSITORY !== repository
  )
    throw new Error(
      "Deployment cleanup is restricted to the Ploydok release workflow"
    )
  const result = await cleanup((...args) =>
    execFileSync("gh", ["api", ...args], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    })
  )
  console.log("Verified image-release deployments", JSON.stringify(result))
}
