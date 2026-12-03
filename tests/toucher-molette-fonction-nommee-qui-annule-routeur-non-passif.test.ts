// Pour `touchstart` / `touchmove` / `wheel`, le routeur d'un composant écoute en passif (le défilement ne l'attend pas) les types
// qu'aucun de ses gestionnaires ne peut annuler : ce sont ceux du 2e argument de `_mjs_bindEvents`. Un gestionnaire peut annuler par
// `.prevent`, par `preventDefault` écrit dans l'attribut, ou par une fonction ou une méthode définie dans le même fichier (`<script>`,
// `<script module>`) que l'attribut nomme et dont la définition appelle `preventDefault`, directement ou par une autre fonction du
// fichier : `@touchmove=grip`, `={grip}`, `=@grip`, la forme nue `@touchmove`, un appel `={grip(e)}` ou `={@grip(e)}`. Écouté en
// passif, son annulation ne ferait rien (le navigateur l'ignore). Ce que la construction ne lit pas reste passif : fonction importée,
// nom du gabarit. Sur les balises globales (`<@window>`, `<@document>`, `<@body>`), dont le navigateur rend ces écouteurs passifs
// d'office, un gestionnaire qui annule dans l'attribut est posé avec `{ passive: false }`

import assert from 'node:assert/strict'
import { transpile } from '../src/transpiler/index.js'

// les types que le routeur du composant écoute en passif : le 2e argument de `_mjs_bindEvents`, vide quand il manque
async function passifs(source: string, moduleName: string): Promise<string[]> {
  const { output } = await transpile(source, { moduleName })
  const m = /this\._mjs_bindEvents\(\{.*?\}(?:, (\[[^\]]*\]))?\);/.exec(output)
  assert.ok(m, 'routeur posé')
  return m[1] ? JSON.parse(m[1]) : []
}

const GRIP = 'grip = (e) -> e.preventDefault()'

describe('toucher et molette : un gestionnaire nommé dont la fonction annule rend son type non passif', () => {
  it('`@touchmove=grip`, grip du <script> qui annule', async () => {
    assert.deepEqual(await passifs(`<script>\n${GRIP}\n</script>\n<div @touchmove=grip>x</div>\n`, 'tmna-reference'), [])
  })

  it('`@touchmove={grip}`', async () => {
    assert.deepEqual(await passifs(`<script>\n${GRIP}\n</script>\n<div @touchmove={grip}>x</div>\n`, 'tmna-accolades'), [])
  })

  it('`@touchmove=@grip` : méthode du composant qui annule', async () => {
    assert.deepEqual(await passifs('<script>\n@grip = (e) -> e.preventDefault()\n</script>\n<div @touchmove=@grip>x</div>\n', 'tmna-methode'), [])
  })

  it('forme nue `@touchmove` : fonction du même nom qui annule', async () => {
    assert.deepEqual(await passifs('<script>\ntouchmove = (e) -> e.preventDefault()\n</script>\n<div @touchmove>x</div>\n', 'tmna-nue-fonction'), [])
  })

  it('forme nue `@touchmove` : méthode du même nom qui annule', async () => {
    assert.deepEqual(await passifs('<script>\n@touchmove = (e) -> e.preventDefault()\n</script>\n<div @touchmove>x</div>\n', 'tmna-nue-methode'), [])
  })

  it('appel `@touchmove={grip(e)}` et `@touchmove={@grip(e)}`', async () => {
    assert.deepEqual(await passifs(`<script>\n${GRIP}\n</script>\n<div @touchmove={grip(e)}>x</div>\n`, 'tmna-appel'), [])
    assert.deepEqual(await passifs('<script>\n@grip = (e) -> e.preventDefault()\n</script>\n<div @touchmove={@grip(e)}>x</div>\n', 'tmna-appel-methode'), [])
  })

  it('annulation par une autre fonction du fichier, deux relais plus loin', async () => {
    const script = 'annule = (e) -> e.preventDefault()\nrelais = (e) -> annule(e)\ngrip = (e) ->\n  relais(e) if e.touches.length > 1'
    assert.deepEqual(await passifs(`<script>\n${script}\n</script>\n<div @touchmove=grip>x</div>\n`, 'tmna-relais'), [])
  })

  it('fonction du <script module>, nommée par l\'attribut ou par une fonction du <script>', async () => {
    const module = '<script module>\nstop = (e) -> e.preventDefault()\nexport function arret(e)\n  e.preventDefault()\n</script>\n'
    assert.deepEqual(await passifs(`${module}<script>\ngrip = (e) -> stop(e)\n</script>\n<div @touchmove=grip @wheel=arret>x</div>\n`, 'tmna-module'), [])
  })

  it('<script lang="js"> (déclaration de fonction, flèche) et <script lang="coffee">', async () => {
    assert.deepEqual(await passifs('<script lang="js">\nfunction grip(e) { e.preventDefault() }\nconst glisse = (e) => grip(e)\n</script>\n<div @touchmove=glisse>x</div>\n', 'tmna-js'), [])
    assert.deepEqual(await passifs(`<script lang="coffee">\n${GRIP}\n</script>\n<div @touchmove=grip>x</div>\n`, 'tmna-coffee'), [])
  })

  it('`@wheel` et `@touchstart` suivent la même règle', async () => {
    assert.deepEqual(await passifs(`<script>\n${GRIP}\n</script>\n<div @wheel=grip>x</div>\n<p @touchstart={grip}>y</p>\n`, 'tmna-molette-depart'), [])
  })
})

