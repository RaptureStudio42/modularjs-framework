// Par la réserve d'ouvriers, un module de script importé par un composant se compile à la demande de ce composant, avant l'étape des
// modules de compile() ; ses avertissements s'écrivaient à l'arrivée de l'ouvrier, dans l'ordre où les ouvriers finissent, qui change
// d'une construction à l'autre. Ils attendent désormais le début de l'étape des modules et s'écrivent par ordre des chemins : cinq
// constructions du même projet écrivent la même console, chaque ligne une fois, les mêmes lignes qu'en direct (fil principal, sous le
// seuil)
//
// Huit composants citent chacun leur module : la boucle des composants en compile huit à la fois, les huit modules partent ensemble
// dans les ouvriers. Le premier par son chemin est le plus long à compiler : par les ouvriers, il finit après les autres

import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mjsTmp } from './helpers/tmp.js'
import { Bundler, terminateSharedWorkerPool } from '../src/bundler/index.js'

type Construction = { erreurs: string[], lignes: string[] }

// un module qui écrit du code après un `return` : un avertissement [lint.unreachable] ; `taille` fonctions devant le rendent plus long à compiler
const inaccessible = (nom: string, taille: number) => [...Array.from({ length: taille }, (_, i) => `export f${i} := (n) -> n + ${i}`), `export ${nom} := ->`, '  return 1', "  console.log 'jamais'"].join('\n') + '\n'

const MODULES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']

// le projet construit au même endroit et dans le même dossier de sortie : ses erreurs, ses lignes [lint.unreachable] dans leur ordre
async function construire(src: string, out: string, limite: number): Promise<Construction> {
  const journal = [console.log, console.warn, console.error]
  const lignes  = [] as string[]
  rmSync(out, { recursive: true, force: true })
  console.log  = console.error = () => {}
  console.warn = (...a: unknown[]) => { lignes.push(a.map(String).join(' ')) }
  try {
    const b: any  = new Bundler({ sourceDir: src, outputDir: out, manifestPath: join(out, 'bundle.js'), inlineTranspileLimit: limite } as any)
    const st: any = await b.compile()
    await b.close()
    return { erreurs: st.errors.map((e: any) => String(e?.message ?? e)), lignes: lignes.filter(l => l.includes('[lint.unreachable]')) }
  }
  finally {
    ;[console.log, console.warn, console.error] = journal
  }
}

// la lettre du module de chaque ligne, dans l'ordre de la console
const ordre = (c: Construction) => c.lignes.map(l => /'([a-h])-module/.exec(l)?.[1] ?? '?').join('')

describe('construction — avertissements des modules demandés par un composant : la même console à chaque construction', function () {
  this.timeout(240000)
  let direct: Construction
  const parOuvriers = [] as Construction[]

  before(async () => {
    const racine = mjsTmp('ordre-modules')
    const src    = join(racine, 'src')
    mkdirSync(src, { recursive: true })
    for (const nom of MODULES) {
      writeFileSync(join(src, `${nom}-module.civet.mjs`), inaccessible(nom, nom === 'a' ? 1500 : 200))
      writeFileSync(join(src, `p-${nom}.mjs`), `@import { ${nom} } '${nom}-module.civet.mjs'\n<p>{${nom}()}</p>\n`)
    }
    direct = await construire(src, join(racine, 'out'), 999)
    for (let i = 0; i < 5; i++) parOuvriers.push(await construire(src, join(racine, 'out'), 0))
  })
  after(async () => { await terminateSharedWorkerPool() })

  it('cinq constructions par les ouvriers écrivent la même console', () => {
    for (const c of [direct, ...parOuvriers]) assert.deepEqual(c.erreurs, [])
    const ordres = parOuvriers.map(ordre)
    assert.deepEqual(ordres, ordres.map(() => ordres[0]), `ordre des modules dans chacune des cinq consoles : ${ordres.join(' / ')}`)
    for (const c of parOuvriers) assert.deepEqual(c.lignes, parOuvriers[0].lignes)
  })

  it('par ordre des chemins, chaque ligne une fois : les mêmes lignes qu’en direct, aucune perdue', () => {
    assert.equal(direct.lignes.length, MODULES.length, direct.lignes.join('\n'))
    for (const c of parOuvriers) {
      assert.equal(ordre(c), MODULES.join(''), `ordre des modules : ${ordre(c)}`)
      assert.deepEqual([...c.lignes].sort(), [...direct.lignes].sort())
    }
  })
})
