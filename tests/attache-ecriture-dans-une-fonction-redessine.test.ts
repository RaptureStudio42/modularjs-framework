// Une écriture de l'état dans une fonction que confie une attache (`:attach={ µLayer.hold(_node, () => $open = false) }`, la
// fenêtre que ferme un fond cliquable) redessine, comme la même écriture dans un gestionnaire : `$x = …`, `$x op= …`, `$x++` passent
// par `µ._set`, l'écriture profonde (`$o.k = …`) et celle du magasin (`$$x = …`) par leurs aides, que la fonction soit une flèche, une
// `function` ou la fabrique de l'attache, avec `.once` comme sans modificateur, en développement comme en production. Une écriture
// faite par l'attache elle-même pendant sa pose, hors de toute fonction (`:attach={ $x = 1 }`), reste telle qu'écrite. À l'exécution :
// la fenêtre ouverte par `$open = true` se ferme quand la fonction confiée par l'attache est appelée, dans un `{if}`, à la racine et
// dans une ligne de `{for}`

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Window } from 'happy-dom'
import { transpile } from '../src/transpiler/index.js'
import { Bundler, terminateSharedWorkerPool } from '../src/bundler/index.js'
import { stripEsm } from '../src/server/renderToString.js'
import { mjsTmp } from './helpers/tmp.js'
import { assertAbsent } from './helpers/dom-assert.js'

const SCRIPT = '<script>\n$open = true\n$n = 0\n$o = { k: 0 }\n$$s = 0\n</script>\n'
const MODES  = { dev: { typesText: true, devWarnings: true }, prod: { typesText: false, devWarnings: false } }

async function compiler(gabarit: string, mode: string): Promise<string> {
  const r: any = await transpile(SCRIPT + gabarit + '\n', { moduleName: 'fenetre', ...(MODES as any)[mode] } as any)
  return String(r.output)
}

