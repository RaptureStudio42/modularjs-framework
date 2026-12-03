// Un gestionnaire `@touchstart`, `@touchmove` ou `@wheel` qui annule (`e.preventDefault()` écrit dans l'attribut) retient le
// défilement dans Chromium : le routeur du composant est posé sur son ombre, et Chromium, quand il décide si un appui ou la molette
// doit attendre la page, ne compte pas un écouteur posé sur une ombre (l'événement arrivait non annulable, la zone défilait). Chaque
// balise d'un type laissé non passif par le compilateur reçoit donc en plus un écouteur vide non passif, posé sur elle.
// Appuis réels (CDP `Input.dispatchTouchEvent`, un doigt, huit pas vers le haut) et vraie molette, en développement ET en production :
// - balise à la racine, dans un `{if}`, dans un `{for}`, lignes ajoutées après coup, `@touchstart`, `@wheel` : chaque événement arrive
//   annulable et annulé, la zone ne défile pas ;
// - le témoin, un `@touchmove` qui n'annule pas (écouteur passif) : la zone défile toujours ;
// - une balise retirée puis remise (branche d'un `{if}`, lignes d'un `{for}`) porte UN écouteur de son type, jamais deux ; la
//   destruction du composant ne laisse aucun écouteur de ces types sur la fenêtre, le document ou le corps de la page ;
// - Firefox, qui compte l'écouteur de l'ombre : la molette, retenue avant comme après.
// Attente de la page par `page.evaluate` et une pause, jamais par `page.waitForFunction` : son attente par images rend l'appui annulable
// dans Chromium même sans écouteur sur la balise (faux vert).

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs'
import { join, normalize } from 'node:path'
import { mjsTmp } from './helpers/tmp.js'
import { Bundler, terminateSharedWorkerPool } from '../src/bundler/index.js'
import { playTogether } from './helpers/engines-together.js'

const PLAQUE = "\n\n<style>\n  .scroller\n    height: 100px\n    overflow-y: auto\n    background: #ddd\n  .content\n    height: 1500px\n  .hit\n    width: 160px\n    height: 36px\n</style>\n"
const QUI_ANNULE = '{ e.preventDefault() if e.cancelable }'

// les composants de la page, un par cas ; `.scroller` : la plaque de 100 px qui défile, `.hit` : un bouton sans gestionnaire
const COMPOSANTS: Record<string, string> = {
  'swipe-root': `<div class="scroller" @touchmove=${QUI_ANNULE}>\n  <div class="content">contenu</div>\n</div>\n<button class="hit">toucher</button>` + PLAQUE,
  'swipe-if': `<script>\n  $on = true\n</script>\n\n{if $on}\n  <div class="scroller" @touchmove=${QUI_ANNULE}>\n    <div class="content">contenu</div>\n  </div>\n{end}\n<button class="hit">toucher</button>` + PLAQUE,
  'swipe-for': `{for n in [1, 2]}\n  <div class="scroller" @touchmove=${QUI_ANNULE}>\n    <div class="content">contenu {n}</div>\n  </div>\n{end}\n<button class="hit">toucher</button>` + PLAQUE,
  'swipe-for-late': `<script>\n  $items = []\n  µafter 100, -> $items = [1, 2]\n</script>\n\n{for n in $items}\n  <div class="scroller" @touchmove=${QUI_ANNULE}>\n    <div class="content">contenu {n}</div>\n  </div>\n{end}\n<button class="hit">toucher</button>` + PLAQUE,
  'swipe-start': `<div class="scroller" @touchstart=${QUI_ANNULE}>\n  <div class="content">contenu</div>\n</div>\n<button class="hit">toucher</button>` + PLAQUE,
  'swipe-wheel': `<div class="scroller" @wheel=${QUI_ANNULE}>\n  <div class="content">contenu</div>\n</div>\n<button class="hit">toucher</button>` + PLAQUE,
  'swipe-passive': `<script>\n  $n = 0\n</script>\n\n<div class="scroller" @touchmove={ $n = $n + 1 }>\n  <div class="content">contenu {$n}</div>\n</div>\n<button class="hit">toucher</button>` + PLAQUE,
  'swipe-again': `<script>\n  $on = true\n  $items = [1, 2]\n</script>\n\n{if $on}\n  <div class="scroller s-if" @touchmove=${QUI_ANNULE}>\n    <div class="content">contenu</div>\n  </div>\n{end}\n{for n in $items}\n  <div class="scroller s-for" @touchmove=${QUI_ANNULE}>\n    <div class="content">contenu {n}</div>\n  </div>\n{end}\n<button class="flip" @click={$on = not $on}>branche</button>\n<button class="cut" @click={$items = []}>vider</button>\n<button class="back" @click={$items = [1, 2]}>remplir</button>` + PLAQUE
}

