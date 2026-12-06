// avec la réserve d'ouvriers (projet au-dessus du seuil, forcé ici par `inlineTranspileLimit: 0`), un module de script (`.civet.mjs`),
// une classe globale (`Nom.class.mjs`) et une bibliothèque (`.civet`) se compilent dans un ouvrier, comme un composant : le fil
// principal n'appelle plus Civet pour eux — compté en enveloppant l'adaptateur Civet de ce fil, celui du test (un ouvrier a le sien).
// Leur sortie reste celle de la compilation dans le fil principal (sous le seuil), à l'octet ; un module refusé garde son message, la
// bibliothèque qui affecte un nom jamais déclaré reste refusée ; les avertissements des modules gardent leur texte, dans l'ordre de leurs
// fichiers, quel que soit l'ordre où les ouvriers finissent

import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { Bundler, terminateSharedWorkerPool } from '../src/bundler/index.js'
import { adapters } from '../src/languages/index.js'
import { SOURCES } from './helpers/classes-globales.js'

type Construction = { erreurs: string[], publies: Record<string, string>, lignes: string[], ici: string[] }

// les fichiers publiés, nom (`node/` compris) et contenu
function publies(dossier: string, base = dossier): Record<string, string> {
  const vus = {} as Record<string, string>
  for (const f of readdirSync(dossier).sort()) {
    const chemin = join(dossier, f)
    if (statSync(chemin).isDirectory()) Object.assign(vus, publies(chemin, base))
    else vus[chemin.slice(base.length + 1)] = readFileSync(chemin, 'utf8')
  }
  return vus
}

// le même projet jetable construit deux fois, au même endroit et dans le même dossier de sortie (son nom entre dans les adresses
// publiées) : dans le fil principal (`direct`), puis par les ouvriers ; de chacune, ses erreurs, ses fichiers publiés et son manifeste,
// les lignes écrites, les fichiers que Civet a compilés dans ce fil
async function deuxFois(fichiers: Record<string, string>): Promise<{ direct: Construction, ouvriers: Construction }> {
  const racine = mkdtempSync(join(tmpdir(), 'modules-ouvriers-'))
  const src    = join(racine, 'src')
  for (const [nom, texte] of Object.entries(fichiers)) {
    mkdirSync(dirname(join(src, nom)), { recursive: true })
    writeFileSync(join(src, nom), texte)
  }
  const construire = async (limite: number): Promise<Construction> => {
    const out     = join(racine, 'out')
    const journal = [console.log, console.warn, console.error]
    const civet   = adapters.civet
    const compile = civet.compileToJs
    const ici     = [] as string[]
    const lignes  = [] as string[]
    civet.compileToJs = function(source, opts) {
      ici.push(String(opts?.fileName))
      return compile.call(this, source, opts)
    }
    rmSync(out, { recursive: true, force: true })
    console.log  = console.error = () => {}
    console.warn = (...a: unknown[]) => { lignes.push(a.map(String).join(' ')) }
    try {
      const b: any  = new Bundler({ sourceDir: src, outputDir: out, manifestPath: join(out, 'bundle.js'), inlineTranspileLimit: limite } as any)
      const st: any = await b.compile()
      await b.close()
      return { erreurs: st.errors.map((e: any) => String(e?.message ?? e)), publies: publies(out), lignes, ici }
    }
    finally {
      civet.compileToJs = compile
      ;[console.log, console.warn, console.error] = journal
    }
  }
  try {
    const direct = await construire(999)
    return { direct, ouvriers: await construire(0) }
  }
  finally {
    rmSync(racine, { recursive: true, force: true })
  }
}

// un module qui écrit du code après un `return` : un avertissement [lint.unreachable] ; `taille` fonctions devant le rendent long à compiler
const inaccessible = (nom: string, taille: number) => [...Array.from({ length: taille }, (_, i) => `export f${i} := (n) -> n + ${i}`), `export ${nom} := ->`, '  return 1', "  console.log 'jamais'"].join('\n') + '\n'

