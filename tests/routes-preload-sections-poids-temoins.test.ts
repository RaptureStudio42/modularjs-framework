// Le poids des sections préchargées au repos : une appli à table de routes qui traduit sans section — ou à sections sous
// `routes.preload` "off" — ne porte rien de ce préchargement, ni la table du manifeste (`µ._pageSections`) ni son code au cœur, en
// production comme en développement (le cœur reste celui d'avant, à l'octet : le bloc est retiré). Témoin : une appli à sections sous
// "idle" porte les deux, sans quoi les deux premières assertions ne prouveraient rien

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { mjsTmp } from './helpers/tmp.js'
import { Bundler, terminateSharedWorkerPool } from '../src/bundler/index.js'
import { findConfig, resolveBundlerOpts } from '../src/bundler/config.js'

type Env = 'dev' | 'prod'

async function construire(env: Env, sections: boolean, preload: 'idle' | 'off') {
  const root = mjsTmp('sections-repos-poids-' + env)
  const src  = join(root, 'src')
  const out  = join(root, 'out')
  mkdirSync(join(src, 'i18n', 'fr'), { recursive: true })
  writeFileSync(join(src, 'i18n', 'fr.yml'), 'titre: Titre\n')
  writeFileSync(join(src, 'shell.page.mjs'), '<routes target="root">\n  /   page-a\n  /b  page-b\n</routes>\n\n<nav><a href="#/b">B</a></nav>\n<@view root>\n')
  for (const p of ['pagea', 'pageb']) {
    if (sections) writeFileSync(join(src, 'i18n', 'fr', p + '.yml'), 'titre: ' + p + '\n')
    writeFileSync(join(src, p.replace('page', 'page-') + '.mjs'), (sections ? "@i18n '" + p + "'\n" : '') + "<p>{µt('titre')}</p>\n")
  }
  writeFileSync(join(root, 'mjs.config.json'), JSON.stringify({ sourceDir: 'src', outputDir: 'out', manifestPath: 'out/bundle.js', urlPrefix: '/out', i18n: { default: 'fr' }, routes: { preload } }))
  const found   = findConfig(root)!
  const bundler = new Bundler({ ...resolveBundlerOpts(found.config, found.configDir), env, js: 'split' } as any)
  const stats   = await bundler.compile()
  await bundler.close()
  assert.deepEqual(stats.errors.map((e: any) => String(e.message ?? e)), [], 'aucune erreur de construction')
  const noms = readdirSync(out).map(String)
  const core = noms.find((n) => /^mjs_core.*\.js$/.test(n))
  assert.ok(core, 'le cœur est écrit : ' + noms.join(', '))
  return { core: readFileSync(join(out, core!), 'utf-8'), manifeste: readFileSync(join(out, 'bundle.js'), 'utf-8') }
}

describe('Sections préchargées au repos — ce qu\'une appli sans elles ne paie pas', function () {
  this.timeout(120000)

  after(async function () {
    await terminateSharedWorkerPool()
  })

  for (const env of ['prod', 'dev'] as Env[]) {
    it(env + ' : table de routes, traductions sans section : ni table au manifeste, ni code au cœur', async function () {
      const b = await construire(env, false, 'idle')
      assert.ok(!b.manifeste.includes('_pageSections'), 'manifeste sans table')
      assert.ok(!b.core.includes('_pageSections') && !b.core.includes('i18nPreload'), 'cœur sans le bloc')
    })

    it(env + ' : sections sous routes.preload "off" : ni table au manifeste, ni code au cœur', async function () {
      const b = await construire(env, true, 'off')
      assert.ok(!b.manifeste.includes('_pageSections'), 'manifeste sans table')
      assert.ok(!b.core.includes('_pageSections') && !b.core.includes('i18nPreload'), 'cœur sans le bloc')
    })

    it(env + ' : témoin, sections sous "idle" : la table au manifeste et le code au cœur', async function () {
      const b = await construire(env, true, 'idle')
      // les deux pages de la table : la construction ne sait pas laquelle s'affichera la première, le cœur saute celle qui est déjà là
      assert.match(b.manifeste, /_pageSections\s*=\s*\{"page-a":\["pagea"\],"page-b":\["pageb"\]\}/, 'la table des pages préchargées au repos : ' + (b.manifeste.match(/.{0,40}_pageSections.{0,120}/)?.[0] ?? 'absente'))
      assert.ok(b.core.includes('_pageSections'), 'le code au cœur')
    })
  }
})
