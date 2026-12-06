// `mjs build --cache` : une dépendance (l'image qu'écrit µasset, un partiel inclus) dont la date et la taille n'ont pas bougé depuis
// l'écriture du cache n'est ni relue ni repassée à l'empreinte : l'empreinte gardée dans le cache sert. Une date qui ne précède pas
// l'écriture du cache relit le fichier : réécrit à même taille et même date (rsync --times), il est vu. Une image changée et un composant
// ajouté entre deux constructions donnent la sortie d'une construction complète. Les lectures sont comptées dans le processus de `mjs`
// par un module chargé d'avance (`--import`)

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mjsTmp } from './helpers/tmp.js'
import { PNG, build, gaps, write } from './helpers/construction-cache.js'

const MJS    = fileURLToPath(new URL('../bin/mjs', import.meta.url))
const CONFIG = { sourceDir: 'app/modularjs', outputDir: 'public/modularjs', manifestPath: 'public/modularjs/bundle.js', urlPrefix: '/modularjs' }
const DEPS   = ['/app/modularjs/point.png', '/app/modularjs/_bloc.mjs']

// un composant qui inclut un partiel et en pose un autre, qui publie une image ; un dossier node_modules (le cache s'y écrit)
function project(label: string): string {
  const root = mjsTmp(label)
  write(join(root, 'app/modularjs/accueil.mjs'), '<script>\n$titre = \'accueil\'\n</script>\n<h1>{$titre}</h1>\n<@include bloc>\n<mjs-photo></mjs-photo>\n')
  write(join(root, 'app/modularjs/_bloc.mjs'), '<p class="bloc">bloc</p>\n')
  write(join(root, 'app/modularjs/photo.mjs'), '<img src="µasset(\'point.png\')" alt="point">\n')
  write(join(root, 'app/modularjs/point.png'), PNG)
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

// la sortie avec le cache contre celle d'une construction complète des mêmes sources, à part
function sameAsFull(root: string, args: string[]): void {
  const full = build(root, [...args, '--output', join(root, 'complet'), '--manifest', join(root, 'complet/bundle.js')])
  assert.equal(full.status, 0, full.out)
  assert.deepEqual(gaps(join(root, 'public/modularjs'), join(root, 'complet')), [])
}

describe('mjs build --cache : dépendances reprises par leur date et leur taille', function () {
  this.timeout(300_000)

  for (const prod of [false, true]) {
    it(`${prod ? 'production' : 'développement'} : sans changement, ni l'image ni le partiel ne sont relus`, function () {
      const root = project(`dependance-date-taille${prod ? '-prod' : ''}`)
      const args = prod ? ['--prod', '--cache'] : ['--cache']
      const cold = buildCounted(root, args, DEPS)
      assert.equal(cold.status, 0, cold.out)
      const again = buildCounted(root, args, DEPS)
      assert.equal(again.status, 0, again.out)
      assert.match(again.out, /^cache : \d+ fichiers repris, 0 recompilé$/m, again.out)
      assert.deepEqual(again.reads, { [DEPS[0]]: 0, [DEPS[1]]: 0 }, `lectures des dépendances : ${JSON.stringify(again.reads)}`)
      sameAsFull(root, prod ? ['--prod'] : [])
    })
  }

  it('image réécrite à même taille et même date, date qui ne précède pas l\'écriture du cache : relue, sortie d\'une construction complète', function () {
    const root   = project('dependance-meme-date-relue')
    const png    = join(root, 'app/modularjs/point.png')
    const future = new Date(Date.now() + 3_600_000)
    write(png, Buffer.concat([PNG, Buffer.from('aaaa')]))
    utimesSync(png, future, future)
    const first = build(root, ['--cache'])
    assert.equal(first.status, 0, first.out)
    const before = statSync(png, { bigint: true })
    // rsync --times : d'autres octets, la même taille, la même date
    write(png, Buffer.concat([PNG, Buffer.from('bbbb')]))
    utimesSync(png, future, future)
    const after = statSync(png, { bigint: true })
    assert.equal(after.size, before.size)
    assert.equal(after.mtimeNs, before.mtimeNs)
    const again = build(root, ['--cache'])
    assert.equal(again.status, 0, again.out)
    assert.match(again.out, /^cache : \d+ fichiers? repris, [1-9]\d* recompilés?$/m, again.out)
    sameAsFull(root, [])
  })

  it('une image changée, puis un composant ajouté qui la publie : sortie d\'une construction complète', function () {
    const root = project('dependance-image-changee')
    assert.equal(build(root, ['--cache']).status, 0)
    write(join(root, 'app/modularjs/point.png'), Buffer.concat([PNG, Buffer.from('autre image')]))
    const changed = build(root, ['--cache'])
    assert.equal(changed.status, 0, changed.out)
    sameAsFull(root, [])
    write(join(root, 'app/modularjs/sous/vignette.mjs'), '<img class="vignette" src="µasset(\'point.png\')" alt="">\n')
    const added = build(root, ['--cache'])
    assert.equal(added.status, 0, added.out)
    sameAsFull(root, [])
  })
})
