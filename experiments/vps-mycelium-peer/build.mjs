import { build } from 'esbuild'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
await build({
  entryPoints: [resolve(root, 'experiments/vps-mycelium-peer/peer.ts')],
  outfile: resolve(root, 'experiments/vps-mycelium-peer/peer.bundle.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  sourcemap: false,
  legalComments: 'none'
})
console.log('Built experiments/vps-mycelium-peer/peer.bundle.mjs')
