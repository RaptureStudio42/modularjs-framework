// Les sections de traduction d'une page préchargée au repos partent avec elle : appli à unités séparées servie en HTTP, vrais `import()`,
// Chromium réel, en production et en développement. Quand une page d'une table de routes part au repos (`routes.preload` "idle"), les
// sections de son module (`@i18n`, sections en plus comprises) et celles des composants que son gabarit affiche partent aussi, dans la
// langue affichée, et dans la langue par défaut quand elle diffère ; la visite n'en redemande aucune ; la page affichée ne se redessine
// pas. Une page sortie du préchargement (`routes.preloadExcept`) n'envoie aucune section ; une section en échec ne dit rien, et la
// visite la redemande. Témoin : sous `routes.preload` "off", rien ne part avant la visite

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { mjsTmp } from './helpers/tmp.js'
import { Bundler, terminateSharedWorkerPool } from '../src/bundler/index.js'
import { findConfig, resolveBundlerOpts } from '../src/bundler/config.js'

type Env = 'dev' | 'prod'

const SOURCES: Record<string, string> = {
  'shell.page.mjs': '<routes target="root">\n  /     page-a\n  /b    page-b\n  /c    page-c\n  /adm  admin-page\n</routes>\n\n<nav><a id="vb" href="#/b">B</a> <a id="vc" href="#/c">C</a> <a id="vadm" href="#/adm">A</a></nav>\n<@view root>\n',
  // la page affichée compte ses rendus : sa liaison traduite appelle `@vu` à chaque passage
  'page-a.mjs':     "@i18n 'pagea'\n<script>\n  @vu = ->\n    window.__vus = (window.__vus ?? 0) + 1\n    ''\n</script>\n\n<p class=\"a\">{µt('titre') + @vu()}</p>\n",
  'page-b.mjs':     "@i18n 'pageb'\n<p class=\"b\">{µt('titre')}</p>\n<@enfant-b></@enfant-b>\n",
  'enfant-b.mjs':   "@i18n 'enfantb'\n<p class=\"eb\">{µt('titre')}</p>\n",
  'page-c.mjs':     "@i18n 'pagec' 'plus'\n<p class=\"c\">{µt('titre')}</p>\n",
  'admin-page.mjs': "@i18n 'admin'\n<p class=\"adm\">{µt('titre')}</p>\n"
}
const SECTIONS = ['pagea', 'pageb', 'enfantb', 'pagec', 'plus', 'admin']

// cherche à travers les racines d'ombre
const SONDE = [
  'window.__chercher = function(r, sel) { var x = r.querySelector(sel), i, e, s, y; if (x) return x; var all = r.querySelectorAll("*"); for (i = 0; i < all.length; i++) { e = all[i]; s = e._shadow || e.shadowRoot; y = s && window.__chercher(s, sel); if (y) return y; } return null; };',
  'window.__trouve = function(sel) { return !!window.__chercher(document, sel); };',
  'window.__clic = function(sel) { var x = window.__chercher(document, sel); if (x) x.click(); return !!x; };',
  'window.__texte = function(sel) { var x = window.__chercher(document, sel); return x ? x.textContent : null; };',
  // fichiers de page demandés, et liens modulepreload posés pour eux
  'window.__demandes = function(nom) { return performance.getEntriesByType("resource").filter(function(r) { return r.name.indexOf("/" + nom) >= 0; }).length; };',
  'window.__liens = function(nom) { return Array.from(document.querySelectorAll(\'link[rel="modulepreload"]\')).filter(function(l) { return l.href.indexOf("/" + nom) >= 0; }).length; };'
].join('\n')

const constructions = new Map<string, Promise<Map<string, Buffer>>>()

function construire(env: Env, routes: Record<string, unknown>) {
  const cle = env + JSON.stringify(routes)
  let p = constructions.get(cle)
  if (!p) {
    p = (async () => {
      const root = mjsTmp('i18n-sections-repos-' + env)
      const src  = join(root, 'src')
      const out  = join(root, 'out')
      mkdirSync(join(src, 'i18n', 'fr'), { recursive: true })
      mkdirSync(join(src, 'i18n', 'en'), { recursive: true })
      writeFileSync(join(src, 'i18n', 'fr.yml'), 'titre: Titre\n')
      writeFileSync(join(src, 'i18n', 'en.yml'), 'titre: Title\n')
      // chaque fragment porte son nom (`id`) : le serveur le reconnaît, même sous le nom haché de la production
      for (const s of SECTIONS) for (const l of ['fr', 'en']) writeFileSync(join(src, 'i18n', l, s + '.yml'), 'id: ' + s + '\ntitre: ' + s + ' ' + l + '\n')
      for (const [f, c] of Object.entries(SOURCES)) writeFileSync(join(src, f), c)
      writeFileSync(join(root, 'mjs.config.json'), JSON.stringify({ sourceDir: 'src', outputDir: 'out', manifestPath: 'out/bundle.js', urlPrefix: '/out', i18n: { default: 'fr', placeholder: 'wait', urlParam: true }, routes }))
      const found   = findConfig(root)!
      const bundler = new Bundler({ ...resolveBundlerOpts(found.config, found.configDir), env, js: 'split' } as any)
      const stats   = await bundler.compile()
      await bundler.close()
      assert.deepEqual(stats.errors.map((e: any) => String(e.message ?? e)), [], 'aucune erreur de construction')
      const fichiers = new Map<string, Buffer>()
      for (const f of readdirSync(out, { recursive: true }).map(String)) if (/\.(js|json)$/.test(f)) fichiers.set(f, readFileSync(join(out, f)))
      return fichiers
    })()
    constructions.set(cle, p)
  }
  return p
}

