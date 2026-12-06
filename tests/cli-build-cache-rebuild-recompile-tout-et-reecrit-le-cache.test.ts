// `mjs build --cache=rebuild` : le cache n'est pas lu, tout est recompilé, puis le cache est réécrit sous la clé de `--cache`. Le cas
// qui l'appelle : un partiel réécrit à même taille avec une date antérieure à l'écriture du cache (copie `rsync --times`, archive
// restaurée), que `--cache` ne relit pas ; après `--cache=rebuild`, la sortie est celle d'une construction complète, et la construction
// suivante avec `--cache` repart de ce nouvel état sans rien recompiler

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mjsTmp } from './helpers/tmp.js'
import { build, gaps, write } from './helpers/construction-cache.js'

const MJS    = fileURLToPath(new URL('../bin/mjs', import.meta.url))
const CONFIG = { sourceDir: 'app/modularjs', outputDir: 'public/modularjs', manifestPath: 'public/modularjs/bundle.js', urlPrefix: '/modularjs' }

// un partiel dont le texte tient en cinq lettres
function bloc(word: string): string {
  return `<p class="bloc">${word}</p>\n`
}

// un composant qui inclut le partiel ; un dossier node_modules (le cache s'y écrit)
function project(label: string, word: string): string {
  const root = mjsTmp(label)
  write(join(root, 'app/modularjs/accueil.mjs'), '<h1>accueil</h1>\n<@include bloc>\n')
  write(join(root, 'app/modularjs/_bloc.mjs'), bloc(word))
  write(join(root, 'mjs.config.json'), `${JSON.stringify(CONFIG, null, 2)}\n`)
  write(join(root, 'node_modules/.garde'), '')
  return root
}

// écarts entre la sortie et celle d'une construction complète des mêmes sources, faite à part et partie des mêmes noms courts
// (`.mangle-cache.json` de la sortie, comme sous `--cache=verify`) : en production, des noms donnés à partir d'autres sources diffèrent
function gapsToFull(root: string, env: string[]): string[] {
  const out   = join(root, 'public/modularjs')
  const full  = join(root, 'complet')
  const names = join(out, '.mangle-cache.json')
  rmSync(full, { recursive: true, force: true })
  mkdirSync(full, { recursive: true })
  if (existsSync(names)) copyFileSync(names, join(full, '.mangle-cache.json'))
  const run = build(root, [...env, '--output', full, '--manifest', join(full, 'bundle.js')])
  assert.equal(run.status, 0, run.out)
  return gaps(out, full)
}

describe('mjs build --cache=rebuild — tout recompilé, cache réécrit', function () {
  this.timeout(300_000)

  for (const prod of [false, true]) {
    it(`${prod ? 'production' : 'développement'} : un partiel réécrit à même taille et daté d'avant le cache est relu ; --cache repart ensuite de ce nouvel état`, function () {
      const env  = prod ? ['--prod'] : []
      const root = project(`cache-rebuild${prod ? '-prod' : ''}`, 'rouge')
      const src  = join(root, 'app/modularjs/_bloc.mjs')
      const past = new Date(Date.now() - 3_600_000)
      utimesSync(src, past, past)
      const first = build(root, [...env, '--cache'])
      assert.equal(first.status, 0, first.out)
      // copie qui garde les dates : d'autres octets, la même taille, la même date, antérieure à l'écriture du cache
      const size = statSync(src).size
      write(src, bloc('verte'))
      utimesSync(src, past, past)
      assert.equal(statSync(src).size, size)
      const stale = build(root, [...env, '--cache'])
      assert.equal(stale.status, 0, stale.out)
      assert.notDeepEqual(gapsToFull(root, env), [], 'précondition : --cache ne relit pas ce partiel (limite écrite, docs 32)')
      const rebuilt = build(root, [...env, '--cache=rebuild'])
      assert.equal(rebuilt.status, 0, rebuilt.out)
      assert.equal(rebuilt.reason, 'demandé par --cache=rebuild', rebuilt.out)
      assert.deepEqual(gapsToFull(root, env), [], "après --cache=rebuild : la sortie d'une construction complète")
      const next = build(root, [...env, '--cache'])
      assert.equal(next.status, 0, next.out)
      assert.equal(next.cold, 0, `--cache repart du cache réécrit, rien à recompiler\n${next.out}`)
      assert.deepEqual(gapsToFull(root, env), [], 'la construction suivante avec --cache garde le nouvel état')
    })
  }

  it("mjs check --cache=rebuild : l'option est ignorée avec l'avertissement de --cache", function () {
    const root = project('cache-rebuild-check', 'rouge')
    const run  = spawnSync(process.execPath, [MJS, 'check', '--root', root, '--cache=rebuild'], { encoding: 'utf-8', env: { ...process.env, NO_COLOR: '1' } })
    const out  = `${run.stdout ?? ''}\n${run.stderr ?? ''}`
    assert.equal(run.status, 0, out)
    assert.match(out, /--cache ignoré : l'option ne vaut que pour « mjs build » \(commande : « mjs check »\)/, out)
  })
})
