// Une ligne de liste à clé (`{for … by …}`) qui COMMENCE par un `{if}` et livre une prop qui lit la ligne à un composant enfant, dans un
// composant qui a des crochets de destruction (un `:attach`, un champ lié à une variable typée) : à chaque bascule du `{if}`, la ligne ne
// montre qu'une branche et la liste garde son nombre de lignes. La branche du départ est posée par le gabarit de la ligne, donc relevée
// avec ses nœuds ; quand le `{if}` la remplace, elle quitte aussi ce relevé : la passe suivante ne prend plus la ligne pour morte, ne la
// refait pas en laissant l'ancienne à l'écran (3 lignes, puis 6, puis 9).
// Sept cas, relayés par une appli : la liste de base ; le déclencheur de l'appli (champ lié à une variable typée) ; une liste redessinée
// deux fois par clic ; l'enfant à côté du `{if}` ; un `{if}` sans `{else}` ; la parade de l'appli (une clé qui contient la
// condition) ; un crochet posé sur la ligne. Nombre de lignes et balise de chacune (b : bouton, d : case, s : `<span>`, +N sep : les
// séparateurs du `{if}` sans `{else}`) au départ puis après 1 à 4 clics, en développement et en production, Chromium et Firefox réels,
// console sans erreur ni avertissement.
// Témoins : sans crochet de destruction, la même ligne bascule (case ↔ bouton) ; une branche qui sort avec une transition, basculée
// pendant sa sortie, puis sa ligne retirée de la liste pendant la sortie : une fois les sorties finies, aucun nœud ne reste (la liste
// est, nœud pour nœud, celle que les mêmes données donnent d'emblée) et aucune branche sortie n'est revenue.
// Sauté, avec un message, quand le navigateur n'est pas installé.

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readdirSync, readFileSync, existsSync } from 'node:fs'
import { join, normalize } from 'node:path'
import { mjsTmp } from './helpers/tmp.js'
import { Bundler, terminateSharedWorkerPool } from '../src/bundler/index.js'

type Construction = { nom: string, env: 'dev' | 'prod' }

const CONSTRUCTIONS: Construction[] = [
  { nom: 'développement', env: 'dev' },
  { nom: 'production', env: 'prod' }
]

