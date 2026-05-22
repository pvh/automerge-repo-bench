/**
 * Undo `pnpm bench:link`. Strips the `pnpm.overrides` entries we
 * installed and reinstalls, restoring registry versions according to
 * `dependencies`.
 *
 * Usage:
 *   pnpm bench:unlink
 *
 * After unlinking, the bench resolves `@automerge/automerge-repo` and
 * friends from npm as declared in `dependencies`, so you can install
 * any registry version you want and continue comparing.
 */

import { execSync } from "node:child_process"
import * as fs from "node:fs/promises"
import * as path from "node:path"

const LINK_MANAGED_PACKAGES = [
  "@automerge/automerge-repo",
  "@automerge/automerge-repo-network-websocket",
  "@automerge/automerge-repo-storage-nodefs",
] as const

const main = async (): Promise<void> => {
  const benchPkgPath = path.resolve("package.json")
  const benchPkgText = await fs.readFile(benchPkgPath, "utf8")
  const benchPkg = JSON.parse(benchPkgText) as Record<string, unknown>

  const pnpmConfig = benchPkg.pnpm as
    | { overrides?: Record<string, string> }
    | undefined
  const overrides = pnpmConfig?.overrides ?? {}

  // Strip only the overrides this script's sibling installed. Any
  // unrelated overrides (e.g. forcing a specific @automerge/automerge
  // across the tree) are preserved so callers don't lose them.
  let removed = 0
  for (const pkg of LINK_MANAGED_PACKAGES) {
    if (pkg in overrides) {
      delete overrides[pkg]
      removed += 1
    }
  }

  if (removed === 0) {
    console.log("# bench:unlink: nothing to undo (no link: overrides found)")
    return
  }

  console.log(`# removed ${removed} link: overrides from package.json`)

  if (pnpmConfig) {
    if (Object.keys(overrides).length === 0) {
      delete pnpmConfig.overrides
    } else {
      pnpmConfig.overrides = overrides
    }
    if (Object.keys(pnpmConfig).length === 0) {
      delete benchPkg.pnpm
    }
  }

  await fs.writeFile(benchPkgPath, JSON.stringify(benchPkg, null, 2) + "\n")

  console.log(`# running pnpm install to restore registry versions...`)
  execSync(`pnpm install`, { stdio: "inherit" })

  const resolved = await fs.readFile(
    "node_modules/@automerge/automerge-repo/package.json",
    "utf8"
  )
  const resolvedJson = JSON.parse(resolved) as { version?: string }
  console.log(
    `# restored: @automerge/automerge-repo@${resolvedJson.version ?? "?"}`
  )
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
