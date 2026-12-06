// Une écriture de l'état dans une fonction confiée à la prop d'un composant (`<@pick-list onPick={ (v) -> $n = v }>`), à `:emit`
// (`:emit.pick={ -> $n = 7 }`), ou rangée par un `{const}` du rendu puis passée à une prop ou à une attache, redessine, comme dans un
// gestionnaire : `µ._set`, en développement comme en production. Ce qu'une fonction de l'attache, de la prop ou de `:emit` écrit par
// un `=` simple n'est pas une lecture : l'expression ne suit pas cette variable, et la fabrique de l'attache qui l'écrit pendant sa pose
// ne se rejoue pas sur sa propre écriture (autant de poses qu'avec une fonction du `<script>`) ; `$n++` lit `$n`, il reste suivi. Une
// fabrique qui écrit pendant chaque pose une valeur neuve d'une variable qu'elle lit (`$n++`) boucle : le détecteur de boucle coupe le
// composant, la page reste vivante

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Window } from 'happy-dom'
import { transpile } from '../src/transpiler/index.js'
import { Bundler, terminateSharedWorkerPool } from '../src/bundler/index.js'
import { stripEsm } from '../src/server/renderToString.js'
import { mjsTmp } from './helpers/tmp.js'

const SCRIPT = "<script>\n$open = true\n$n = 0\n$rows = ['a']\n</script>\n"
const MODES  = { dev: { typesText: true, devWarnings: true }, prod: { typesText: false, devWarnings: false } }

async function compiler(gabarit: string, mode: string): Promise<string> {
  const r: any = await transpile(SCRIPT + gabarit + '\n', { moduleName: 'parent', ...(MODES as any)[mode] } as any)
  return String(r.output)
}

// les lignes de la sortie qui portent `marque`
function lignes(code: string, marque: string): string[] {
  const vues = code.split('\n').filter((l) => l.includes(marque))
  assert.ok(vues.length > 0, `${marque} introuvable dans la sortie`)
  return vues
}

// les variables que suivent les effets du composant
function suivies(code: string): string {
  return code.match(/_mjs_effectsByVar = (\{[^\n]*\});/)?.[1] ?? '{}'
}

describe('fonction confiée à une prop, à :emit ou rangée par un {const} : son écriture passe par µ._set, sa cible n\'est pas suivie', function () {
  this.timeout(60000)

  for (const mode of ['dev', 'prod']) {
    it(`${mode}, prop d'un composant`, async () => {
      const code = await compiler('<@pick-list onPick={ (v) -> $n = v }></@pick-list>', mode)
      const vues = lignes(code, "'onPick'")
      assert.ok(vues.some((l) => l.includes("µ._set(_mjsThis, 'n', ")), vues.join('\n'))
      assert.ok(!vues.some((l) => l.includes('$.n =')), vues.join('\n'))
      assert.ok(!suivies(code).includes('"n"'), `la prop ne suit pas ce que sa fonction écrit : ${suivies(code)}`)
    })

    it(`${mode}, :emit`, async () => {
      const code = await compiler('<div :emit.pick={ -> $n = 7 }>x</div>', mode)
      const vues = lignes(code, "_mjs_emit('pick'")
      assert.ok(vues.every((l) => l.includes("µ._set(_mjsThis, 'n', ")), vues.join('\n'))
      assert.ok(!vues.some((l) => l.includes('$.n =')), vues.join('\n'))
      assert.ok(!suivies(code).includes('"n"'), `:emit ne suit pas ce que sa fonction écrit : ${suivies(code)}`)
    })

    it(`${mode}, {const} du rendu passé à une prop ou à une attache`, async () => {
      const prop = lignes(await compiler('{for r in $rows}{const f = (x) -> $n = x}<@pick-list onPick={f}></@pick-list>{end}', mode), 'const f = ')
      assert.ok(prop.every((l) => l.includes("µ._set(_mjsThis, 'n', ") && !l.includes('$.n =')), prop.join('\n'))
      const attache = lignes(await compiler('{for r in $rows}{const g = -> $open = false}<div :attach.once={ µLayer.hold(_node, g) }></div>{end}', mode), 'const g = ')
      assert.ok(attache.every((l) => l.includes("µ._set(_mjsThis, 'open', ") && !l.includes('$.open =')), attache.join('\n'))
    })

    it(`${mode}, attache : la cible d'un = simple dans sa fonction n'est pas suivie, $n++ l'est`, async () => {
      const ecrit = await compiler('<div :attach={ µLayer.hold(_node, () -> $open = false) }></div>', mode)
      assert.ok(!suivies(ecrit).includes('"open"'), suivies(ecrit))
      const lit = await compiler('<div :attach={ µLayer.hold(_node, () -> $n++) }></div>', mode)
      assert.ok(suivies(lit).includes('"n"'), suivies(lit))
    })
  }
})

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function attendre(cond: () => boolean, ms = 3000) {
  const fin = Date.now() + ms
  while (!cond() && Date.now() < fin) await pause(10)
}