const ENVS = ['dev', 'prod'] as const
type Env = typeof ENVS[number]
const construits: Partial<Record<Env, Promise<string>>> = {}

// le projet, construit une fois par mode, servi tel quel depuis son dossier de sortie
function construire(env: Env): Promise<string> {
  construits[env] ??= (async () => {
    const root   = mjsTmp('toucher-annule-' + env)
    const srcDir = join(root, 'src')
    const outDir = join(root, 'out')
    mkdirSync(srcDir, { recursive: true })
    for (const [nom, texte] of Object.entries(COMPOSANTS)) writeFileSync(join(srcDir, nom + '.mjs'), texte + '\n')
    const bundler = new Bundler({ sourceDir: srcDir, outputDir: outDir, manifestPath: join(outDir, 'bundle.js'), defaultScriptLang: 'civet', env } as any)
    const stats   = await bundler.compile()
    await bundler.close()
    if (stats.errors.length) throw new Error(stats.errors.map((e: any) => e.message).join('\n'))
    return outDir
  })()
  return construits[env]!
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

// dans la page : la plaque d'un cas et l'enregistrement des événements (écouteurs passifs sur la fenêtre, à la remontée : `cancelable`
// et `defaultPrevented` tels que le routeur du composant les a laissés)
const ARMER = `window.__racine = (v) => { const h = document.querySelector('[data-variant="' + v + '"]'); return h && (h._shadow || h.shadowRoot) }
window.__armer = (v, sel) => {
  const sc = window.__racine(v).querySelector(sel || '.scroller')
  window.__sc  = sc
  window.__rec = { touchstart: [], touchmove: [], wheel: [] }
  for (const t of ['touchstart', 'touchmove', 'wheel']) window.addEventListener(t, (e) => window.__rec[t].push([e.cancelable, e.defaultPrevented]), { passive: true })
  const r = sc.getBoundingClientRect()
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, h: r.height }
}
window.__lire = () => {
  const compte = (l) => ({ n: l.length, annulables: l.filter((x) => x[0]).length, annules: l.filter((x) => x[1]).length })
  return { start: compte(window.__rec.touchstart), move: compte(window.__rec.touchmove), wheel: compte(window.__rec.wheel), defile: Math.round(window.__sc.scrollTop) }
}`

type Releve = { start: { n: number, annulables: number, annules: number }, move: { n: number, annulables: number, annules: number }, wheel: { n: number, annulables: number, annules: number }, defile: number }

for (const env of ENVS) for (const nom of ['chromium', 'firefox'] as const) playTogether(describe(`toucher et molette qui annulent : le défilement retenu (${nom} réel, ${env})`, function () {
  this.timeout(180000)
  let present = false
  let browser: any
  let outDir  = ''
  const erreurs: string[] = []

  // une page neuve par cas, la balise du cas seule ; prête quand sa plaque est là (lu par `page.evaluate`, puis une pause)
  async function ouvrir(variantes: string[], sel = '.scroller'): Promise<{ ctx: any, page: any }> {
    const ctx  = await browser.newContext(nom === 'chromium' ? { hasTouch: true, viewport: { width: 390, height: 1500 } } : { viewport: { width: 390, height: 1500 } })
    const page = await ctx.newPage()
    page.on('pageerror', (e: any) => erreurs.push(String(e.message).slice(0, 200)))
    page.on('console', (m: any) => { if (m.type() === 'error') erreurs.push('console : ' + m.text().slice(0, 200)) })
    await ctx.route('http://toucher.test/**', async (route: any) => {
      const url = new URL(route.request().url())
      if (url.pathname.startsWith('/out/')) {
        const f = normalize(join(outDir, decodeURIComponent(url.pathname.slice(5))))
        if (!f.startsWith(outDir) || !existsSync(f) || statSync(f).isDirectory()) { await route.fulfill({ status: 404, body: '' }); return }
        await route.fulfill({ status: 200, contentType: f.endsWith('.css') ? 'text/css' : f.endsWith('.json') ? 'application/json' : 'text/javascript', body: readFileSync(f) })
        return
      }
      const corps = variantes.map((v) => `<mjs-${v} data-variant="${v}"></mjs-${v}>`).join('\n')
      await route.fulfill({ status: 200, contentType: 'text/html', body: `<!doctype html><html lang="fr"><head><meta charset="utf-8"><style>body { margin: 0 } [data-variant] { display: block; margin: 0 0 12px }</style><script type="module" src="/out/bundle.js"></script></head><body>${corps}</body></html>` })
    })
    await page.goto('http://toucher.test/page', { waitUntil: 'load' })
    await page.evaluate(ARMER)
    const fin = Date.now() + 20000
    while (!(await page.evaluate(([vs, s]: [string[], string]) => vs.every((v) => { const r = (window as any).__racine(v); return !!(r && r.querySelector(s)) }), [variantes, sel] as [string[], string])) && Date.now() < fin) await pause(100)
    await pause(300)
    return { ctx, page }
  }

  // un doigt posé au bas de la plaque, huit pas de 16 ms vers le haut, levé ; puis le relevé
  async function glisser(v: string, sel = '.scroller'): Promise<Releve> {
    const { ctx, page } = await ouvrir([v], sel)
    const pos = await page.evaluate(([a, b]: [string, string]) => (window as any).__armer(a, b), [v, sel] as [string, string])
    const cdp = await ctx.newCDPSession(page)
    const y0  = pos.y + pos.h * 0.4
    const y1  = pos.y - pos.h * 0.4
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: pos.x, y: y0 }] })
    for (let i = 1; i <= 8; i++) {
      await pause(16)
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: pos.x, y: y0 + (y1 - y0) * i / 8 }] })
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await pause(600)
    const r = await page.evaluate(() => (window as any).__lire())
    await ctx.close()
    return r
  }

  // la molette sur la plaque, 150 px vers le bas ; puis le relevé
  async function tourner(v: string): Promise<Releve> {
    const { ctx, page } = await ouvrir([v])
    const pos = await page.evaluate((a: string) => (window as any).__armer(a), v)
    await page.mouse.move(pos.x, pos.y)
    await page.mouse.wheel(0, 150)
    await pause(500)
    const r = await page.evaluate(() => (window as any).__lire())
    await ctx.close()
    return r
  }

  // les écouteurs d'un type posés sur un objet de la page (CDP `DOMDebugger.getEventListeners`), non passifs ou tous
  async function ecouteurs(cdp: any, expression: string, type: string): Promise<{ tous: number, nonPassifs: number }> {
    const { result } = await cdp.send('Runtime.evaluate', { expression, objectGroup: 'compte' })
    assert.ok(result.objectId, 'objet introuvable : ' + expression)
    const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId })
    const l = listeners.filter((x: any) => x.type === type)
    return { tous: l.length, nonPassifs: l.filter((x: any) => !x.passive).length }
  }

  before(async () => {
    const playwright = await import('playwright')
    present = existsSync(playwright[nom].executablePath())
    if (!present) return
    outDir  = await construire(env)
    browser = await playwright[nom].launch()
  })

  beforeEach(() => { erreurs.length = 0 })

  afterEach(() => { assert.deepEqual(erreurs, [], 'aucune erreur dans la page') })

  after(async () => {
    if (browser) await browser.close()
    await terminateSharedWorkerPool()
  })

  for (const v of ['swipe-root', 'swipe-if', 'swipe-for', 'swipe-for-late']) it(`${v} : \`@touchmove\` qui annule, chaque glissement arrive annulable et annulé, la plaque ne défile pas`, async function () {
    if (!present || nom !== 'chromium') { this.skip(); return }
    const r = await glisser(v)
    assert.ok(r.move.n > 0, 'des touchmove arrivent')
    assert.deepEqual(r.move, { n: r.move.n, annulables: r.move.n, annules: r.move.n }, `${v} : touchmove annulables et annulés (${JSON.stringify(r)})`)
    assert.equal(r.defile, 0, `${v} : la plaque n'a pas défilé`)
  })

  it('swipe-start : `@touchstart` qui annule, l\'appui arrive annulable et annulé, la plaque ne défile pas', async function () {
    if (!present || nom !== 'chromium') { this.skip(); return }
    const r = await glisser('swipe-start')
    assert.deepEqual(r.start, { n: 1, annulables: 1, annules: 1 }, `l'appui annulable et annulé (${JSON.stringify(r)})`)
    assert.equal(r.defile, 0, 'la plaque n\'a pas défilé')
  })

  it('témoin, `@touchmove` qui n\'annule pas : écouteur passif, la plaque défile toujours', async function () {
    if (!present || nom !== 'chromium') { this.skip(); return }
    const r = await glisser('swipe-passive')
    assert.ok(r.move.n > 0, 'des touchmove arrivent')
    assert.equal(r.move.annulables, 0, `aucun touchmove annulable (${JSON.stringify(r)})`)
    assert.ok(r.defile > 0, `la plaque a défilé (${r.defile} px)`)
  })

  it('swipe-wheel : `@wheel` qui annule, la molette arrive annulable et annulée, la plaque ne défile pas', async function () {
    if (!present) { this.skip(); return }
    const r = await tourner('swipe-wheel')
    assert.ok(r.wheel.n > 0, 'la molette arrive')
    assert.deepEqual(r.wheel, { n: r.wheel.n, annulables: r.wheel.n, annules: r.wheel.n }, `wheel annulable et annulé (${JSON.stringify(r)})`)
    assert.equal(r.defile, 0, 'la plaque n\'a pas défilé')
  })

  it('balise retirée puis remise (branche d\'un `{if}`, lignes d\'un `{for}`) : un seul écouteur non passif de son type, et l\'appui reste retenu', async function () {
    if (!present || nom !== 'chromium') { this.skip(); return }
    const { ctx, page } = await ouvrir(['swipe-again'], '.s-for')
    const cdp    = await ctx.newCDPSession(page)
    const racine = `window.__racine('swipe-again')`
    const compter = async () => {
      const lignes = await page.evaluate((e: string) => (0, eval)(e).querySelectorAll('.s-for').length, racine)
      const out = [await ecouteurs(cdp, `${racine}.querySelector('.s-if')`, 'touchmove')]
      for (let i = 0; i < lignes; i++) out.push(await ecouteurs(cdp, `${racine}.querySelectorAll('.s-for')[${i}]`, 'touchmove'))
      return out
    }
    const un = { tous: 1, nonPassifs: 1 }
    assert.deepEqual(await compter(), [un, un, un], 'au départ : branche et deux lignes, un écouteur chacune')
    for (let tour = 0; tour < 3; tour++) {
      await page.evaluate((e: string) => { const r = (0, eval)(e); r.querySelector('.flip').click(); r.querySelector('.cut').click() }, racine)
      await pause(150)
      await page.evaluate((e: string) => { const r = (0, eval)(e); r.querySelector('.flip').click(); r.querySelector('.back').click() }, racine)
      await pause(150)
      assert.deepEqual(await compter(), [un, un, un], `après le retrait et la remise nº ${tour + 1}`)
    }
    // l'appui sur la branche remise, puis sur une ligne remise : retenus
    for (const sel of ['.s-if', '.s-for']) {
      const pos = await page.evaluate(([e, s]: [string, string]) => { const sc = (0, eval)(e).querySelector(s); sc.scrollIntoView({ block: 'center' }); (window as any).__armer('swipe-again', s); const r = sc.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, h: r.height } }, [racine, sel] as [string, string])
      await pause(200)
      const y0 = pos.y + pos.h * 0.4
      const y1 = pos.y - pos.h * 0.4
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: pos.x, y: y0 }] })
      for (let i = 1; i <= 8; i++) {
        await pause(16)
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: pos.x, y: y0 + (y1 - y0) * i / 8 }] })
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await pause(600)
      const r = await page.evaluate(() => (window as any).__lire())
      assert.deepEqual(r.move, { n: r.move.n, annulables: r.move.n, annules: r.move.n }, `${sel} remise : touchmove annulables et annulés (${JSON.stringify(r)})`)
      assert.equal(r.defile, 0, `${sel} remise : la plaque n'a pas défilé`)
    }
    await ctx.close()
  })

  it('destruction du composant : aucun écouteur de ces types ne reste sur la fenêtre, le document ou le corps de la page', async function () {
    if (!present || nom !== 'chromium') { this.skip(); return }
    const { ctx, page } = await ouvrir(['swipe-root'])
    const cdp    = await ctx.newCDPSession(page)
    const cibles = ['window', 'document', 'document.body']
    const releve = async () => {
      const out: Record<string, { tous: number, nonPassifs: number }> = {}
      for (const c of cibles) for (const t of ['touchstart', 'touchmove', 'wheel']) out[c + ' ' + t] = await ecouteurs(cdp, c, t)
      return out
    }
    const avant = await releve()
    await page.evaluate(() => { const h = document.createElement('mjs-swipe-start'); h.setAttribute('data-variant', 'neuf'); document.body.appendChild(h) })
    const fin = Date.now() + 10000
    while (!(await page.evaluate(() => !!(window as any).__racine('neuf')?.querySelector('.scroller'))) && Date.now() < fin) await pause(100)
    await pause(200)
    assert.deepEqual(await ecouteurs(cdp, `window.__racine('neuf').querySelector('.scroller')`, 'touchstart'), { tous: 1, nonPassifs: 1 }, 'la plaque du composant neuf porte son écouteur')
    await page.evaluate(() => { document.querySelector('[data-variant="neuf"]')!.remove(); document.querySelector('[data-variant="swipe-root"]')!.remove() })
    await pause(400)
    assert.deepEqual(await releve(), avant, 'les écouteurs de la fenêtre, du document et du corps sont ceux d\'avant')
    await ctx.close()
  })
}))
