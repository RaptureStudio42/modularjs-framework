// Pages sorties du préchargement au repos (`routes.preloadExcept` de mjs.config.json) : appli à unités séparées servie en HTTP, vrais
// `import()`, Chromium réel, en production et en développement. Une page listée — par son nom tel que la table l'écrit, ou par un
// préfixe suivi de `*` — n'est jamais demandée au repos ni posée en lien `modulepreload` ; les autres le sont, comme avant ; sa visite
// la charge et l'affiche. Une entrée qu'aucune page d'aucune table ne prend est signalée par la construction, sans erreur ; une liste
// mal formée est refusée à la lecture de la configuration

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { mjsTmp } from './helpers/tmp.js'
import { Bundler, terminateSharedWorkerPool } from '../src/bundler/index.js'
import { findConfig, resolveBundlerOpts } from '../src/bundler/config.js'

type Env = 'dev' | 'prod'

const SOURCES: Record<string, string> = {
  'shell.page.mjs':  '<routes target="root">\n  /         page-a\n  /b        page-b\n  /c        page-c\n  /admin    admin-page\n  /admin/u  admin-users\n</routes>\n\n<nav><a id="vb" href="#/b">B</a> <a id="vad" href="#/admin">A</a></nav>\n<@view root>\n',
  'page-a.mjs':      '<p class="a">A</p>\n',
  'page-b.mjs':      '<p class="b">B</p>\n',
  'page-c.mjs':      '<p class="c">C</p>\n',
  'admin-page.mjs':  '<p class="adm">Administration</p>\n',
  'admin-users.mjs': '<p class="usr">Comptes</p>\n'
}
// une page par son nom, deux par un préfixe, et une entrée qui ne prend aucune page
const EXCEPT = ['page-b', 'admin-*', 'page-inconnue']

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

const constructions = new Map<Env, Promise<{ fichiers: Map<string, Buffer>, avertissements: string[] }>>()

function construire(env: Env) {
  let p = constructions.get(env)
  if (!p) {
    p = (async () => {
      const root = mjsTmp('routes-hors-repos-' + env)
      const src  = join(root, 'src')
      const out  = join(root, 'out')
      mkdirSync(src, { recursive: true })
      for (const [f, c] of Object.entries(SOURCES)) writeFileSync(join(src, f), c)
      const bundler = new Bundler({ sourceDir: src, outputDir: out, manifestPath: join(out, 'bundle.js'), js: 'split', env, routesPreload: 'idle', routesPreloadExcept: EXCEPT } as any)
      const stats   = await bundler.compile()
      await bundler.close()
      assert.deepEqual(stats.errors.map((e: any) => String(e.message ?? e)), [], 'aucune erreur de construction')
      const fichiers = new Map<string, Buffer>()
      for (const f of readdirSync(out, { recursive: true }).map(String)) if (/\.(js|json)$/.test(f)) fichiers.set(f, readFileSync(join(out, f)))
      return { fichiers, avertissements: stats.warnings.map((w: any) => String(w)) }
    })()
    constructions.set(env, p)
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

describe('routes.preloadExcept — pages sorties du préchargement au repos', function () {
  this.timeout(120000)
  let browser: any = null

  after(async function () {
    if (browser) await browser.close()
    await terminateSharedWorkerPool()
  })

  it('la configuration lit la liste ; une liste mal formée est refusée à la lecture', function () {
    const lire = (routes: unknown) => {
      const root = mjsTmp('routes-hors-repos-config')
      mkdirSync(join(root, 'src'), { recursive: true })
      writeFileSync(join(root, 'mjs.config.json'), JSON.stringify({ sourceDir: 'src', routes }))
      const found = findConfig(root)!
      return resolveBundlerOpts(found.config, found.configDir) as any
    }
    assert.deepEqual(lire({ preload: 'idle', preloadExcept: ['admin-page', 'admin-*'] }).routesPreloadExcept, ['admin-page', 'admin-*'])
    for (const faux of ['admin-page', [''], [3], { a: 1 }]) assert.throws(() => lire({ preload: 'idle', preloadExcept: faux }), /preloadExcept/, JSON.stringify(faux))
  })

  it('une entrée qu\'aucune page d\'aucune table ne prend est signalée à la construction, sans erreur ; les autres non', async function () {
    const { avertissements } = await construire('prod')
    const dits = avertissements.filter((w) => w.includes('preloadExcept'))
    assert.equal(dits.length, 1, dits.join('\n'))
    assert.ok(dits[0].includes('page-inconnue'), dits[0])
  })

  describe('Chromium', function () {
    before(async function () {
      if (!await chromiumPresent()) { console.log('  ℹ️  chromium non installé : test sauté. Activer : `npx playwright install chromium`'); this.skip() }
      browser = await (await import('playwright') as any).chromium.launch()
    })

    async function ouvrir(fichiers: Map<string, Buffer>) {
      const page       = await browser.newPage()
      const exceptions = [] as string[]
      page.on('pageerror', (e: any) => exceptions.push(String(e.message)))
      await page.addInitScript({ content: SONDE })
      await page.route('http://localhost/**', async (route: any) => {
        const u = new URL(route.request().url())
        if (u.pathname.startsWith('/out/')) {
          const f = fichiers.get(u.pathname.slice(5))
          await route.fulfill(f ? { status: 200, contentType: u.pathname.endsWith('.json') ? 'application/json' : 'text/javascript', body: f } : { status: 404, body: '' })
          return
        }
        await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html lang="fr"><head><meta charset="utf-8"></head><body><mjs-shell></mjs-shell><script type="module" src="/out/bundle.js"></script></body></html>' })
      })
      await page.goto('http://localhost/#/', { waitUntil: 'load' })
      const attendre = async (expr: string, ms = 4000): Promise<boolean> => {
        try { await page.waitForFunction(expr, null, { timeout: ms }); return true }
        catch { return false }
      }
      assert.ok(await attendre("__trouve('.a')", 8000), 'la première route a monté')
      return { page, exceptions, attendre }
    }

    for (const env of ['prod', 'dev'] as Env[]) {
      it(env + ' : les pages listées ne partent qu\'à leur visite ; les autres partent au repos', async function () {
        const o = await ouvrir((await construire(env)).fichiers)
        try {
          assert.ok(await o.attendre("__demandes('page-c') > 0 && __liens('page-c') > 0"), 'la page c, non listée, est préchargée au repos')
          await o.page.waitForTimeout(800)
          for (const nom of ['page-b', 'admin-page', 'admin-users']) {
            assert.equal(await o.page.evaluate('__demandes(' + JSON.stringify(nom) + ')'), 0, nom + ' : pas demandée sans visite')
            assert.equal(await o.page.evaluate('__liens(' + JSON.stringify(nom) + ')'), 0, nom + ' : aucun lien modulepreload')
          }
          await o.page.evaluate("__clic('#vb')")
          assert.ok(await o.attendre("__trouve('.b')"), 'la visite de b la charge et l\'affiche')
          await o.page.evaluate("__clic('#vad')")
          assert.ok(await o.attendre("__trouve('.adm')"), 'la visite de l\'administration la charge et l\'affiche')
          assert.equal(await o.page.evaluate("__demandes('admin-users')"), 0, 'admin-users, jamais visitée, jamais demandée')
          assert.deepEqual(o.exceptions, [])
        }
        finally { await o.page.close() }
      })
    }
  })
})
