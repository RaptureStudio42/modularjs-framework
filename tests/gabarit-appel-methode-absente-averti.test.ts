// Un appel `@nom(…)` écrit dans le gabarit d'un composant — texte, attribut, gestionnaire d'événement, partiel versé — vers une méthode
// que rien ne donne au composant (ni son <script> ni ses partiels, ni le gabarit lui-même, ni ModularJS, ni la balise HTMLElement) :
// la construction passe, et un avertissement de type methodUnknown le dit, une fois par nom, avec le composant (le fichier à la
// construction), la première ligne qui l'écrit et le nom, au vouvoiement, en français ou en anglais. Sans lui, la page cassait à
// l'appel (« this.total is not a function ») après une construction muette. Aucun avertissement pour une méthode qui existe, ni pour
// un fichier qui peut donner au composant un membre que la construction ne lit pas

import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as acorn from 'acorn'
import * as walk from 'acorn-walk'
import { transpile } from '../src/transpiler/index.js'
import { Bundler, terminateSharedWorkerPool } from '../src/bundler/index.js'
import { findConfig, resolveBundlerOpts } from '../src/bundler/config.js'
import { LINT_SEVERITY } from '../src/diagnostics.js'
import { setMessagesLang } from '../src/messages/index.js'
import { mjsTmp } from './helpers/tmp.js'

const repoRoot  = join(dirname(fileURLToPath(import.meta.url)), '..')
const ETIQUETTE = '[lint.methodUnknown]'

// les avertissements methodUnknown d'un composant compilé seul
const avertissements = async (source: string, opts: Record<string, unknown> = {}): Promise<string[]> =>
  ((await transpile(source, { moduleName: 'essai-total', ...opts })).data.sectionWarnings as string[]).filter((l) => l.includes(ETIQUETTE))

