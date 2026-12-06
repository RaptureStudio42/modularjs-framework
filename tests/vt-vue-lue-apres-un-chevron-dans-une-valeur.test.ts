// `:viewTransition` sur une `<@view>` se lit après un attribut dont la valeur contient `>` (entre guillemets simples ou doubles, ou
// dans une expression `{…}`) : la vue reçoit son data-mjs-vt, une forme refusée garde le message propre à la vue, comme sans ce `>` ;
// sur une balise ordinaire, le nom de morph et le refus restent les mêmes
import assert from 'node:assert/strict'
import { transpile } from '../src/transpiler/index.js'
import { t } from '../src/messages/index.js'
import { SCRIPT } from './helpers/composants-pieges.js'

type Issue = { code?: string, err?: string }

// la balise compilée du cas (la vue ou la balise ordinaire), pour le message d'un échec
const balise = (code: string): string => (code.match(/<(?:metamjs-view|div)\b(?:'[^']*'|"[^"]*"|[^'">])*>/) ?? [code.slice(0, 300)])[0]

// issue d'une compilation : le code, ou le message de son refus
async function issue(src: string): Promise<Issue> {
  try {
    return { code: String(((await transpile(SCRIPT + src + '\n', { moduleName: 'vueChevron' })) as any).output) }
  }
  catch (e) {
    return { err: String((e as Error).message) }
  }
}

// l'attribut écrit avant le mot : avec un `>` dans sa valeur, puis le même sans `>` (témoin)
const AVANT: Array<[string, string]> = [
  ["title='a > b'", "title='ab'"],
  ['title="a > b"', 'title="ab"'],
  ['data-x={1 > 0}', 'data-x={1}']
]

// chaque forme de `:viewTransition` sur une `<@view>`, et ce qu'elle donne
const SUR_VUE: Array<[string, string, (r: Issue) => void]> = [
  ['.cube', 'data-mjs-vt="cube", jamais un nom de morph', (r) => {
    assert.ok(r.code?.includes("data-mjs-vt='cube'"), r.err ?? balise(r.code))
    assert.ok(!r.code.includes('view-transition-name'), 'la vue reçoit un nom de morph au lieu de sa transition')
  }],
  ['.cube={ dir: left }', 'data-mjs-vt avec ses options', (r) => {
    assert.ok(r.code?.includes("data-mjs-vt='cube=&#123; dir: left &#125;'"), r.err ?? balise(r.code))
  }],
  ['="zoom"', 'refusée, message de la vue', (r) => {
    assert.ok(r.err?.includes(t('transpiler.viewtransition-old-shape-view', { label: ':viewTransition', val: 'zoom', nameOnly: 'zoom' })), r.err ?? 'la construction passe')
  }],
  ['', 'forme nue refusée, message de la vue', (r) => {
    assert.ok(r.err?.includes(t('transpiler.viewtransition-bare-on-view', { label: ':viewTransition' })), r.err ?? 'la construction passe')
  }]
]

// chaque forme de `:viewTransition` sur une balise ordinaire, et ce qu'elle donne
const SUR_BALISE: Array<[string, string, (r: Issue) => void]> = [
  ['.hero', 'nom de morph', (r) => {
    assert.match(r.code ?? r.err, /setProperty\('view-transition-name', [^)]*\)/)
    assert.ok(r.code.includes('hero') && !r.code.includes('data-mjs-vt'), balise(r.code))
  }],
  ['="hero"', 'refusée', (r) => {
    assert.ok(r.err?.includes(t('transpiler.viewtransition-old-shape', { val: 'hero' })), r.err ?? 'la construction passe')
  }]
]

describe('`:viewTransition` lu après une valeur qui contient `>`', function () {
  this.timeout(60000)

  describe('sur une <@view>', () => {
    for (const [avec, sans] of AVANT) {
      for (const [forme, donne, attendu] of SUR_VUE) {
        it(`<@view main ${avec} :viewTransition${forme}> : ${donne}`, async () => attendu(await issue(`<@view main ${avec} :viewTransition${forme}></@view>`)))
        it(`témoin sans \`>\` : <@view main ${sans} :viewTransition${forme}> : ${donne}`, async () => attendu(await issue(`<@view main ${sans} :viewTransition${forme}></@view>`)))
      }
    }
  })

  describe('sur une balise ordinaire', () => {
    for (const [avec, sans] of AVANT) {
      for (const [forme, donne, attendu] of SUR_BALISE) {
        it(`<div ${avec} :viewTransition${forme}> : ${donne}`, async () => attendu(await issue(`<div ${avec} :viewTransition${forme}></div>`)))
        it(`témoin sans \`>\` : <div ${sans} :viewTransition${forme}> : ${donne}`, async () => attendu(await issue(`<div ${sans} :viewTransition${forme}></div>`)))
      }
    }
  })
})
