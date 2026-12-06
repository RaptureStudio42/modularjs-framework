// une apostrophe ou un guillemet seul dans une valeur sans guillemets, avant `:viewTransition` d'une `<@view>`, ne s'apparie pas
// avec le guillemet d'un attribut écrit plus loin dans la même balise : la vue garde sa transition, une forme refusée son message ;
// et le motif qui lit ce mot sur la vue prend un temps qui croît comme la balise, accolades sans fermant comprises
import assert from 'node:assert/strict'
import { transpile } from '../src/transpiler/index.js'
import { t } from '../src/messages/index.js'

const SCRIPT = '<script>\n$n = 0\n$s = "x"\n</script>\n'

async function issue(src: string): Promise<{ code?: string, err?: string }> {
  try {
    return { code: String(((await transpile(SCRIPT + src + '\n', { moduleName: 'vueGuillemet' })) as any).output) }
  }
  catch (e) {
    return { err: String((e as Error).message) }
  }
}

// le motif qui lit `:viewTransition` sur une `<@view>`, tel que le compilateur le construit : pris au vol pendant une compilation
async function motifDeLaVue(): Promise<RegExp> {
  const replace = String.prototype.replace
  let motif: RegExp | undefined
  String.prototype.replace = function (this: string, ...args: any[]) {
    if (args[0] instanceof RegExp && args[0].source.startsWith('(<@view\\b') && args[0].source.includes('viewTransition')) motif ??= args[0]
    return (replace as any).apply(this, args)
  } as any
  try {
    await issue('<@view main :viewTransition.cube></@view>')
  }
  finally {
    String.prototype.replace = replace
  }
  assert.ok(motif, 'motif de la vue introuvable')
  return new RegExp(motif.source, motif.flags)
}

// temps d'un passage du motif sur chaque balise, au mieux de 5 lots d'au moins 20 ms, les tailles tour à tour (bruit de la machine
// réparti sur toutes)
function temps(motif: RegExp, balises: string[]): number[] {
  const best = balises.map(() => Infinity)
  for (let tour = 0; tour < 5; tour++) {
    balises.forEach((balise, i) => {
      const t0 = performance.now()
      let n    = 0
      do {
        motif.lastIndex = 0
        motif.exec(balise)
        n++
      } while (performance.now() - t0 < 20)
      best[i] = Math.min(best[i], (performance.now() - t0) / n)
    })
  }
  return best
}

// balises qui grandissent, sans `:viewTransition` (le motif lit tout, puis échoue) : accolades sans fermant dans une valeur, puis
// juste après `=` ; valeurs refermées mêlées de guillemets seuls (témoin)
const FAMILLES: Array<[string, (i: number) => string, number]> = [
  ['accolade sans fermant dans une valeur (data-k=a{b)', (i) => ` data-k${i}=a{b`, 400],
  ['accolade sans fermant juste après = (data-k={b)', (i) => ` data-k${i}={b`, 400],
  ["valeurs refermées et guillemets seuls (témoin)", (i) => ` data-q${i}="a > b" data-r${i}={$n > ${i}} data-s${i}='c' data-t${i}=l'été`, 100]
]

describe('<@view> : un guillemet seul avant :viewTransition ne prend pas celui d\'un attribut plus loin', function () {
  this.timeout(60000)
  for (const balise of [
    "<@view main title=l'accueil :viewTransition.cube data-t='x'>",
    "<@view main title=l'accueil :viewTransition.cube @click='go()'>",
    "<@view main title=l'accueil :viewTransition.cube alt=c'est>",
    '<@view main data-a=5" :viewTransition.cube title="x">'
  ]) {
    it(`${balise} : data-mjs-vt='cube', jamais un nom de morph`, async () => {
      const r = await issue(balise + '</@view>')
      assert.ok(r.code?.includes("data-mjs-vt='cube'"), r.err ?? 'sortie sans data-mjs-vt')
      assert.ok(!r.code.includes('view-transition-name'), 'la vue reçoit un nom de morph')
    })
  }
  it("forme nue après title=l'accueil, alt=c'est plus loin : message de la vue", async () => {
    const r = await issue("<@view main title=l'accueil :viewTransition alt=c'est></@view>")
    assert.ok(r.err?.includes(t('transpiler.viewtransition-bare-on-view', { label: ':viewTransition' })), r.err ?? 'la construction passe')
  })
  it("=\"zoom\" après title=l'accueil, alt=c'est plus loin : message de la vue", async () => {
    const r = await issue("<@view main title=l'accueil :viewTransition=\"zoom\" alt=c'est></@view>")
    assert.ok(r.err?.includes(t('transpiler.viewtransition-old-shape-view', { label: ':viewTransition', val: 'zoom', nameOnly: 'zoom' })), r.err ?? 'la construction passe')
  })

  describe('balise doublée trois fois : le temps du motif suit la taille (au plus ×16 pour ×8, marge du bruit comprise), il ne quadruple plus à chaque fois', () => {
    let motif: RegExp
    before(async () => {
      motif = await motifDeLaVue()
    })
    for (const [nom, attr, m] of FAMILLES) {
      it(nom, () => {
        const balises       = [1, 2, 4, 8].map((k) => '<@view main title="a: b"' + Array.from({ length: k * m }, (_, i) => attr(i)).join('') + ' data-u=x">')
        const [t1, t2, t4, t8] = temps(motif, balises)
        assert.ok(t8 / t1 <= 16, `rapports au plus petit : ×2 → ${(t2 / t1).toFixed(1)}, ×4 → ${(t4 / t1).toFixed(1)}, ×8 → ${(t8 / t1).toFixed(1)}`)
      })
    }
  })
})
