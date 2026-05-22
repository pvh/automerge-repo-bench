/**
 * Generate a small sample Automerge document for bench smoke tests.
 *
 *   pnpm vite-node scripts/make-sample-doc.ts /tmp/sample-doc.am 1000
 *
 * The first arg is the output path; the second is the number of
 * change()s to apply (default 500). The document is a simple
 * "writing project" shape: an array of chapters, each grown
 * character by character.
 */

import { next as Automerge } from "@automerge/automerge"
import * as fs from "node:fs"

const outPath = process.argv[2] ?? "/tmp/sample-doc.am"
const numChanges = Number(process.argv[3] ?? "500")

let doc = Automerge.init<{ title: string; chapters: string[] }>()
doc = Automerge.change(doc, d => {
  d.title = "A Tale of Two Cities"
  d.chapters = []
})

const ALPHA = "the quick brown fox jumps over the lazy dog 0123456789 .,;!? "
for (let i = 0; i < numChanges; i++) {
  doc = Automerge.change(doc, d => {
    const ch = ALPHA[i % ALPHA.length]
    if (i % 50 === 0) d.chapters.push("")
    const idx = d.chapters.length - 1
    d.chapters[idx] = d.chapters[idx] + ch
  })
}

const bytes = Automerge.save(doc)
fs.writeFileSync(outPath, bytes)
// eslint-disable-next-line no-console
console.log(
  `wrote ${outPath}  bytes=${bytes.byteLength}  changes=${
    Automerge.getAllChanges(doc).length
  }`
)
