// Firefox, molette réelle (`page.mouse.wheel`) sur une plaque qui défile, dans un composant : `@wheel=grip`, où `grip` est une
// fonction du <script> qui appelle `e.preventDefault()`, retient le défilement (le routeur du composant écoute ce type en non
// passif, le navigateur tient compte de l'annulation) ; le témoin, dont la fonction n'annule pas, défile. Chromium n'est pas mesuré
// ici : il ne tient pas compte d'un écouteur posé sur l'ombre d'un composant pour retenir le défilement, sujet à part
// moteurs exigés : firefox

import assert from 'node:assert/strict'
import { terminateSharedWorkerPool } from '../src/bundler/index.js'
import { moteurPresent, compilerScript, ouvrirPage } from './helpers/navigateurs-compiles.js'

const STYLE = '<style>\n.plaque\n  height: 100px\n  overflow: auto\n.haut\n  height: 1000px\n</style>\n'

const SOURCES: Record<string, string> = {
  'tst-mfna-annule.mjs': `<script>\ngrip = (e) ->\n  window.__vus.push('annule')\n  e.preventDefault()\n</script>\n<div class="plaque" @wheel=grip><div class="haut">x</div></div>\n${STYLE}`,
  'tst-mfna-temoin.mjs': `<script>\nglisse = (e) -> window.__vus.push('temoin')\n</script>\n<div class="plaque" @wheel=glisse><div class="haut">x</div></div>\n${STYLE}`,
}

const CORPS = '<mjs-tst-mfna-annule></mjs-tst-mfna-annule><mjs-tst-mfna-temoin></mjs-tst-mfna-temoin>'

describe('molette dans un composant : une fonction nommée qui annule retient le défilement (Firefox réel)', function () {
  this.timeout(120000)
  let script = ''
  let present = false
  let browser: any
  let page: any
  let erreurs: string[] = []

  before(async function () {
    present = await moteurPresent('firefox')
    if (!present) {
      console.log('  ℹ️  firefox non installé, test sauté. Activer : `npx playwright install firefox`')
      return
    }
    script = await compilerScript('molette-fonction-nommee', SOURCES)
    ;({ browser, page, erreurs } = await ouvrirPage('firefox', CORPS, script))
    await page.evaluate('window.__vus = []')
    // attente par lectures et pauses : rien ne tourne image par image juste avant le geste
    for (let i = 0; i < 100; i++) {
      const pret = await page.evaluate(`['annule', 'temoin'].every((n) => !!window.__trouve(document.querySelector('mjs-tst-mfna-' + n), '.plaque'))`)
      if (pret) break
      await page.waitForTimeout(100)
    }
    await page.waitForTimeout(300)
  })

  after(async () => {
    if (browser) await browser.close()
    await terminateSharedWorkerPool()
  })

  // un cran de molette au milieu de la plaque du composant, puis le défilé de la plaque
  const molette = async (nom: string): Promise<number> => {
    const boite = await page.evaluate(`(() => { const r = window.__trouve(document.querySelector('mjs-tst-mfna-${nom}'), '.plaque').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
    await page.mouse.move(boite.x, boite.y)
    await page.mouse.wheel(0, 120)
    await page.waitForTimeout(800)
    return page.evaluate(`window.__trouve(document.querySelector('mjs-tst-mfna-${nom}'), '.plaque').scrollTop`)
  }

  it('`@wheel=grip` (grip annule) : la plaque ne défile pas', async function () {
    if (!present) { this.skip(); return }
    assert.equal(await molette('annule'), 0, 'plaque défilée malgré l\'annulation')
    assert.ok((await page.evaluate('window.__vus')).includes('annule'), 'gestionnaire appelé')
  })

  it('témoin : `@wheel=glisse` (glisse n\'annule pas), la plaque défile', async function () {
    if (!present) { this.skip(); return }
    assert.ok(await molette('temoin') > 0, 'plaque du témoin restée en place')
    assert.ok((await page.evaluate('window.__vus')).includes('temoin'), 'gestionnaire appelé')
    assert.deepEqual(erreurs, [])
  })
})
