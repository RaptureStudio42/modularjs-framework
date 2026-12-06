// `mjs build --cache` : un tour en échec ne fait pas passer pour sûr ce que le cache lu ne pouvait pas servir. Une source datée après
// l'écriture du cache (horloge d'une autre machine, copie rsync --times) est relue ; réécrite à même taille et même date, puis un tour en
// échec, qui réécrit le cache et en avance la date : la construction suivante la relit encore et donne la sortie d'une construction complète

import assert from 'node:assert/strict'
import { unlinkSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { mjsTmp } from './helpers/tmp.js'
import { build, gaps, write } from './helpers/construction-cache.js'

const CONFIG = { sourceDir: 'app/modularjs', outputDir: 'public/modularjs', manifestPath: 'public/modularjs/bundle.js', urlPrefix: '/modularjs' }
const BROKEN = '<script>\n  x := ((\n</script>\n'
const pause  = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

describe('mjs build --cache : un tour en échec ne rend pas sûre une source datée après l\'écriture du cache', function () {
  this.timeout(300_000)

  it('six usages d\'un effet, puis cinq à même taille et même date : vus après le tour en échec, sortie d\'une construction complète', function () {
    const root  = mjsTmp('cache-echec-source-datee')
    const liste = join(root, 'app/modularjs/liste.mjs')
    const casse = join(root, 'app/modularjs/casse.mjs')
    write(join(root, 'app/modularjs/app.effects.mjs'), '<effects>\n  *titre = *scramble(40)\n</effects>\n')
    write(join(root, 'app/modularjs/accueil.mjs'), '<h1>accueil</h1>\n<mjs-liste></mjs-liste>\n')
    write(liste, '<p *titre>a</p>\n'.repeat(6))
    write(join(root, 'mjs.config.json'), `${JSON.stringify(CONFIG, null, 2)}\n`)
    write(join(root, 'node_modules/.garde'), '')
    // une date à venir : après l'écriture du cache de la première construction, avant le tour en échec
    const date = new Date(Date.now() + 20_000)
    utimesSync(liste, date, date)
    const first = build(root, ['--cache'])
    assert.equal(first.status, 0, first.out)
    // rsync --times : cinq usages (la table des alias en demande six), la même taille, la même date
    write(liste, '<p *titre>a</p>\n'.repeat(5) + '<p xtitre>a</p>\n')
    utimesSync(liste, date, date)
    while (Date.now() < date.getTime() + 1500) pause(200)
    write(casse, BROKEN)
    assert.notEqual(build(root, ['--cache']).status, 0)
    unlinkSync(casse)
    const again = build(root, ['--cache'])
    assert.equal(again.status, 0, again.out)
    const full = build(root, ['--output', join(root, 'complet'), '--manifest', join(root, 'complet/bundle.js')])
    assert.equal(full.status, 0, full.out)
    assert.deepEqual(gaps(join(root, 'public/modularjs'), join(root, 'complet')), [])
  })
})