describe('toucher et molette : ce que la construction ne voit pas annuler reste passif', () => {
  it('fonction nommée qui n\'annule pas', async () => {
    assert.deepEqual(await passifs('<script>\n$x = 0\nglisse = (e) -> $x = e.touches[0].clientX\n</script>\n<div @touchmove=glisse>x</div>\n', 'tmna-temoin'), ['touchmove'])
  })

  it('fonction importée : la construction ne lit pas un autre fichier', async () => {
    assert.deepEqual(await passifs("<script>\n@import { grip } 'geste'\n</script>\n<div @touchmove=grip>x</div>\n", 'tmna-importee'), ['touchmove'])
  })

  it('nom du gabarit (`{for f in …}`)', async () => {
    assert.deepEqual(await passifs('<script>\n$fs = [(e) -> e.preventDefault()]\n</script>\n{for f in $fs}<div @touchmove=f>x</div>{end}\n', 'tmna-gabarit'), ['touchmove'])
  })

  it('chaque type pour lui-même : `@touchmove` qui annule, `@wheel` qui n\'annule pas', async () => {
    assert.deepEqual(await passifs(`<script>\n${GRIP}\nglisse = (e) -> e.deltaY\n</script>\n<div @touchmove=grip @wheel=glisse>x</div>\n`, 'tmna-par-type'), ['wheel'])
  })

  it('composant sans toucher ni molette : routeur sans 2e argument, même quand une fonction du fichier annule', async () => {
    const { output } = await transpile(`<script>\n${GRIP}\n</script>\n<button @click=grip>x</button>\n`, { moduleName: 'tmna-clic' })
    assert.match(output, /this\._mjs_bindEvents\(\{"click":\{"e1":0\}\}\);/)
  })
})