const FICHIERS: Record<string, string> = {
  'pick-list.mjs': '<script>\n$onPick = null\n</script>\n<button class="pick" @click={ $onPick(3) }>p</button>\n',
  'parent-prop.mjs': '<script>\n$n = 0\n</script>\n<@pick-list onPick={ (v) -> $n = v }></@pick-list>\n<p class="n">{$n}</p>\n',
  'parent-const.mjs': "<script>\n$n = 0\n$rows = ['a']\n</script>\n{for r in $rows}{const f = (x) -> $n = x}<@pick-list onPick={f}></@pick-list>{end}\n<p class=\"n\">{$n}</p>\n",
  'emetteur.mjs': '<script>\n$n = 0\n</script>\n<div class="e" :emit.pick={ -> $n = 7 }>{$n}</div>\n',
  // le gestionnaire garde la fonction sans la rendre : une fonction rendue par un gestionnaire serait appelée
  'parent-emit.mjs': '<@emetteur @pick={ globalThis.__f = e.data; null }></@emetteur>\n',
  'sur-place.mjs': '<script>\n$w = 0\n</script>\n<div class="box" :attach={ (el) -> globalThis.__surPlace = (globalThis.__surPlace or 0) + 1; $w = 5 }>{$w}</div>\n',
  'du-script.mjs': '<script>\n$w = 0\nmesurer = (node) ->\n  globalThis.__duScript = (globalThis.__duScript or 0) + 1\n  $w = 5\n  null\n</script>\n<div class="box" :attach={ mesurer(_node) }>{$w}</div>\n',
  'boucle.mjs': '<script>\n$n = 0\n</script>\n<div class="box" :attach={ (el) -> globalThis.__boucle = (globalThis.__boucle or 0) + 1; $n++ }>{$n}</div>\n',
  'vivant.mjs': '<script>\n$k = 1\n</script>\n<p class="k">{$k}</p>\n'
}

async function construire(mode: string): Promise<string> {
  const root   = mjsTmp(`fonction-confiee-${mode}`)
  const srcDir = join(root, 'src')
  const outDir = join(root, 'out')
  mkdirSync(srcDir, { recursive: true })
  for (const [nom, source] of Object.entries(FICHIERS)) writeFileSync(join(srcDir, nom), source)
  const bundler = new Bundler({ sourceDir: srcDir, outputDir: outDir, manifestPath: join(root, 'bundle.js'), env: mode as 'dev' | 'prod', minify: false })
  const stats   = await bundler.compile()
  await bundler.close()
  assert.equal(stats.errors.length, 0, stats.errors.map((e: any) => e.message).join('\n'))
  const files = readdirSync(outDir).filter((f) => f.endsWith('.js'))
  const rang  = (f: string) => f.startsWith('mjs_core') ? 0 : f.startsWith('mjs_') ? 1 : 2
  return [...files].sort((a, b) => rang(a) - rang(b)).map((f) => stripEsm(readFileSync(join(outDir, f), 'utf-8'))).join('\n')
}

