// `mjs build` : les sources du projet se parcourent une fois par construction — chaque liste (composants, modules de script, classes,
// fichiers lus par le doute sur les balises du cœur) se tire du même parcours. Un composant ajouté entre deux tours du même Bundler (la
// boucle de `mjs dev`) est compilé au tour suivant. Les parcours sont comptés dans le processus de `mjs` par un module chargé d'avance
// (`--import`) : chaque lecture du sous-dossier `pied` ajoute une ligne à un fichier ; un parcours complet y descend, la garde de `mjs build`
// qui cherche un premier composant avant la construction s'arrête à la racine

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mjsTmp } from './helpers/tmp.js'
import { write } from './helpers/construction-cache.js'
import { Bundler, terminateSharedWorkerPool } from '../src/bundler/index.js'

const MJS    = fileURLToPath(new URL('../bin/mjs', import.meta.url))
const CONFIG = { sourceDir: 'app/modularjs', outputDir: 'public/modularjs', manifestPath: 'public/modularjs/bundle.js', urlPrefix: '/modularjs' }

// trois composants dont un dans un sous-dossier, un module de script, un dossier node_modules (le cache s'y écrit)
function project(label: string): string {
  const root = mjsTmp(label)
  write(join(root, 'app/modularjs/accueil.mjs'), '<script>\n$titre = \'accueil\'\n</script>\n<h1>{$titre}</h1>\n<mjs-carte></mjs-carte>\n')
  write(join(root, 'app/modularjs/carte.mjs'), '<p class="carte">carte</p>\n')
  write(join(root, 'app/modularjs/pied/pied.mjs'), '<p class="pied">pied</p>\n')
  write(join(root, 'app/modularjs/outils.civet'), 'export double := (n: number) => n * 2\n')
  write(join(root, 'mjs.config.json'), `${JSON.stringify(CONFIG, null, 2)}\n`)
  write(join(root, 'node_modules/.garde'), '')
  return root
}

// module chargé avant la commande : chaque `readdirSync` du sous-dossier `pied` des sources (et de lui seul) ajoute une ligne à `file`
function walkCounter(file: string): string {
  const source = [
    'import fs from \'node:fs\'',
    'import { syncBuiltinESMExports } from \'node:module\'',
    'const original = fs.readdirSync',
    `fs.readdirSync = function (path, ...rest) { if (/[\\\\/]app[\\\\/]modularjs[\\\\/]pied[\\\\/]?$/.test(String(path))) fs.appendFileSync(${JSON.stringify(file)}, 'parcours\\n'); return original.call(this, path, ...rest) }`,
    'syncBuiltinESMExports()',
  ].join('\n')
  return 'data:text/javascript,' + encodeURIComponent(source)
}

// une construction, les parcours du dossier des sources comptés
function buildCounted(root: string, args: string[]): { status: number, out: string, walks: number } {
  const file = join(root, `parcours-${Date.now()}.txt`)
  const run  = spawnSync(process.execPath, ['--import', walkCounter(file), MJS, 'build', '--root', root, ...args], { encoding: 'utf-8', env: { ...process.env, NO_COLOR: '1' } })
  return { status: run.status ?? -1, out: `${run.stdout ?? ''}\n${run.stderr ?? ''}`, walks: existsSync(file) ? readFileSync(file, 'utf-8').split('\n').filter(Boolean).length : 0 }
}

describe('mjs build : un seul parcours des sources par construction', function () {
  this.timeout(300_000)
  after(async () => { await terminateSharedWorkerPool() })

  it('à froid, puis avec le cache sans changement : le dossier des sources se parcourt une fois', function () {
    const root = project('un-parcours-des-sources')
    for (const [pass, args] of [['à froid', ['--cache']], ['repris du cache', ['--cache']], ['production', ['--prod']]] as const) {
      const done = buildCounted(root, [...args])
      assert.equal(done.status, 0, `${pass} :\n${done.out}`)
      assert.equal(done.walks, 1, `${pass} : ${done.walks} parcours du dossier des sources`)
    }
  })

  it('un composant ajouté entre deux tours du même Bundler est compilé au tour suivant', async function () {
    const root = project('un-parcours-deux-tours')
    const src  = join(root, 'app/modularjs')
    const out  = join(root, 'public/modularjs')
    const b: any = new Bundler({ sourceDir: src, outputDir: out, manifestPath: join(out, 'bundle.js'), urlPrefix: '/modularjs' })
    try {
      assert.deepEqual((await b.compile()).errors.map((e: Error) => e.message), [])
      assert.doesNotMatch(readFileSync(join(out, 'bundle.js'), 'utf-8'), /zebrine/)
      write(join(src, 'pied/zebrine.mjs'), '<p class="zebrine">zebrine</p>\n')
      assert.deepEqual((await b.compile()).errors.map((e: Error) => e.message), [])
      assert.match(readFileSync(join(out, 'bundle.js'), 'utf-8'), /zebrine/)
    }
    finally {
      await b.close()
    }
  })
})
