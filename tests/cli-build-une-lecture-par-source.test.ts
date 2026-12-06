// `mjs build` : chaque source se lit une fois par construction — les lectures rapides (stores typés, libellés du cœur, alias des effets,
// doutes sur les balises) et la compilation se partagent le texte lu. Avec `--cache`, les lectures rapides d'une source inchangée sont
// reprises du cache sans la relire : seule la compilation la lit, pour son empreinte. Les lectures sont comptées dans le processus de
// `mjs` par un module chargé d'avance (`--import`)

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mjsTmp } from './helpers/tmp.js'
import { build, gaps, write } from './helpers/construction-cache.js'

const MJS     = fileURLToPath(new URL('../bin/mjs', import.meta.url))
const CONFIG  = { sourceDir: 'app/modularjs', outputDir: 'public/modularjs', manifestPath: 'public/modularjs/bundle.js', urlPrefix: '/modularjs' }
const SOURCES = ['/app/modularjs/accueil.mjs', '/app/modularjs/carte.mjs', '/app/modularjs/pied.mjs']

// trois composants, dont un qui en pose un autre, et un dossier node_modules (le cache s'y écrit)
function project(label: string): string {
  const root = mjsTmp(label)
  write(join(root, 'app/modularjs/accueil.mjs'), '<script>\n$titre = \'accueil\'\n</script>\n<h1>{$titre}</h1>\n<mjs-carte></mjs-carte>\n')
  write(join(root, 'app/modularjs/carte.mjs'), '<script>\n$n = 1\n</script>\n<p class="carte">carte {$n}</p>\n')
  write(join(root, 'app/modularjs/pied.mjs'), '<p class="pied">pied</p>\n')
  write(join(root, 'mjs.config.json'), `${JSON.stringify(CONFIG, null, 2)}\n`)
  write(join(root, 'node_modules/.garde'), '')
  return root
}

// module chargé avant la commande : chaque `readFileSync` d'un fichier dont le chemin finit par l'un de `names` ajoute son nom à `file`
function readCounter(file: string, names: string[]): string {
  const source = [
    'import fs from \'node:fs\'',
    'import { syncBuiltinESMExports } from \'node:module\'',
    'const original = fs.readFileSync',
    `const names = ${JSON.stringify(names)}`,
    `fs.readFileSync = function (path, ...rest) { const name = names.find(n => String(path).endsWith(n)); if (name) fs.appendFileSync(${JSON.stringify(file)}, name + '\\n'); return original.call(this, path, ...rest) }`,
    'syncBuiltinESMExports()',
  ].join('\n')
  return 'data:text/javascript,' + encodeURIComponent(source)
}

// une construction, les lectures des fichiers nommés comptées (chaque nom, même jamais lu)
function buildCounted(root: string, args: string[], names: string[]): { status: number, out: string, reads: Record<string, number> } {
  const file  = join(root, `lectures-${Date.now()}.txt`)
  const run   = spawnSync(process.execPath, ['--import', readCounter(file, names), MJS, 'build', '--root', root, ...args], { encoding: 'utf-8', env: { ...process.env, NO_COLOR: '1' } })
  const reads = Object.fromEntries(names.map(n => [n, 0]))
  for (const n of existsSync(file) ? readFileSync(file, 'utf-8').split('\n').filter(Boolean) : []) reads[n]++
  return { status: run.status ?? -1, out: `${run.stdout ?? ''}\n${run.stderr ?? ''}`, reads }
}

describe('mjs build : une lecture par source et par construction', function () {
  this.timeout(300_000)

  for (const prod of [false, true]) {
    it(`${prod ? 'production' : 'développement'} : à froid, une lecture par source ; avec le cache sans changement, une seule aussi (l'empreinte)`, function () {
      const root = project(`une-lecture-par-source${prod ? '-prod' : ''}`)
      const args = prod ? ['--prod', '--cache'] : ['--cache']
      for (const pass of ['à froid', 'repris du cache']) {
        const done = buildCounted(root, args, SOURCES)
        assert.equal(done.status, 0, `${pass} :\n${done.out}`)
        assert.deepEqual(Object.entries(done.reads).filter(([, n]) => n !== 1), [], `${pass} : lectures par source ${JSON.stringify(done.reads)}`)
      }
      // la sortie reprise est celle d'une construction complète
      const full = build(root, [...(prod ? ['--prod'] : []), '--output', join(root, 'complet'), '--manifest', join(root, 'complet/bundle.js')])
      assert.equal(full.status, 0, full.out)
      assert.deepEqual(gaps(join(root, 'public/modularjs'), join(root, 'complet')), [])
    })
  }
})