// les sept cas tels que relayés : un bouton « toggle » inverse `open` sur toutes les lignes, les clés ne changent pas
const SOURCES: Record<string, string> = {
  'day-icon': '<i class="icon">{$src}</i>\n',
  'week-list': `<script>
  $flip = false

  rows = (flip) -> [1, 2, 3].map (n) -> ({ id: n, open: flip })

  keep = (node) -> -> null
</script>

<button class="toggle" :attach={keep(_node)} @click={$flip = not $flip}>toggle</button>
<div class="list">
  {for r in rows($flip) by id}
    {if r.open}
      <button class="row" aria-label="jour">
        <@day-icon src={r.id}>
      </button>
    {else}
      <div class="row">
        <@day-icon src={r.id}>
      </div>
    {end}
  {end}
</div>
`,
  // le déclencheur de l'appli : pas de `:attach`, un champ lié à une variable typée
  'week-list-vars': `<vars>
  $note string
</vars>

<script>
  $flip = false
  $note = ''

  rows = (flip) -> [1, 2, 3].map (n) -> ({ id: n, open: flip })
</script>

<textarea aria-label="note" value=!{$note}></textarea>
<button class="toggle" @click={$flip = not $flip}>toggle</button>
<div class="list">
  {for r in rows($flip) by id}
    {if r.open}
      <button class="row" aria-label="jour">
        <@day-icon src={r.id}>
      </button>
    {else}
      <div class="row">
        <@day-icon src={r.id}>
      </div>
    {end}
  {end}
</div>
`,
  // la liste se redessine une fois de plus après chaque bascule : 7 lignes, dont 3 basculent
  'week-list-twice': `<script>
  $flip = false
  $tick = 0

  rows = (flip, tick) -> [1, 2, 3, 4, 5, 6, 7].map (n) -> ({ id: n, open: flip and n <= 3, tick: tick })

  keep = (node) -> -> null

  toggle = ->
    $flip = not $flip
    µafter 30, -> $tick++
</script>

<button class="toggle" :attach={keep(_node)} @click=toggle>toggle</button>
<div class="list">
  {for r in rows($flip, $tick) by id}
    {if r.open}
      <button class="row" aria-label="jour">
        <@day-icon src={r.id}>
      </button>
    {else}
      <div class="row">
        <@day-icon src={r.id}>
      </div>
    {end}
  {end}
</div>
`,
  // l'enfant à côté du `{if}`, à la racine de la ligne
  'week-list-out': `<script>
  $flip = false

  rows = (flip) -> [1, 2, 3].map (n) -> ({ id: n, open: flip })

  keep = (node) -> -> null
</script>

<button class="toggle" :attach={keep(_node)} @click={$flip = not $flip}>toggle</button>
<div class="list">
  {for r in rows($flip) by id}
    {if r.open}
      <button class="row" aria-label="jour">{r.id}</button>
    {else}
      <div class="row">{r.id}</div>
    {end}
    <@day-icon src={r.id}>
  {end}
</div>
`,
  // un `{if}` sans `{else}`, vrai au départ, suivi d'une balise de la ligne
  'week-list-sep': `<script>
  $flip = true

  rows = (flip) -> [1, 2, 3].map (n) -> ({ id: n, open: flip })

  keep = (node) -> -> null
</script>

<button class="toggle" :attach={keep(_node)} @click={$flip = not $flip}>toggle</button>
<div class="list">
  {for r in rows($flip) by id}
    {if r.open}<span class="sep">·</span>{end}<span class="row">
      <@day-icon src={r.id}>
    </span>
  {end}
</div>
`,
  // la parade de l'appli : une clé qui contient la condition, une branche qui change devient une ligne neuve
  'week-list-key': `<script>
  $flip = false

  rows = (flip) -> [1, 2, 3].map (n) -> ({ id: n, key: "#{n}:#{flip}", open: flip })

  keep = (node) -> -> null
</script>

<button class="toggle" :attach={keep(_node)} @click={$flip = not $flip}>toggle</button>
<div class="list">
  {for r in rows($flip) by key}
    {if r.open}
      <button class="row" aria-label="jour">
        <@day-icon src={r.id}>
      </button>
    {else}
      <div class="row">
        <@day-icon src={r.id}>
      </div>
    {end}
  {end}
</div>
`,
  // un crochet posé sur la ligne elle-même
  'week-list-sens': `<script>
  $flip = false

  rows = (flip) -> [1, 2, 3].map (n) -> ({ id: n, open: flip })

  keep = (node) -> -> null
</script>

<button class="toggle" :attach={keep(_node)} @click={$flip = not $flip}>toggle</button>
<div class="list">
  {for r in rows($flip) by id}
    {if r.open}
      <button class="row" aria-label="jour" :attach={keep(_node)}>
        <@day-icon src={r.id}>
      </button>
    {else}
      <div class="row">
        <@day-icon src={r.id}>
      </div>
    {end}
  {end}
</div>
`,
  // témoin : la liste de base sans crochet de destruction
  'week-list-nohook': `<script>
  $flip = false

  rows = (flip) -> [1, 2, 3].map (n) -> ({ id: n, open: flip })
</script>

<button class="toggle" @click={$flip = not $flip}>toggle</button>
<div class="list">
  {for r in rows($flip) by id}
    {if r.open}
      <button class="row" aria-label="jour">
        <@day-icon src={r.id}>
      </button>
    {else}
      <div class="row">
        <@day-icon src={r.id}>
      </div>
    {end}
  {end}
</div>
`,
  // témoin : chaque branche sort en fondu ; `.drop` retire la ligne 2 ; `.ref`, même gabarit, montre d'emblée les données de la fin
  'week-list-exit': `<script>
  $flip = false
  $gone = false

  rows = (flip, gone) -> [1, 2, 3].filter((n) -> n != 2 or not gone).map (n) -> ({ id: n, open: flip })

  ref = -> [1, 3].map (n) -> ({ id: n, open: false })

  keep = (node) -> -> null
</script>

<button class="toggle" :attach={keep(_node)} @click={$flip = not $flip}>toggle</button>
<button class="drop" @click={$gone = true}>drop</button>
<div class="list">
  {for r in rows($flip, $gone) by id}
    {if r.open}
      <button class="row" aria-label="jour" :out=*fade(duration: 1200ms)>
        <@day-icon src={r.id}>
      </button>
    {else}
      <div class="row" :out=*fade(duration: 1200ms)>
        <@day-icon src={r.id}>
      </div>
    {end}
  {end}
</div>
<div class="ref">
  {for r in ref() by id}
    {if r.open}
      <button class="row" aria-label="jour" :out=*fade(duration: 1200ms)>
        <@day-icon src={r.id}>
      </button>
    {else}
      <div class="row" :out=*fade(duration: 1200ms)>
        <@day-icon src={r.id}>
      </div>
    {end}
  {end}
</div>
`
}

