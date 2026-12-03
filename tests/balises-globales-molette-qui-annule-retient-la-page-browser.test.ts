// Molette réelle (`page.mouse.wheel`) sur une page qui défile, Chromium et Firefox : `<@window @wheel={e.preventDefault()}>`
// retient le défilement de la page. Le navigateur rend passif d'office un écouteur `wheel`, `touchstart` ou `touchmove` posé
// sans réglage sur la fenêtre, le document, `<html>` ou `<body>` (son annulation ne ferait rien) : la balise globale le pose avec
// `{ passive: false }` quand son attribut annule. Le témoin, qui n'annule pas, laisse la page défiler
// moteurs exigés : chromium firefox

import assert from 'node:assert/strict'
import { terminateSharedWorkerPool } from '../src/bundler/index.js'
import { moteurPresent, compilerScript, ouvrirPage, type Moteur } from './helpers/navigateurs-compiles.js'

const SOURCES: Record<string, string> = {
  'tst-bgma-annule.mjs': "<@window @wheel={e.preventDefault(); window.__vus.push('annule')}/>\n<p class=\"p\">x</p>\n",
  'tst-bgma-temoin.mjs': "<@window @wheel={window.__vus.push('temoin')}/>\n<p class=\"p\">x</p>\n",
}

// une page haute de 5 000 px, le composant en tête
const corps = (nom: string): string => `<style>.long { height: 5000px }</style><mjs-tst-bgma-${nom}></mjs-tst-bgma-${nom}><div class="long"></div>`

describe('balises globales : `<@window @wheel>` qui annule retient la page (navigateurs réels)', function () {
  this.timeout(120000)
  let script = ''

  before(async () => {
    script = await compilerScript('balises-globales-molette', SOURCES)
  })

  after(async () => {
    await terminateSharedWorkerPool()
  })

  // la page du composant `nom` montée, un cran de molette, puis le défilé de la page et les gestionnaires appelés
  const molette = async (moteur: Moteur, nom: string): Promise<{ defile: number, vus: string[], erreurs: string[] }> => {
    const { browser, page, erreurs } = await ouvrirPage(moteur, corps(nom), script)
    try {
      await page.evaluate('window.__vus = []')
      // attente par lectures et pauses : rien ne tourne image par image juste avant le geste
      for (let i = 0; i < 100; i++) {
        if (await page.evaluate(`!!document.querySelector('mjs-tst-bgma-${nom}')?._mjs_is_mounted`)) break
        await page.waitForTimeout(100)
      }
      await page.waitForTimeout(300)
      await page.mouse.move(200, 200)
      await page.mouse.wheel(0, 300)
      await page.waitForTimeout(800)
      return { defile: await page.evaluate('window.scrollY'), vus: await page.evaluate('window.__vus'), erreurs }
    }
    finally {
      await browser.close()
    }
  }

  for (const moteur of ['chromium', 'firefox'] as Moteur[]) {
    it(`${moteur} : le gestionnaire qui annule retient la page, le témoin la laisse défiler`, async function () {
      if (!(await moteurPresent(moteur))) { this.skip(); return }
      const annule = await molette(moteur, 'annule')
      assert.ok(annule.vus.includes('annule'), 'gestionnaire appelé')
      assert.equal(annule.defile, 0, 'page défilée malgré l\'annulation')
      const temoin = await molette(moteur, 'temoin')
      assert.ok(temoin.vus.includes('temoin'), 'gestionnaire du témoin appelé')
      assert.ok(temoin.defile > 0, 'page du témoin restée en place')
      assert.deepEqual([...annule.erreurs, ...temoin.erreurs], [])
    })
  }
})
