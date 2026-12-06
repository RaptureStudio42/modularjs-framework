// <@element> / <@module> dont la 1ʳᵉ valeur est un mot de MJS écrit avec son signe (`:title="x"`) au lieu de la variable de balise :
// la construction s'arrête sur le message « la variable de balise doit venir en premier, avant les attributs », celui que donne déjà
// `title="x"`, au lieu d'une erreur illisible (« parse error: Assigning to rvalue » pour <@element>, « Build failed » de l'assemblage
// pour <@module>, « Failed to parse » de Civet pour `:in=*fade`). Dans un <pre> comme ailleurs : une balise écrite telle quelle y est du
// vrai gabarit ; un exemple à montrer s'y écrit en entités, et s'affiche tel qu'écrit

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Window } from 'happy-dom'
import { processGlobalMacros } from '../src/transpiler/macros.js'
import { getMessagesLang, setMessagesLang } from '../src/messages/index.js'
import { Bundler, terminateSharedWorkerPool } from '../src/bundler/index.js'
import { mjsTmp } from './helpers/tmp.js'

const FIRST_FR   = /la variable de balise doit venir en premier, avant les attributs/
const FIRST_EN   = /the tag variable must come first, before the attributes/
// les erreurs illisibles d'avant : analyse du code produit, assemblage, lecture de Civet
const UNREADABLE = /parse error|Assigning to rvalue|Build failed|Invalid assignment target|Failed to parse/
const SCRIPT     = ['<script>', '$tag = "p"', '$comp = "p"', '</script>', ''].join('\n')

// la passe des macros, son écho sur la console tu (le message est aussi dans `errors`)
function macros(src: string): ReturnType<typeof processGlobalMacros> {
  const keep = console.error
  console.error = () => {}
  try {
    return processGlobalMacros(src)
  }
  finally {
    console.error = keep
  }
}

// construit un composant au gabarit donné comme une appli en production (un seul fichier assemblé) : les erreurs de la construction,
// ce qu'elle a écrit sur la console, le fichier produit
async function build(template: string): Promise<{ errors: string, console: string, bundle: string }> {
  const root   = mjsTmp('mot-en-tete')
  const srcDir = join(root, 'src')
  const outDir = join(root, 'out')
  mkdirSync(srcDir, { recursive: true })
  writeFileSync(join(srcDir, 'carte.mjs'), SCRIPT + template + '\n')
  const lines: string[] = []
  const keep = { error: console.error, warn: console.warn }
  console.error = (...a: unknown[]) => { lines.push(a.map(String).join(' ')) }
  console.warn  = console.error
  try {
    const bundler = new Bundler({ sourceDir: srcDir, outputDir: outDir, manifestPath: join(outDir, 'bundle.js'), urlPrefix: '/out', env: 'prod', js: 'bundle', minify: false })
    const stats   = await bundler.compile()
    await bundler.close()
    const errors = stats.errors.map((e: any) => String(e.message)).join('\n')
    return { errors, console: lines.join('\n'), bundle: errors === '' ? readFileSync(join(outDir, 'bundle.js'), 'utf-8') : '' }
  }
  finally {
    Object.assign(console, keep)
  }
}

// monte le composant construit dans une page (happy-dom) : le texte visible de son <pre>
async function preText(bundle: string): Promise<string | null> {
  const code        = '"use strict";\n' + bundle.replace(/import\.meta\.url/g, "'http://localhost/'").replace(/export\s*\{[^}]*\}\s*;?/g, '')
  const window: any = new Window({ url: 'http://localhost/' })
  try {
    window.eval(code)
    window.document.body.innerHTML = '<mjs-carte></mjs-carte>'
    await new Promise((r) => setTimeout(r, 300))
    const host = window.document.querySelector('mjs-carte')
    const pre  = (host._shadow ?? host.shadowRoot ?? host).querySelector('pre')
    return pre ? pre.textContent : null
  }
  finally {
    await window.happyDOM.close()
  }
}