describe('gabarit : appel @nom(…) vers une méthode que le composant n\'a pas', function () {
  this.timeout(60000)

  after(async () => { await terminateSharedWorkerPool() })
  afterEach(() => setMessagesLang('fr'))

  it('{@total()} sans @total : un avertissement qui nomme la méthode, le composant et sa ligne ; la compilation passe', async function () {
    const sortie = await transpile('<div>\n  <p>{@total()}</p>\n</div>\n', { moduleName: 'essai-total' })
    const vus    = (sortie.data.sectionWarnings as string[]).filter((l) => l.includes(ETIQUETTE))
    assert.equal(vus.length, 1, JSON.stringify(vus))
    assert.match(vus[0], /essai-total, ligne 2 : @total\(…\) appelle une méthode que ce composant n'a pas/)
    assert.match(vus[0], /Déclarez @total = -> … dans le <script>, ou corrigez le nom\./)
    assert.match(sortie.output, /\.total\(/)
  })

  it('dans un attribut, entre accolades ou dans un texte entre guillemets : averti, à sa ligne', async function () {
    assert.match((await avertissements('<p title={@total()}>a</p>\n'))[0] ?? '', /ligne 1 : @total\(…\)/)
    assert.match((await avertissements('<p>a</p>\n<p title="Total : {@total()}">a</p>\n'))[0] ?? '', /ligne 2 : @total\(…\)/)
  })

  it('dans un gestionnaire d\'événement : averti, à sa ligne', async function () {
    assert.match((await avertissements('<button @click={@total()}>a</button>\n'))[0] ?? '', /ligne 1 : @total\(…\)/)
    assert.match((await avertissements('<p>a</p>\n<button @click={console.log(@total())}>a</button>\n'))[0] ?? '', /ligne 2 : @total\(…\)/)
  })

  it('deux appels du même nom : un seul avertissement, à la première ligne ; un autre nom absent a le sien', async function () {
    const vus = await avertissements('<p>{@total()}</p>\n<p>{@total() + 1}</p>\n<p>{@moyenne()}</p>\n')
    assert.equal(vus.length, 2, JSON.stringify(vus))
    assert.match(vus[0], /ligne 1 : @total\(…\)/)
    assert.match(vus[1], /ligne 3 : @moyenne\(…\)/)
  })

  it('dans un partiel versé : averti, la ligne citée dans le partiel', async function () {
    const dir = mjsTmp('methode-absente-partiel')
    writeFileSync(join(dir, '_pied.mjs'), '<p>pied</p>\n<p>{@total()}</p>\n')
    const vus = await avertissements('<@include pied>\n', { baseDir: dir })
    assert.equal(vus.length, 1, JSON.stringify(vus))
    assert.match(vus[0], /2 de _pied\.mjs : @total\(…\)/)
  })

  it('messages en anglais : le même avertissement, en anglais, mêmes noms', async function () {
    setMessagesLang('en')
    const vus = await avertissements('<p>{@total()}</p>\n')
    assert.equal(vus.length, 1, JSON.stringify(vus))
    assert.match(vus[0], /essai-total, line 1: @total\(…\) calls a method this component does not have/)
    assert.match(vus[0], /Declare @total = -> … in the <script>, or fix the name\./)
  })

  it('type methodUnknown : un avertissement, avec sa ligne dans la table de docs/32 ; "lint": { "methodUnknown": false } le coupe', async function () {
    assert.equal((LINT_SEVERITY as Record<string, string>).methodUnknown, 'warning')
    assert.match(readFileSync(join(repoRoot, 'docs', '32-cli-et-configuration.md'), 'utf-8'), /^\| `methodUnknown` \| avertissement \|/m)
    assert.deepEqual(await avertissements('<p>{@total()}</p>\n', { lint: { methodUnknown: false } }), [])
  })

  it('mjs build : la construction réussit, l\'avertissement nomme le fichier, la ligne et la méthode', async function () {
    const root = mjsTmp('methode-absente-build')
    mkdirSync(join(root, 'app/modularjs'), { recursive: true })
    writeFileSync(join(root, 'app/modularjs/panier.mjs'), '<div>\n  <p>{@total()}</p>\n</div>\n')
    writeFileSync(join(root, 'mjs.config.json'), JSON.stringify({ sourceDir: 'app/modularjs', outputDir: 'out', manifestPath: 'bundle.js' }))
    const found = findConfig(root)
    assert.ok(found, 'mjs.config.json doit être trouvé')
    const stats = await new Bundler(resolveBundlerOpts(found!.config, root) as any).compile()
    assert.equal(stats.errors.length, 0, stats.errors.map((e) => e.message).join('\n'))
    const vus = stats.warnings.filter((w) => w.includes(ETIQUETTE))
    assert.equal(vus.length, 1, JSON.stringify(stats.warnings))
    assert.match(vus[0], /panier\.mjs/)
    assert.match(vus[0], /ligne 2 : @total\(…\)/)
    assert.ok(readdirSync(join(root, 'out'), { recursive: true }).some((f) => String(f).includes('panier')), 'le composant est écrit')
  })

  it('témoins sans avertissement : la méthode déclarée, @@total, une propriété posée sur le composant, une prop, le cœur et la balise', async function () {
    const temoins = [
      '<script>\n  @total = -> 3\n</script>\n<p>{@total()}</p>\n',
      '<script>\n  @@total = -> 3\n</script>\n<p>{@total()}</p>\n',
      '<script>\n  µmount ->\n    @total = -> 3\n</script>\n<p>{@total()}</p>\n',
      '<script>\n  calculer = -> 3\n  @total = calculer\n</script>\n<p>{@total()}</p>\n',
      '<p>{$total()}</p>\n',
      '@formAssociated\n\n<p>{@checkValidity()}</p>\n',
      '<p>{@querySelector(\'p\')} {@getAttribute(\'id\')} {@closest(\'div\')} {@toString()}</p>\n',
    ]
    for (const source of temoins) assert.deepEqual(await avertissements(source), [], source)
  })

  it('témoins : un nom que le gabarit écrit sans l\'appeler, un appel qui accepte l\'absence, un texte, un commentaire, un <pre>', async function () {
    const temoins = [
      '<button @click={@total = -> 3}>a</button>\n<p>{@total()}</p>\n',
      '<p>{@total?.()}</p>\n',
      '<p>{\'@total()\'}</p>\n<!-- {@total()} -->\n<pre>{@total()}</pre>\n',
      '<p>@total() en texte</p>\n',
    ]
    for (const source of temoins) assert.deepEqual(await avertissements(source), [], source)
  })

  it('témoins : un fichier qui peut donner au composant un membre que la construction ne lit pas n\'est pas averti', async function () {
    const temoins = [
      // nom calculé
      '<script>\n  nom = \'total\'\n  @[nom] = -> 3\n</script>\n<p>{@total()}</p>\n',
      // propriétés versées d'un objet
      '<script>\n  outils = total: -> 3\n  Object.assign @, outils\n</script>\n<p>{@total()}</p>\n',
      // composant laissé à une fonction par le script
      '<script>\n  brancher = (c) -> c.total = -> 3\n  brancher @\n</script>\n<p>{@total()}</p>\n',
      // prototype commun des composants
      '<script module>\n  µ.Element.prototype.total = -> 3\n</script>\n<p>{@total()}</p>\n',
      // composant laissé à une fonction par le gabarit
      '<script>\n  brancher = (c) -> c.total = -> 3\n</script>\n<p>{brancher(@)}{@total()}</p>\n',
    ]
    for (const source of temoins) assert.deepEqual(await avertissements(source), [], source)
    const dir = mjsTmp('methode-absente-partiel-temoin')
    writeFileSync(join(dir, '_outils.mjs'), '<script>\n  @total = -> 3\n</script>\n')
    assert.deepEqual(await avertissements('<@include outils>\n<p>{@total()}</p>\n', { baseDir: dir }), [])
  })

  it('témoin : chaque membre de HTMLElement et de sa chaîne que déclare TypeScript (lib.dom.d.ts), appelé par le gabarit, n\'est pas averti', async function () {
    const dom        = readFileSync(join(dirname(createRequire(import.meta.url).resolve('typescript')), 'lib.dom.d.ts'), 'utf-8')
    const interfaces = new Map<string, { parents: string[], members: Set<string> }>()
    for (const m of dom.matchAll(/^interface (\w+)(?:<[^>\n]*>)?(?: extends ([^{\n]+?))? ?\{\n([\s\S]*?)^\}/gm)) {
      const entry = interfaces.get(m[1]) ?? { parents: [], members: new Set<string>() }
      entry.parents.push(...(m[2] ?? '').split(',').map((s) => s.trim().replace(/<.*$/, '')).filter(Boolean))
      for (const l of m[3].matchAll(/^ {4}(?:readonly )?(?:get |set )?([A-Za-z_$][\w$]*)\??(?:<[^(\n]*>)?[:(]/gm)) entry.members.add(l[1])
      interfaces.set(m[1], entry)
    }
    const membres = new Set<string>()
    const lus     = new Set<string>()
    const lire    = (nom: string): void => {
      const entry = interfaces.get(nom)
      if (!entry || lus.has(nom)) return
      lus.add(nom)
      for (const x of entry.members) membres.add(x)
      for (const p of entry.parents) lire(p)
    }
    lire('HTMLElement')
    assert.ok(membres.size > 300 && membres.has('querySelector') && membres.has('focus'), `relevé de lib.dom.d.ts : ${membres.size}`)
    assert.deepEqual(await avertissements(`<p>{[${[...membres].map((n) => `@${n}(1)`).join(', ')}].length}</p>\n`), [])
  })

  it('témoin : chaque membre que le cœur pose sur toute balise de composant (classe µ.Element, µ.Element.prototype, socle du formulaire), appelé par le gabarit, n\'est pas averti', async function () {
    const dir  = join(repoRoot, 'src', 'runtime')
    const noms = new Set<string>(['init', 'internals', 'form', 'validity', 'validationMessage', 'willValidate', 'checkValidity', 'reportValidity', 'setCustomValidity'])
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts') && !x.endsWith('.d.ts'))) {
      const code = readFileSync(join(dir, f), 'utf-8')
      walk.full(acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' }), (n: any) => {
        if (n.type === 'AssignmentExpression' && n.left.type === 'MemberExpression' && !n.left.computed && code.slice(n.left.object.start, n.left.object.end) === 'µ.Element.prototype') noms.add(n.left.property.name)
        if (/^Class(?:Expression|Declaration)$/.test(n.type) && n.superClass?.type === 'Identifier' && n.superClass.name === 'HTMLElement') for (const m of n.body.body) if (!m.computed && m.key?.name) noms.add(m.key.name)
      })
    }
    const appels = [...noms].filter((n) => !n.startsWith('_mjs'))
    assert.ok(appels.includes('connectedCallback') && appels.includes('isMirror'), appels.join(' '))
    assert.deepEqual(await avertissements(`@formAssociated\n\n<p>{[${appels.map((n) => `@${n}(1)`).join(', ')}].length}</p>\n`), [])
  })

  it('témoin : @ passé à une méthode d\'une classe globale du projet (µOutil.brancher(@), µOutil.f(x, @), µOutil.a.b(@), µ.Outil.f(@), dans µmount, avec ?(…)) n\'est pas averti : la classe peut poser le membre', async function () {
    const classes = { Outil: 'Outil.class.mjs' }
    const sources = [
      '<script>\n  µOutil.brancher(@)\n</script>\n<p>{@total()}</p>\n',
      '<script>\n  µOutil.brancher(1, @)\n</script>\n<p>{@total()}</p>\n',
      '<script>\n  µOutil.outils.brancher(@)\n</script>\n<p>{@total()}</p>\n',
      '<script>\n  µ.Outil.brancher(@)\n</script>\n<p>{@total()}</p>\n',
      '<script>\n  µmount ->\n    µOutil.brancher?(@)\n</script>\n<p>{@total()}</p>\n',
      '<script>\n  new µOutil(@)\n</script>\n<p>{@total()}</p>\n',
      '<script>\n  o = new µOutil({})\n  o.brancher(@)\n</script>\n<p>{@total()}</p>\n',
    ]
    const avertis = [] as string[]
    for (const source of sources) if ((await avertissements(source, { classes })).length > 0) avertis.push(source)
    assert.deepEqual(avertis, [])
  })

  it('@ passé à µ.Nom.f(@) quand Nom n\'est pas une classe du projet : compté comme le cœur, l\'appel absent reste averti', async function () {
    const vus = await avertissements('<script>\n  µ.Autre.brancher(@)\n</script>\n<p>{@total()}</p>\n', { classes: { Outil: 'Outil.class.mjs' } })
    assert.equal(vus.length, 1, JSON.stringify(vus))
  })

  it('mjs build : la classe globale Outil.class.mjs du projet reçoit @ (µOutil.brancher(@)), puis {@total()} : rien n\'est dit', async function () {
    const root = mjsTmp('methode-absente-classe-globale')
    mkdirSync(join(root, 'app/modularjs'), { recursive: true })
    writeFileSync(join(root, 'app/modularjs/Outil.class.mjs'), 'class Outil\n  static brancher(c)\n    c.total = -> 3\n')
    writeFileSync(join(root, 'app/modularjs/panier.mjs'), '<script>\n  µOutil.brancher(@)\n</script>\n<p>{@total()}</p>\n')
    writeFileSync(join(root, 'mjs.config.json'), JSON.stringify({ sourceDir: 'app/modularjs', outputDir: 'out', manifestPath: 'bundle.js' }))
    const found = findConfig(root)
    assert.ok(found, 'mjs.config.json doit être trouvé')
    const stats = await new Bundler(resolveBundlerOpts(found!.config, root) as any).compile()
    assert.equal(stats.errors.length, 0, stats.errors.map((e) => e.message).join('\n'))
    assert.deepEqual(stats.warnings.filter((w) => w.includes(ETIQUETTE)), [])
  })

  // membres de la balise que Chromium 149, Firefox 151 ou Safari 26.5 offrent sans que lib.dom.d.ts les déclare
  const MEMBRES_RECENTS = ['setHTML', 'ariaNotify', 'startViewTransition', 'when', 'pseudo', 'setCapture', 'releaseCapture', 'activeViewTransition', 'cue', 'cuebackground', 'customElementRegistry', 'editContext', 'elementTiming', 'onbeforecopy', 'onbeforecut', 'onbeforeload', 'onbeforepaste', 'onbeforexrselect', 'oncommand', 'oncontentvisibilityautostatechange', 'ondragexit', 'onfocusin', 'onfocusout', 'onmousewheel', 'onmozfullscreenchange', 'onmozfullscreenerror', 'onscrollsnapchange', 'onscrollsnapchanging', 'onsearch', 'onwebkitfullscreenchange', 'onwebkitfullscreenerror', 'onwebkitmouseforcechanged', 'onwebkitmouseforcedown', 'onwebkitmouseforceup', 'onwebkitmouseforcewillbegin', 'scrollLeftMax', 'scrollTopMax', 'virtualKeyboardPolicy', 'webkitdropzone']
  for (const nom of MEMBRES_RECENTS) {
    it(`témoin : @${nom}(…), membre de la balise dans un navigateur récent, n'est pas averti`, async function () {
      assert.deepEqual(await avertissements(`<p>{@${nom}(1)}</p>\n`), [])
    })
  }

  it('un commentaire # dans une accolade : son @nom(…) n\'appelle rien, rien n\'est dit ; un appel écrit avant lui reste averti', async function () {
    assert.deepEqual(await avertissements('<p>{1 # @total()\n}</p>\n'), [])
    assert.deepEqual(await avertissements('<p>{1 # @total()}</p>\n'), [])
    const vus = await avertissements('<p>{@moyenne() # @total()\n}</p>\n')
    assert.equal(vus.length, 1, JSON.stringify(vus))
    assert.match(vus[0], /@moyenne\(…\)/)
  })
})