const BASCULE = '3:ddd → 3:bbb → 3:ddd → 3:bbb → 3:ddd'

// chaque cas : son nom, sa balise, ce que la liste montre au départ puis après chacun des 4 clics
const CAS: [string, string, string][] = [
  ['la liste de base', 'mjs-week-list', BASCULE],
  ['le déclencheur de l\'appli : un champ lié à une variable typée', 'mjs-week-list-vars', BASCULE],
  ['la liste redessinée deux fois par clic', 'mjs-week-list-twice', '7:ddddddd → 7:bbbdddd → 7:ddddddd → 7:bbbdddd → 7:ddddddd'],
  ['l\'enfant à côté du {if}', 'mjs-week-list-out', BASCULE],
  ['un {if} sans {else}', 'mjs-week-list-sep', '3:sss+3sep → 3:sss → 3:sss+3sep → 3:sss → 3:sss+3sep'],
  ['la parade : une clé qui contient la condition', 'mjs-week-list-key', BASCULE],
  ['un crochet posé sur la ligne', 'mjs-week-list-sens', BASCULE]
]

const TEMOIN = 'mjs-week-list-nohook'
const SORTIE = 'mjs-week-list-exit'
const BALISES = [...CAS.map((c) => c[1]), TEMOIN, SORTIE]

async function construire(c: Construction): Promise<{ root: string, outDir: string }> {
  const root   = mjsTmp('for-ligne-if-tete')
  const srcDir = join(root, 'src')
  const outDir = join(root, 'out')
  mkdirSync(srcDir, { recursive: true })
  for (const [nom, src] of Object.entries(SOURCES)) writeFileSync(join(srcDir, nom + '.mjs'), src)
  const bundler = new Bundler({ sourceDir: srcDir, outputDir: outDir, manifestPath: join(outDir, 'bundle.js'), urlPrefix: '/out', env: c.env, js: 'split' } as any)
  const stats   = await bundler.compile()
  await bundler.close()
  assert.equal(stats.errors.length, 0, stats.errors.map((e: any) => e.message).join('\n'))
  return { root, outDir }
}

async function navigateurPresent(nom: 'chromium' | 'firefox'): Promise<boolean> {
  try {
    const playwright = await import('playwright')
    return existsSync(playwright[nom].executablePath())
  } catch {
    return false
  }
}

// la liste d'un composant : nombre de lignes, balise de chacune, séparateurs
const LIRE = (tag: string) => {
  const l = (document.querySelector(tag) as any)?._shadow?.querySelector('.list')
  if (!l) return null
  const rs  = Array.from(l.querySelectorAll('.row')) as any[]
  const sep = l.querySelectorAll('.sep').length
  return rs.length + ':' + rs.map((r) => r.localName[0]).join('') + (sep ? '+' + sep + 'sep' : '')
}