const PROJET: Record<string, string> = {
  ...SOURCES,
  'date.civet':       'export plus := (a, b) -> a + b\n',
  'p-date.mjs':       "@import { plus } 'date.civet'\n<p>{plus(1, 2)}</p>\n",
  'a-lent.civet.mjs': inaccessible('a', 1500),
  'b-vite.civet.mjs': inaccessible('b', 0),
  'c-vite.civet.mjs': inaccessible('c', 0),
}
const COMPILES = ['App.class.mjs', 'Card.class.mjs', 'brand.civet.mjs', 'date.civet', 'a-lent.civet.mjs', 'b-vite.civet.mjs', 'c-vite.civet.mjs']

// quatre affectations sans déclaration, comme la bibliothèque d'une appli qui cassait au navigateur
const FAUTIVE = ['export pathAdd = (d, ans) ->', '  r = new Date(d.getTime())', '  r.setFullYear(r.getFullYear() + ans) if ans', '  r', '', 'export f = -> pathAdd(new Date(2020, 0, 15), 6).getFullYear()', ''].join('\n')

const REFUSES: Record<string, string> = {
  'refus.civet.mjs': "import x from './ailleurs.js'\nexport y := x\n",
  'casse.civet.mjs': 'export z := (\n',
  'date.civet':      FAUTIVE,
  'p-date.mjs':      "@import { f } 'date.civet'\n<p>{f()}</p>\n",
  'autre.mjs':       '<p>autre</p>\n',
}

describe('construction — modules de script, classes et bibliothèques compilés par les ouvriers', function () {
  this.timeout(240000)
  let projet: { direct: Construction, ouvriers: Construction }
  let refus: { direct: Construction, ouvriers: Construction }

  before(async () => {
    projet = await deuxFois(PROJET)
    refus  = await deuxFois(REFUSES)
  })
  after(async () => { await terminateSharedWorkerPool() })

  it('par les ouvriers, Civet ne compile dans le fil principal ni un module, ni une classe, ni une bibliothèque', () => {
    for (const nom of COMPILES) assert.ok(projet.direct.ici.includes(nom), `en direct, ${nom} passe par Civet dans ce fil (le compte est juste) : ${projet.direct.ici.join(', ')}`)
    assert.deepEqual(projet.ouvriers.ici.filter(nom => COMPILES.includes(nom)), [], 'compilés dans le fil principal malgré la réserve d’ouvriers')
  })

  it('sortie identique à l’octet en direct et par les ouvriers : modules, classes (sortie node/ comprise), bibliothèque, manifeste', () => {
    assert.deepEqual(projet.direct.erreurs, [])
    assert.deepEqual(projet.ouvriers.erreurs, [])
    assert.ok(Object.keys(projet.direct.publies).some(f => f === 'node/App.js'), Object.keys(projet.direct.publies).join(', '))
    assert.deepEqual(projet.ouvriers.publies, projet.direct.publies)
  })

  it('les avertissements des modules : même texte, dans l’ordre de leurs fichiers, même quand le premier finit le dernier', () => {
    const avertis = (c: Construction) => c.lignes.filter(l => l.includes('[lint.unreachable]'))
    assert.equal(avertis(projet.direct).length, 3, projet.direct.lignes.join('\n'))
    assert.deepEqual(avertis(projet.direct).map(l => /'([a-c])-/.exec(l)?.[1]), ['a', 'b', 'c'])
    assert.deepEqual(avertis(projet.ouvriers), avertis(projet.direct))
  })

  it('un module refusé (import natif, texte que Civet ne lit pas) : le même message par les ouvriers', () => {
    for (const nom of ['refus.civet.mjs', 'casse.civet.mjs']) assert.equal(refus.direct.erreurs.filter(e => e.includes(nom)).length, 1, refus.direct.erreurs.join('\n'))
    assert.deepEqual(refus.ouvriers.erreurs, refus.direct.erreurs)
  })

  it('la bibliothèque qui affecte un nom jamais déclaré reste refusée par les ouvriers, avec le même message', () => {
    const siennes = (c: Construction) => c.erreurs.filter(e => e.includes('date.civet'))
    assert.equal(siennes(refus.direct).length, 1, refus.direct.erreurs.join('\n'))
    assert.match(siennes(refus.direct)[0], /\br\b/)
    assert.deepEqual(siennes(refus.ouvriers), siennes(refus.direct))
  })
})