describe('fonction confiée : le parent ou le composant qui émet se redessine, l\'attache ne se rejoue pas sur sa propre écriture (DOM simulé)', function () {
  this.timeout(120000)

  after(async () => {
    await terminateSharedWorkerPool()
  })

  for (const mode of ['dev', 'prod']) {
    it(`${mode} : prop, {const} passé à une prop, :emit, poses de la fabrique, boucle coupée`, async () => {
      const code   = await construire(mode)
      const window: any = new Window({ url: 'http://localhost/' })
      const avis: string[] = []
      window.console.warn = (...a: any[]) => avis.push(a.join(' '))
      const ombre = (sel: string) => window.document.querySelector(sel)?._shadow
      try {
        window.eval(`${code}\nglobalThis.µ = µ;`)
        for (const nom of ['parent-prop', 'parent-const']) {
          window.document.body.innerHTML = `<mjs-${nom}></mjs-${nom}>`
          await attendre(() => ombre(`mjs-${nom}`)?.querySelector('mjs-pick-list')?._shadow?.querySelector('.pick') != null && ombre(`mjs-${nom}`).querySelector('.n')?.textContent === '0')
          assert.equal(ombre(`mjs-${nom}`).querySelector('.n').textContent, '0', `${nom} : état de départ`)
          ombre(`mjs-${nom}`).querySelector('mjs-pick-list')._shadow.querySelector('.pick').click()
          await attendre(() => ombre(`mjs-${nom}`).querySelector('.n').textContent === '3')
          assert.equal(ombre(`mjs-${nom}`).querySelector('.n').textContent, '3', `${nom} : l'enfant appelle onPick(3), le parent se redessine`)
        }
        window.__f = null
        window.document.body.innerHTML = '<mjs-parent-emit></mjs-parent-emit>'
        const texte = () => ombre('mjs-parent-emit')?.querySelector('mjs-emetteur')?._shadow?.querySelector('.e')?.textContent
        await attendre(() => texte() === '0' && typeof window.__f === 'function')
        assert.equal(texte(), '0', ':emit : état de départ')
        window.__f()
        await attendre(() => texte() === '7')
        assert.equal(texte(), '7', ':emit : la fonction émise écrit $n, le composant qui émet se redessine')
        window.document.body.innerHTML = '<mjs-sur-place></mjs-sur-place><mjs-du-script></mjs-du-script>'
        await attendre(() => ombre('mjs-sur-place')?.querySelector('.box')?.textContent === '5' && ombre('mjs-du-script')?.querySelector('.box')?.textContent === '5')
        await pause(300)
        assert.equal(ombre('mjs-sur-place').querySelector('.box').textContent, '5', 'fabrique sur place : écriture vue')
        assert.equal(window.__surPlace, window.__duScript, `poses de la fabrique sur place (${window.__surPlace}) = poses de la fonction du <script> (${window.__duScript})`)
        const avant = avis.length
        window.document.body.innerHTML = '<mjs-boucle></mjs-boucle><mjs-vivant></mjs-vivant>'
        await attendre(() => avis.slice(avant).some((a) => /Boucle réactive|elLoop/.test(a)), 20000)
        assert.ok(window.__boucle > 10000 && window.__boucle < 100000, `boucle coupée par le détecteur : ${window.__boucle} poses`)
        if (mode === 'dev') assert.ok(avis.slice(avant).some((a) => a.includes('Boucle réactive détectée sur <mjs-boucle>')), avis.slice(avant).join('\n'))
        await attendre(() => ombre('mjs-vivant')?.querySelector('.k')?.textContent === '1')
        assert.equal(ombre('mjs-vivant').querySelector('.k').textContent, '1', 'la page reste vivante')
      }
      finally {
        window.close()
      }
    })
  }
})