// la fin du témoin de sortie : les lignes et l'icône de chacune, puis chaque nœud de la liste et de sa référence (balise ou texte)
const FIN = (tag: string) => {
  const sh    = (document.querySelector(tag) as any)._shadow
  const forme = (el: any) => Array.from(el.childNodes).map((n: any) => n.nodeType === 1 ? n.localName + '.' + n.className : n.nodeType === 3 ? (n.data === '' ? '#vide' : /^\s+$/.test(n.data) ? '#blanc' : '#' + n.data) : '#' + n.nodeType).join(' ')
  const rs    = Array.from(sh.querySelectorAll('.list .row')) as any[]
  return {
    lignes: rs.length + ':' + rs.map((r) => r.localName[0]).join(''),
    icones: rs.map((r) => r.querySelector('mjs-day-icon')?._shadow?.textContent.trim()).join(' '),
    liste:  forme(sh.querySelector('.list')),
    ref:    forme(sh.querySelector('.ref'))
  }
}

describe('{for} à clé dont la ligne commence par un {if} : une bascule ne laisse jamais l\'ancienne ligne à l\'écran (navigateurs réels)', function () {
  this.timeout(180000)
  const sorties = new Map<string, { root: string, outDir: string }>()

  before(async function () {
    this.timeout(120000)
    for (const c of CONSTRUCTIONS) sorties.set(c.nom, await construire(c))
  })

  after(async () => { await terminateSharedWorkerPool() })

  describe('constructions', () => {
    // en production, les noms internes du cœur sont raccourcis : la preuve que la production est bien jouée est dans le texte construit
    const NOM   = '_mjs_liveEntryNodes'
    const texte = (outDir: string) => readdirSync(outDir).filter((f) => f.endsWith('.js')).map((f) => readFileSync(join(outDir, f), 'utf-8')).join('\n')

    it('développement : le nom est écrit en clair', () => {
      assert.ok(texte(sorties.get('développement')!.outDir).includes(NOM + ' = function'), 'définition en clair')
    })

    it('production : le nom est raccourci, il n\'en reste aucune trace en clair', () => {
      assert.ok(!texte(sorties.get('production')!.outDir).includes(NOM), 'le raccourcissement des noms de propriétés a bien eu lieu')
    })
  })

  for (const c of CONSTRUCTIONS) {
    for (const nav of ['chromium', 'firefox'] as const) {
      describe(`${c.nom} · ${nav}`, function () {
        let browser: any
        let page: any
        const erreurs: string[] = []

        before(async function () {
          if (!(await navigateurPresent(nav))) {
            console.log(`  ℹ️  ${nav} non installé, test sauté. Activer : \`npx playwright install ${nav}\``)
            return this.skip()
          }
          const { root, outDir } = sorties.get(c.nom)!
          const playwright       = await import('playwright')
          const html             = '<!doctype html><html lang="fr"><head><meta charset="utf-8"></head><body>' + BALISES.map((b) => `<${b}></${b}>`).join('') + '<script type="module" src="/out/bundle.js"></script></body></html>'
          browser = await playwright[nav].launch()
          page    = await (await browser.newContext({ viewport: { width: 900, height: 900 } })).newPage()
          await page.addInitScript('window.__name = (f) => f')
          page.on('pageerror', (e: any) => erreurs.push('erreur : ' + String(e.message ?? e).slice(0, 200)))
          page.on('console', (m: any) => { if (m.type() === 'error' || m.type() === 'warning') erreurs.push(m.type() + ' : ' + m.text().slice(0, 200)) })
          await page.route('http://liste-if.test/**', (route: any) => {
            const chemin = decodeURIComponent(new URL(route.request().url()).pathname)
            if (chemin === '/') return route.fulfill({ contentType: 'text/html', body: html })
            const fichier = join(root, normalize(chemin))
            if (fichier.startsWith(outDir) && existsSync(fichier)) return route.fulfill({ contentType: chemin.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'application/json', body: readFileSync(fichier) })
            return route.fulfill({ status: 404, body: '' })
          })
          await page.goto('http://liste-if.test/', { waitUntil: 'load' })
          // chaque liste rendue, chaque icône montée et rendue
          await page.waitForFunction((tags: string[]) => tags.every((t) => {
            const sh = (document.querySelector(t) as any)?._shadow
            const is = sh ? Array.from(sh.querySelectorAll('mjs-day-icon')) as any[] : []
            return sh && sh.querySelector('.list .row') && is.length > 0 && is.every((i) => i._shadow?.querySelector('.icon')?.textContent)
          }), BALISES, { timeout: 60000 })
        })

        after(async () => {
          await browser?.close()
        })

        beforeEach(() => { erreurs.length = 0 })

        const lire = (tag: string): Promise<string | null> => page.evaluate(LIRE, tag)

        // un clic sur « toggle », puis la liste au repos : 250 ms au moins, puis deux lectures de suite identiques
        async function cliquer(tag: string): Promise<string | null> {
          await page.evaluate((t: string) => { (document.querySelector(t) as any)._shadow.querySelector('.toggle').click() }, tag)
          await page.waitForTimeout(250)
          let avant = await lire(tag)
          for (let i = 0; i < 30; i++) {
            await page.waitForTimeout(100)
            const apres = await lire(tag)
            if (apres === avant) return apres
            avant = apres
          }
          return avant
        }

        // la liste au départ puis après chacun des 4 clics
        async function etapes(tag: string): Promise<string> {
          const vus = [await lire(tag)]
          for (let i = 0; i < 4; i++) vus.push(await cliquer(tag))
          return vus.join(' → ')
        }

        for (const [nom, tag, attendu] of CAS) {
          it(`${nom} : une ligne par clé à chaque clic, sur la bonne branche`, async () => {
            assert.equal(await etapes(tag), attendu)
            assert.deepEqual(erreurs, [], 'console sans erreur ni avertissement')
          })
        }

        it('témoin, sans crochet de destruction : la même ligne bascule de la case au bouton et retour', async () => {
          assert.equal(await etapes(TEMOIN), BASCULE)
          assert.deepEqual(erreurs, [], 'console sans erreur ni avertissement')
        })

        it('témoin, branche qui sort en fondu : basculée pendant sa sortie, puis sa ligne retirée pendant la sortie ; à la fin, aucun nœud ne reste, aucune branche sortie ne revient', async () => {
          assert.equal(await lire(SORTIE), '3:ddd', 'départ : trois cases')
          // deux bascules puis le retrait de la ligne 2, 80 ms d'écart : chaque geste tombe pendant les sorties en fondu (1,2 s) des précédents
          const pendant = await page.evaluate((t: string) => new Promise((fini) => {
            const sh    = (document.querySelector(t) as any)._shadow
            const n     = () => sh.querySelectorAll('.list .row').length
            const vus   = [] as number[]
            sh.querySelector('.toggle').click()
            setTimeout(() => {
              vus.push(n())
              sh.querySelector('.toggle').click()
              setTimeout(() => {
                vus.push(n())
                sh.querySelector('.drop').click()
                setTimeout(() => { vus.push(n()); fini(vus) }, 80)
              }, 80)
            }, 80)
          }), SORTIE) as number[]
          assert.ok(pendant[0] > 3 && pendant[1] > 3, `les gestes tombent pendant les sorties : les branches sortantes sont encore là (${pendant.join(', ')} .row)`)
          // fin des sorties, puis deux lectures de suite identiques
          await page.waitForTimeout(2500)
          let fin = JSON.stringify(await page.evaluate(FIN, SORTIE))
          for (let i = 0; i < 30; i++) {
            await page.waitForTimeout(150)
            const encore = JSON.stringify(await page.evaluate(FIN, SORTIE))
            if (encore === fin) break
            fin = encore
          }
          const lu = JSON.parse(fin)
          assert.equal(lu.lignes, '2:dd', 'une case par ligne restante : aucune branche sortie n\'est revenue')
          assert.equal(lu.icones, '1 3', 'la ligne 2 est partie')
          assert.equal(lu.liste, lu.ref, 'nœud pour nœud, la liste est celle que les mêmes données donnent d\'emblée : rien ne reste des branches sorties ni de la ligne retirée')
          assert.deepEqual(erreurs, [], 'console sans erreur ni avertissement')
        })
      })
    }
  }
})