describe('<@element> / <@module> : un mot de MJS en tête est un attribut écrit avant la variable de balise (passe des macros)', () => {
  for (const head of [':title="x"', ':title={x}', ':in=*fade', ':title="x" $tag']) {
    for (const macro of ['element', 'module']) {
      const src = `<@${macro} ${macro === 'module' ? head.replace('$tag', '$comp') : head}>x</@${macro}>`
      it(`${src} : une erreur, le message de la variable de balise, rien de la tête dans le code produit`, () => {
        const r = macros(src)
        assert.equal(r.errors.length, 1, JSON.stringify(r.errors))
        assert.match(r.errors[0], FIRST_FR)
        assert.ok(r.errors[0].includes(`<@${macro}>`), r.errors[0])
        assert.doesNotMatch(r.setup, /_updDynEl/)
        assert.doesNotMatch(r.html, /mjs-comp|:title|:in/)
      })
    }
  }

  it('en anglais, le même message dans sa langue', () => {
    const lang = getMessagesLang()
    setMessagesLang('en')
    try {
      assert.match(macros('<@element :title="x">x</@element>').errors[0] ?? '', FIRST_EN)
      assert.match(macros('<@module :title="x">x</@module>').errors[0] ?? '', FIRST_EN)
    }
    finally {
      setMessagesLang(lang)
    }
  })

  // une tête qui peut être une vraie variable de balise n'est jamais refusée : `@tag` est `this.tag` en Civet
  it('témoins : $tag ou $comp suivi d\'un mot, @tag, @comp restent la variable de balise', () => {
    for (const src of ['<@element $tag :title="x">x</@element>', '<@element @tag>x</@element>', '<@module $comp :title="x">x</@module>', '<@module @comp>x</@module>']) {
      assert.equal(macros(src).errors.length, 0, src)
    }
  })
})

describe('<@element> / <@module> : un mot de MJS en tête arrête la construction sur le message de la variable de balise, dans un <pre> comme ailleurs', function () {
  this.timeout(180000)
  after(async () => { await terminateSharedWorkerPool() })

  const PLACES: [string, (s: string) => string][] = [['hors de <pre>', (s) => s], ['dans un <pre>', (s) => `<pre>${s}</pre>`]]
  for (const [place, wrap] of PLACES) {
    for (const tag of ['<@element :title="x"></@element>', '<@module :title="x"></@module>']) {
      it(`${tag} ${place} : la construction s'arrête, le message sur la console, aucune erreur illisible`, async () => {
        const r = await build(wrap(tag))
        assert.notEqual(r.errors, '', 'la construction doit s\'arrêter')
        assert.match(r.console, FIRST_FR, r.console)
        assert.doesNotMatch(r.errors, UNREADABLE, r.errors)
      })
    }
  }

  it('<@element :in=*fade> : le message de la variable de balise, pas « Failed to parse » de Civet', async () => {
    const r = await build('<@element :in=*fade></@element>')
    assert.notEqual(r.errors, '', 'la construction doit s\'arrêter')
    assert.match(r.console, FIRST_FR, r.console)
    assert.doesNotMatch(r.errors, UNREADABLE, r.errors)
  })

  it('témoin : <@element $tag :title="x"> et <@module $comp :title="x"> se construisent', async () => {
    for (const tag of ['<@element $tag :title="x"></@element>', '<@module $comp :title="x"></@module>']) {
      const r = await build(tag)
      assert.equal(r.errors, '', tag + ' : ' + r.errors)
    }
  })

  it('témoin : <@element title="x"> garde son message', async () => {
    const r = await build('<@element title="x"></@element>')
    assert.notEqual(r.errors, '', 'la construction doit s\'arrêter')
    assert.match(r.console, FIRST_FR, r.console)
  })

  it('témoin : <pre><@element $tag></@element></pre> se construit', async () => {
    const r = await build('<pre><@element $tag></@element></pre>')
    assert.equal(r.errors, '', r.errors)
  })

  it('témoin : écrite en entités dans un <pre>, la balise se construit et s\'affiche telle qu\'écrite', async () => {
    const r = await build('<pre>&lt;@element :title="x"&gt;&lt;/@element&gt;</pre>')
    assert.equal(r.errors, '', r.errors)
    assert.equal(await preText(r.bundle), '<@element :title="x"></@element>')
  })
})
