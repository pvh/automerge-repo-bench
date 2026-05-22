/**
 * Point this bench at a local checkout of `automerge-repo` so edits in
 * the source tree are picked up live, without needing to publish or
 * pack between runs.
 *
 * The naive `pnpm link --global @automerge/automerge-repo` recipe
 * doesn't work for this monorepo because the sibling packages
 * (`-network-websocket`, `-storage-nodefs`, …) declare
 * `"@automerge/automerge-repo": "workspace:*"`, which only resolves
 * inside the source workspace. When the bench installs them outside
 * that workspace, pnpm can't resolve the `workspace:*` and either
 * picks up an unrelated registry version of `automerge-repo` or
 * fails the install.
 *
 * Instead we install `pnpm.overrides` in this bench's `package.json`,
 * pointing every involved package at the local source via the `link:`
 * protocol. pnpm overrides apply transitively, including to the
 * `workspace:*` declarations inside the linked packages — so the
 * linked `-network-websocket` ends up resolving its
 * `@automerge/automerge-repo` to the same local source we linked.
 *
 * Usage:
 *   pnpm bench:link /path/to/automerge-repo            # monorepo root
 *   pnpm bench:link ../automerge-repo
 *
 * After linking, run normally:
 *   pnpm bench --tag local --report-json results/local.json
 *
 * To undo:
 *   pnpm bench:unlink
 */

import { execSync } from "node:child_process"
import * as fs from "node:fs/promises"
import * as path from "node:path"

const PACKAGES = [
  "@automerge/automerge-repo",
  "@automerge/automerge-repo-network-websocket",
  "@automerge/automerge-repo-storage-nodefs",
] as const

const PACKAGE_TO_DIR: Record<string, string> = {
  "@automerge/automerge-repo": "packages/automerge-repo",
  "@automerge/automerge-repo-network-websocket":
    "packages/automerge-repo-network-websocket",
  "@automerge/automerge-repo-storage-nodefs":
    "packages/automerge-repo-storage-nodefs",
}

const die = (msg: string): never => {
  console.error(`bench:link: ${msg}`)
  process.exit(2)
}

const main = async (): Promise<void> => {
  const monorepoArg = process.argv[2]
  if (!monorepoArg) {
    die(
      `usage: pnpm bench:link <path-to-automerge-repo-monorepo>\n` +
        `       (e.g. pnpm bench:link ../automerge-repo)`
    )
  }

  const monorepo = path.resolve(monorepoArg)

  // Sanity-check the path.
  for (const pkg of PACKAGES) {
    const pkgPath = path.join(monorepo, PACKAGE_TO_DIR[pkg], "package.json")
    try {
      await fs.access(pkgPath)
    } catch {
      die(
        `expected ${pkg} at ${pkgPath} — does ${monorepoArg} point at the automerge-repo monorepo root?`
      )
    }
  }

  // Build the three packages so dist/ exists. The bench imports the
  // package's `main` entry, which points at dist/. Without this step
  // a fresh checkout would resolve nothing.
  console.log(`# building local packages in ${monorepo}...`)
  execSync(
    `pnpm -F ${PACKAGES.map(p => `${p}`).join(" -F ")} build`,
    {
      cwd: monorepo,
      stdio: "inherit",
    }
  )

  // Edit our package.json to install pnpm.overrides pointing at the
  // local source. Overrides apply transitively, so the workspace:*
  // refs inside the linked sub-packages will also resolve to the
  // local source.
  const benchPkgPath = path.resolve("package.json")
  const benchPkgText = await fs.readFile(benchPkgPath, "utf8")
  const benchPkg = JSON.parse(benchPkgText) as Record<string, unknown>

  // Merge into any existing pnpm.overrides so we don't trample unrelated
  // entries the user installed for other reasons (e.g. forcing a
  // specific @automerge/automerge across the tree).
  const pnpmConfig =
    (benchPkg.pnpm as Record<string, unknown> | undefined) ?? {}
  const existingOverrides =
    (pnpmConfig.overrides as Record<string, string> | undefined) ?? {}
  const merged = { ...existingOverrides }
  for (const pkg of PACKAGES) {
    merged[pkg] = `link:${path.join(monorepo, PACKAGE_TO_DIR[pkg])}`
  }
  pnpmConfig.overrides = merged
  benchPkg.pnpm = pnpmConfig

  await fs.writeFile(benchPkgPath, JSON.stringify(benchPkg, null, 2) + "\n")
  console.log(
    `# wrote pnpm.overrides for ${PACKAGES.length} packages → ${monorepo}`
  )

  // Reinstall so pnpm picks up the new overrides.
  console.log(`# running pnpm install to apply overrides...`)
  execSync(`pnpm install`, { stdio: "inherit" })

  // Show what we got. Reading directly avoids the older releases'
  // `exports`-restricted package.json subpath.
  const resolved = await fs.readFile(
    "node_modules/@automerge/automerge-repo/package.json",
    "utf8"
  )
  const resolvedJson = JSON.parse(resolved) as { version?: string }
  console.log(
    `# linked: @automerge/automerge-repo@${resolvedJson.version ?? "?"} ← ${monorepo}`
  )
  console.log(`#`)
  console.log(`# To undo:  pnpm bench:unlink`)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