// ce que l'attache exécute à chaque passage, entre `try {` et `} finally`
function passages(code: string): string[] {
  return [...code.matchAll(/µ\._mjs_attPass = _node; try \{ (.*?) \} finally \{ µ\._mjs_attPass/g)].map((m) => m[1])
}

// l'appel `µLayer.hold(_node, …)` d'un gestionnaire de clic, tel que la sortie l'écrit
function gestionnaire(code: string): string {
  const ligne = code.split('\n').find((l) => l.trim().startsWith('return µ.Layer.hold('))
  assert.ok(ligne, 'gestionnaire introuvable dans la sortie')
  return ligne.trim().slice('return '.length)
}

// `brut` : l'écriture telle qu'écrite, qui ne prévient rien ; `clic` : la même fonction dans un gestionnaire s'écrit à l'identique
const FORMES = [
  { nom: '$x = …', f: '() => $open = false', attendu: "µ._set(_mjsThis, 'open', ", brut: '$.open =', clic: true },
  { nom: '$x op= …', f: '() => $n += 2', attendu: "µ._set(_mjsThis, 'n', ", brut: '$.n +=', clic: true },
  { nom: '$x++', f: '() => $n++', attendu: "µ._set(_mjsThis, 'n', ", brut: '$.n++', clic: true },
  { nom: 'écriture profonde $o.k = …', f: '() => $o.k = 1', attendu: 'µ._mjs_deepSet(_mjsThis, ["o", "k"], 1)', brut: '$.o.k =', clic: true },
  { nom: 'magasin $$x = …', f: '() => $$s = 1', attendu: 'µ._storeSet("s", ', brut: 'µ.store.s =', clic: true },
  { nom: 'flèche de Civet', f: '() -> $open = false', attendu: "µ._set(_mjsThis, 'open', ", brut: '$.open =', clic: false },
  { nom: 'function', f: 'function () { $n = 3 }', attendu: "µ._set(_mjsThis, 'n', 3)", brut: '$.n = 3', clic: false },
  { nom: 'méthode d\'un objet', f: '{ close() { $open = false } }', attendu: "µ._set(_mjsThis, 'open', false)", brut: '$.open =', clic: false }
]

describe('attache : une écriture dans une fonction qu\'elle confie passe par la même réécriture qu\'un gestionnaire', function () {
  this.timeout(60000)

  for (const mode of ['dev', 'prod']) {
    for (const mod of ['.once', '']) {
      for (const forme of FORMES) {
        it(`${mode}, :attach${mod}, ${forme.nom}`, async () => {
          const code = await compiler(`<div :attach${mod}={ µLayer.hold(_node, ${forme.f}) }></div>`, mode)
          const vus  = passages(code)
          assert.ok(vus.length > 0, 'attache introuvable dans la sortie')
          for (const p of vus) {
            assert.ok(p.includes(forme.attendu), `réécrite (${forme.attendu}) : ${p}`)
            assert.ok(!p.includes(forme.brut), `plus rien de brut (${forme.brut}) : ${p}`)
          }
          if (!forme.clic) return
          const clic = gestionnaire(await compiler(`<button @click={ µLayer.hold(_node, ${forme.f}) }>x</button>`, mode))
          for (const p of vus) assert.equal(p.replace(/^_mjs_clean = /, '').replace(/;$/, ''), clic, 'même écriture que le gestionnaire')
        })
      }
    }

    it(`${mode}, la fabrique (\`(el) -> $n = …\`) et son nettoyage : leurs écritures passent par \`µ._set\``, async () => {
      for (const p of passages(await compiler('<div :attach={ (el) -> $n = el.offsetWidth }></div>', mode))) {
        assert.ok(p.includes("µ._set(_mjsThis, 'n', "), p)
        assert.ok(!p.includes('$.n ='), p)
      }
      for (const p of passages(await compiler('<div :attach={ (el) -> -> $open = false }></div>', mode))) {
        assert.ok(p.includes("µ._set(_mjsThis, 'open', "), p)
        assert.ok(!p.includes('$.open ='), p)
      }
    })

    it(`${mode}, une écriture faite pendant la pose, hors de toute fonction, reste telle qu'écrite`, async () => {
      const vus = passages(await compiler('<div :attach={ $n = 1 }></div>', mode))
      assert.ok(vus.length > 0, 'attache introuvable dans la sortie')
      for (const p of vus) {
        assert.ok(p.includes('const _mjs_setup = $.n = 1;'), p)
        assert.ok(!p.includes('_set(_mjsThis'), p)
      }
    })
  }
})

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function attendre(cond: () => boolean, ms = 3000) {
  const fin = Date.now() + ms
  while (!cond() && Date.now() < fin) await pause(10)
}

// `hold` garde la fonction confiée par l'attache, comme `µLayer.hold` la garde pour le clic sur le fond
const HOLD = 'hold = (node, close) ->\n  globalThis.__close = close\n  null\n'
const FICHIERS: Record<string, string> = {
  'fenetre-une-fois.mjs': `<script>\n$open = true\n${HOLD}</script>\n{if $open}<div class="window" :attach.once={ hold(_node, () => $open = false) }>F</div>{end}\n<p class="state">{$open}</p>\n`,
  'fenetre-suivie.mjs': `<script>\n$open = true\n${HOLD}</script>\n{if $open}<div class="window" :attach={ hold(_node, () -> $open = false) }>F</div>{end}\n<p class="state">{$open}</p>\n`,
  'fenetre-racine.mjs': `<script>\n$open = true\n${HOLD}</script>\n<div class="backdrop" :attach.once={ hold(_node, () => $open = false) }></div>\n<p class="state">{$open}</p>\n`,
  'fenetre-ligne.mjs': `<script>\n$rows = ['a', 'b']\n$picked = ''\n${HOLD}</script>\n{for r in $rows}<div class="row" :attach.once={ hold(_node, () => $picked = r) }>{r}</div>{end}\n<p class="picked">{$picked}</p>\n`
}

async function construire(mode: string): Promise<string> {
  const root   = mjsTmp(`attache-ecrit-${mode}`)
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

describe('attache : la fenêtre ouverte par $open = true se ferme quand la fonction confiée est appelée (DOM simulé)', function () {
  this.timeout(120000)

  after(async () => {
    await terminateSharedWorkerPool()
  })

  for (const mode of ['dev', 'prod']) {
    it(`${mode} : dans un {if} (.once et suivie), à la racine, dans une ligne de {for}`, async () => {
      const code = await construire(mode)
      assert.equal(code.includes('µ._mjs_attachNotFn?.('), mode === 'dev', 'construction du mode demandé')
      const window: any = new Window({ url: 'http://localhost/' })
      try {
        window.eval(`${code}\nglobalThis.µ = µ;`)
        for (const nom of ['fenetre-une-fois', 'fenetre-suivie']) {
          window.__close = null
          window.document.body.innerHTML = `<mjs-${nom}></mjs-${nom}>`
          const c = window.document.querySelector(`mjs-${nom}`)
          await attendre(() => c._shadow?.querySelector('.window') != null && typeof window.__close === 'function')
          assert.ok(c._shadow.querySelector('.window'), `${nom} : fenêtre ouverte`)
          window.__close()
          await attendre(() => c._shadow.querySelector('.window') == null)
          assertAbsent(c._shadow.querySelector('.window'), `${nom} : fenêtre fermée par la fonction de l'attache`)
          assert.equal(c._shadow.querySelector('.state').textContent, 'false', `${nom} : état affiché`)
        }
        window.__close = null
        window.document.body.innerHTML = '<mjs-fenetre-racine></mjs-fenetre-racine>'
        const r = window.document.querySelector('mjs-fenetre-racine')
        await attendre(() => r._shadow?.querySelector('.state')?.textContent === 'true' && typeof window.__close === 'function')
        window.__close()
        await attendre(() => r._shadow.querySelector('.state').textContent === 'false')
        assert.equal(r._shadow.querySelector('.state').textContent, 'false', 'racine : état redessiné')
        window.__close = null
        window.document.body.innerHTML = '<mjs-fenetre-ligne></mjs-fenetre-ligne>'
        const l = window.document.querySelector('mjs-fenetre-ligne')
        await attendre(() => l._shadow?.querySelectorAll('.row').length === 2 && typeof window.__close === 'function')
        window.__close()
        await attendre(() => l._shadow.querySelector('.picked').textContent === 'b')
        assert.equal(l._shadow.querySelector('.picked').textContent, 'b', 'ligne de {for} : état redessiné')
      }
      finally {
        window.close()
      }
    })
  }
})