async function chromiumPresent(): Promise<boolean> {
  try {
    const playwright: any = await import('playwright')
    return existsSync(playwright.chromium.executablePath())
  }
  catch {
    return false
  }
}

describe('Sections de traduction des pages préchargées au repos, Chromium', function () {
  this.timeout(120000)
  let browser: any = null

  before(async function () {
    if (!await chromiumPresent()) { console.log('  ℹ️  chromium non installé : test sauté. Activer : `npx playwright install chromium`'); this.skip() }
    browser = await (await import('playwright') as any).chromium.launch()
  })

  after(async function () {
    if (browser) await browser.close()
    await terminateSharedWorkerPool()
  })

  // la page, le relevé des fragments demandés (`langue/section`) et les erreurs écrites dans la console ; `pannes` : fragments qui
  // répondent 404 à leur première demande
  async function ouvrir(fichiers: Map<string, Buffer>, langue: 'fr' | 'en', pannes: string[] = []) {
    const page       = await browser.newPage()
    const exceptions = [] as string[]
    const erreurs    = [] as string[]
    const journal    = [] as string[]
    const enPanne    = new Set(pannes)
    page.on('pageerror', (e: any) => exceptions.push(String(e.message)))
    page.on('console', (m: any) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) erreurs.push(m.text()) })
    await page.addInitScript({ content: SONDE })
    await page.route('http://localhost/**', async (route: any) => {
      const u = new URL(route.request().url())
      if (u.pathname.startsWith('/out/')) {
        const nom = u.pathname.slice(5)
        const f   = fichiers.get(nom)
        const m   = /^i18n\/([^/]+)\/[^/]+\.json$/.exec(nom)
        if (m && f) {
          const s = m[1] + '/' + JSON.parse(f.toString()).id
          journal.push(s)
          if (enPanne.has(s)) { enPanne.delete(s); await route.fulfill({ status: 404, body: '' }); return }
        }
        await route.fulfill(f ? { status: 200, contentType: u.pathname.endsWith('.json') ? 'application/json' : 'text/javascript', body: f } : { status: 404, body: '' })
        return
      }
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html lang="fr"><head><meta charset="utf-8"></head><body><mjs-shell></mjs-shell><script type="module" src="/out/bundle.js"></script></body></html>' })
    })
    await page.goto('http://localhost/?lang=' + langue + '#/', { waitUntil: 'load' })
    const attendre = async (expr: string, ms = 4000): Promise<boolean> => {
      try { await page.waitForFunction(expr, null, { timeout: ms }); return true }
      catch { return false }
    }
    const compte   = (s: string) => journal.filter((x) => x === s).length
    // attend que chaque fragment nommé ait été demandé, puis laisse arriver ce qui est en route
    const demandes = async (noms: string[], ms = 6000): Promise<boolean> => {
      for (let t = 0; t < ms && !noms.every((s) => journal.includes(s)); t += 100) await page.waitForTimeout(100)
      await page.waitForTimeout(500)
      return noms.every((s) => journal.includes(s))
    }
    assert.ok(await attendre("__texte('.a') === 'pagea " + langue + "'", 8000), 'la page affichée a ses textes')
    return { page, exceptions, erreurs, journal, attendre, compte, demandes }
  }

  for (const env of ['prod', 'dev'] as Env[]) {
    it(env + ' : après le repos, les sections des pages préchargées sont là ; la visite n\'en redemande aucune ; la page affichée ne se redessine pas', async function () {
      const o = await ouvrir(await construire(env, { preload: 'idle' }), 'fr')
      try {
        await o.page.waitForTimeout(300)
        const vus       = await o.page.evaluate('window.__vus')
        const attendues = ['fr/pageb', 'fr/enfantb', 'fr/pagec', 'fr/plus', 'fr/admin']
        assert.ok(await o.demandes(attendues), 'sections demandées au repos, sans visite : ' + o.journal.join(', '))
        for (const s of attendues) assert.equal(o.compte(s), 1, s + ' demandée une fois')
        assert.deepEqual(o.journal.filter((s) => s.startsWith('en/')), [], 'rien dans une autre langue')
        assert.equal(await o.page.evaluate('window.__vus'), vus, 'la page affichée ne s\'est pas redessinée')
        if (env === 'dev') {
          // le compteur voit bien un rendu de la page : sans lui, l'assertion juste au-dessus ne prouverait rien
          await o.page.evaluate("µ._mjs_i18nComps.forEach(function(c) { c._mjs_invalidate('_awaits_'); })")
          assert.ok(await o.attendre('window.__vus > ' + vus), 'le compteur voit un rendu')
        }
        await o.page.evaluate("__clic('#vb')")
        assert.ok(await o.attendre("__texte('.b') === 'pageb fr' && __texte('.eb') === 'enfantb fr'"), 'la page b paraît avec ses textes et ceux de son enfant')
        await o.page.evaluate("__clic('#vc')")
        assert.ok(await o.attendre("__texte('.c') === 'pagec fr'"), 'la page c paraît avec ses textes')
        await o.page.waitForTimeout(300)
        for (const s of attendues) assert.equal(o.compte(s), 1, s + ' : la visite ne la redemande pas')
        assert.deepEqual(o.exceptions, [])
        assert.deepEqual(o.erreurs, [])
      }
      finally { await o.page.close() }
    })

    it(env + ' : langue affichée autre que la langue par défaut : ses sections et celles de la langue par défaut partent', async function () {
      const o = await ouvrir(await construire(env, { preload: 'idle' }), 'en')
      try {
        const attendues = ['en/pageb', 'fr/pageb', 'en/enfantb', 'fr/enfantb', 'en/pagec', 'fr/pagec', 'en/plus', 'fr/plus']
        assert.ok(await o.demandes(attendues), 'sections demandées au repos dans les deux langues : ' + o.journal.join(', '))
        await o.page.evaluate("__clic('#vb')")
        assert.ok(await o.attendre("__texte('.b') === 'pageb en' && __texte('.eb') === 'enfantb en'"), 'la page b paraît en anglais')
        await o.page.waitForTimeout(300)
        for (const s of attendues) assert.equal(o.compte(s), 1, s + ' demandée une fois')
        assert.deepEqual(o.exceptions, [])
        assert.deepEqual(o.erreurs, [])
      }
      finally { await o.page.close() }
    })

    it(env + ' : une section en échec au repos ne dit rien ; la visite la redemande et l\'affiche', async function () {
      const o = await ouvrir(await construire(env, { preload: 'idle' }), 'fr', ['fr/pagec'])
      try {
        assert.ok(await o.demandes(['fr/pagec', 'fr/plus', 'fr/pageb']), 'sections demandées au repos : ' + o.journal.join(', '))
        assert.equal(o.compte('fr/pagec'), 1)
        assert.deepEqual(o.erreurs, [], 'l\'échec au repos ne dit rien')
        await o.page.evaluate("__clic('#vc')")
        assert.ok(await o.attendre("__texte('.c') === 'pagec fr'"), 'la visite affiche la page c avec ses textes')
        assert.equal(o.compte('fr/pagec'), 2, 'la visite redemande la section ratée')
        assert.deepEqual(o.exceptions, [])
      }
      finally { await o.page.close() }
    })
  }

  it('prod : une page sortie du préchargement (routes.preloadExcept) n\'envoie aucune section', async function () {
    const o = await ouvrir(await construire('prod', { preload: 'idle', preloadExcept: ['admin-page'] }), 'fr')
    try {
      assert.ok(await o.demandes(['fr/pageb', 'fr/pagec']), 'les autres sections partent : ' + o.journal.join(', '))
      await o.page.waitForTimeout(600)
      assert.equal(o.compte('fr/admin'), 0, 'aucune section de la page exclue')
      assert.equal(await o.page.evaluate("__demandes('admin-page')"), 0, 'ni son fichier')
      assert.deepEqual(o.exceptions, [])
    }
    finally { await o.page.close() }
  })

  it('dev, témoin : sous routes.preload "off", rien ne part avant la visite', async function () {
    const o = await ouvrir(await construire('dev', { preload: 'off' }), 'fr')
    try {
      await o.page.waitForTimeout(1500)
      assert.deepEqual(o.journal.filter((s) => s !== 'fr/pagea'), [], 'aucune autre section')
      assert.equal(await o.page.evaluate("__demandes('page-b') + __demandes('page-c') + __demandes('admin-page')"), 0, 'aucune page')
      assert.deepEqual(o.exceptions, [])
    }
    finally { await o.page.close() }
  })
})
