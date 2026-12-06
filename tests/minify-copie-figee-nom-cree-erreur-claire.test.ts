// une minification qui reçoit une copie figée du cache des noms courts (ses noms fixés d'avance) ne crée aucun nom : esbuild en
// créerait un → erreur claire qui nomme le fichier et la propriété ; ni la copie ni le cache d'où elle vient ne changent

import assert from 'node:assert/strict'
import { frozenMangleCache, minifyJs } from '../src/bundler/minify.js'

describe('bundler/minify — copie figée du cache des noms courts', function () {
  it('chaque propriété déjà nommée : minifiée avec les noms du cache, rien ajouté à la copie', async function () {
    const live   = { _mjs_foo: 'a' } as Record<string, string | false>
    const frozen = frozenMangleCache(live)
    const out    = await minifyJs('const o = {}; o._mjs_foo = 1; console.log(o._mjs_foo);', { force: true, mangleCache: frozen, filename: 'a.js' })
    assert.ok(out.code.includes('o.a') && !out.code.includes('_mjs_foo'), out.code)
    assert.deepEqual(frozen, { _mjs_foo: 'a' })
  })

  it('une propriété sans nom court : erreur claire qui la nomme, la copie et le cache d\'origine inchangés', async function () {
    const live   = { _mjs_foo: 'a' } as Record<string, string | false>
    const frozen = frozenMangleCache(live)
    await assert.rejects(minifyJs('const o = {}; o._mjs_bar = 1; console.log(o._mjs_foo, o._mjs_bar);', { force: true, mangleCache: frozen, filename: 'b.js' }), /b\.js.*_mjs_bar/)
    assert.deepEqual(frozen, { _mjs_foo: 'a' })
    assert.deepEqual(live, { _mjs_foo: 'a' })
  })
})
