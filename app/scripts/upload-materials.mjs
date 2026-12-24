// Upload the Study Material PDFs to the R2 bucket "eziq" (private; the Worker only sends them to buyers).
// From app/:  node scripts/upload-materials.mjs          (add --local for the local test bucket)
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { MATERIALS, materialKey } from '../shared/materials.ts'

const where = process.argv.includes('--local') ? '--local' : '--remote'
const files = MATERIALS.map((m) => ({ key: materialKey(m), path: `../marketing/digital-products/${m.course}/EzIQ-${m.file}` }))
const missing = files.filter((f) => !existsSync(f.path))
if (missing.length) {
  console.error('Not built yet:\n' + missing.map((f) => f.path).join('\n'))
  process.exit(1)
}
for (const f of files) {
  execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'r2', 'object', 'put', `eziq/${f.key}`, '--file', f.path, '--content-type', 'application/pdf', where], { stdio: 'inherit' })
}