describe('balises globales : un gestionnaire qui annule dans l\'attribut est posé avec { passive: false }', () => {
  it('`<@window @wheel={e.preventDefault()}>`', async () => {
    const { output } = await transpile('<@window @wheel={e.preventDefault()}/>\n<p>x</p>\n', { moduleName: 'tmna-fenetre' })
    assert.match(output, /window\.addEventListener\('wheel', this\._gl_0, \{ passive: false \}\)/)
  })

  it('`<@document @touchmove=…>` et `<@body @touchstart=…>`', async () => {
    const { output } = await transpile('<@document @touchmove={e.preventDefault() if e.touches.length > 1}/>\n<@body @touchstart={e.preventDefault()}/>\n<p>x</p>\n', { moduleName: 'tmna-document' })
    assert.match(output, /document\.addEventListener\('touchmove', this\._gl_\w+, \{ passive: false \}\)/)
    assert.match(output, /document\.body\.addEventListener\('touchstart', this\._gl_\w+, \{ passive: false \}\)/)
  })

  it('témoins : un gestionnaire qui n\'annule pas, et un type que le navigateur ne rend pas passif, restent sans réglage', async () => {
    const { output } = await transpile('<script>\n$n = 0\n</script>\n<@window @wheel={$n++} @scroll={e.preventDefault()}/>\n<p>{$n}</p>\n', { moduleName: 'tmna-fenetre-temoin' })
    assert.match(output, /window\.addEventListener\('wheel', this\._gl_0\)/)
    assert.match(output, /window\.addEventListener\('scroll', this\._gl_1\)/)
    assert.doesNotMatch(output, /passive/)
  })

  it('limite : une fonction du fichier nommée par une balise globale n\'est pas lue (l\'annulation s\'écrit dans l\'attribut)', async () => {
    const { output } = await transpile(`<script>\n${GRIP}\n</script>\n<@window @wheel=grip/>\n<p>x</p>\n`, { moduleName: 'tmna-fenetre-nommee' })
    assert.match(output, /window\.addEventListener\('wheel', this\._gl_0\)/)
  })
})

describe('toucher et molette : une fonction seulement citée, une chaîne ou la propriété d\'un objet ne rendent pas le type non passif', () => {
  it('fonction qui cite une fonction qui annule sans l\'appeler (`removeEventListener`, rappel rangé)', async () => {
    const script = "touche = (e) -> e.preventDefault()\nferme = -> window.removeEventListener('keydown', touche)\nrappels = []\nrange = -> rappels.push(touche)"
    assert.deepEqual(await passifs(`<script>\n${script}\n</script>\n<div @keydown=touche @wheel=ferme @touchstart=range>x</div>\n`, 'tmna-citee'), ['touchstart', 'wheel'])
  })

  it('`preventDefault` écrit dans une chaîne de la fonction', async () => {
    assert.deepEqual(await passifs("<script>\nglisse = (e) -> console.log('preventDefault')\n</script>\n<div @touchmove=glisse>x</div>\n", 'tmna-chaine'), ['touchmove'])
  })

  it('paramètre qui porte le nom d\'une fonction qui annule', async () => {
    assert.deepEqual(await passifs('<script>\narret = (e) -> e.preventDefault()\nsuivre = (e, arret) -> console.log(arret)\n</script>\n<a @click=arret>x</a>\n<div @touchmove=suivre>x</div>\n', 'tmna-parametre'), ['touchmove'])
  })

  it('attribut qui écrit le nom comme propriété d\'un objet ou dans une chaîne (`menu.ferme()`, `\'menu.ferme\'`)', async () => {
    const script = "ferme = (e) -> e.preventDefault()\nmenu = { ferme: -> null }\n$cle = ''"
    assert.deepEqual(await passifs(`<script>\n${script}\n</script>\n<a href="#" @click=ferme>x</a>\n<div @wheel={menu.ferme()} @touchmove={$cle = 'menu.ferme'}>x</div>\n`, 'tmna-propriete'), ['touchmove', 'wheel'])
  })

  it('toujours lus : un appel par `@nom(…)`, par `nom.call(…)`, depuis un rappel du corps', async () => {
    const script = 'annule = (e) -> e.preventDefault()\n@retient = (e) -> annule(e)\nrelais = (e) -> annule.call(null, e)\ndiffere = (e) -> [e].forEach (x) => annule(x)'
    assert.deepEqual(await passifs(`<script>\n${script}\n</script>\n<div @touchmove={@retient(e)} @wheel=relais @touchstart=differe>x</div>\n`, 'tmna-appels'), [])
  })
})
