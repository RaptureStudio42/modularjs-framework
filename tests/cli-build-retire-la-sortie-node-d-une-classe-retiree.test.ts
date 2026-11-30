// `mjs build` : une classe globale retirée des sources perd aussi sa sortie pour Node (`node/<Classe>.js`, nom fixe), avec et sans le
// cache, en développement, en production et en `"js": "bundle"` ; la ligne de la purge la nomme, le registre des sorties ne la cite
// plus. Une copie laissée par une version qui ne notait pas ces fichiers se reconnaît à sa première ligne. Jamais touchés : un fichier
// posé à la main, un nom qui n'a pas la forme d'une classe, un sous-dossier, un lien symbolique, la sortie d'une classe encore là ;
// `"prune": false` et une construction en erreur ne retirent rien

import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mjsTmp } from './helpers/tmp.js'
import { build, gaps, write } from './helpers/construction-cache.js'

const CONFIG = { sourceDir: 'app/modularjs', outputDir: 'public/modularjs', manifestPath: 'public/modularjs/bundle.js', defaultScriptLang: 'civet' }
// première ligne de la sortie pour Node d'une classe, la même dans toutes les versions qui l'écrivent
const HEAD   = 'const µ = globalThis.µ ??= {}'

// un composant qui lit µKeep.N et µProbe.LIMIT, les deux classes, un dossier node_modules (le cache s'y écrit)
function project(label: string, config: Record<string, unknown> = {}): string {
  const root = mjsTmp(label)
  write(join(root, 'app/modularjs/hello.mjs'), '<p>{µKeep.N} {µProbe.LIMIT}</p>\n')
  write(join(root, 'app/modularjs/engine/Keep.class.mjs'), 'class Keep\n  N = 3\n')
  write(join(root, 'app/modularjs/engine/Probe.class.mjs'), 'class Probe\n  LIMIT = 5\n')
  write(join(root, 'mjs.config.json'), `${JSON.stringify({ ...CONFIG, ...config }, null, 2)}\n`)
  mkdirSync(join(root, 'node_modules'))
  return root
}

// Probe.class.mjs retiré des sources, et sa lecture
function dropProbe(root: string): void {
  rmSync(join(root, 'app/modularjs/engine/Probe.class.mjs'))
  write(join(root, 'app/modularjs/hello.mjs'), '<p>{µKeep.N}</p>\n')
}

const node     = (root: string, name: string): string => join(root, 'public/modularjs/node', name)
const registry = (root: string): any => JSON.parse(readFileSync(join(root, 'public/modularjs/.mjs-outputs.json'), 'utf-8'))
// la sortie de la commande nomme ce fichier dans la liste de la purge
const named    = (out: string, file: string): boolean => new RegExp(`^ *– ${file.replace(/\./g, '\\.')}$`, 'm').test(out)

// construit, retire Probe, reconstruit avec les mêmes arguments : node/Probe.js part et la commande le nomme, node/Keep.js reste à
// l'octet, le registre ne cite plus que Keep.js
function removedScene(root: string, args: string[]): void {
  const first = build(root, args)
  assert.equal(first.status, 0, first.out)
  assert.ok(existsSync(node(root, 'Probe.js')), first.out)
  const noted = registry(root).nodeClasses
  const keep  = readFileSync(node(root, 'Keep.js'))
  dropProbe(root)
  const again = build(root, args)
  assert.equal(again.status, 0, again.out)
  assert.ok(!existsSync(node(root, 'Probe.js')), `node/Probe.js resté :\n${again.out}`)
  assert.ok(keep.equals(readFileSync(node(root, 'Keep.js'))), 'node/Keep.js changé')
  assert.ok(named(again.out, 'node/Probe.js'), again.out)
  assert.deepEqual(registry(root).nodeClasses, ['Keep.js'])
  assert.deepEqual(noted, ['Keep.js', 'Probe.js'])
}

describe('mjs build : la sortie node/ d\'une classe retirée part avec elle', function () {
  this.timeout(300_000)

  it('développement : node/Probe.js part, nommé par la purge, node/Keep.js reste', function () {
    removedScene(project('node-purge-dev'), [])
  })

  it('sous --cache, le premier build écrivant le cache', function () {
    removedScene(project('node-purge-cache'), ['--cache'])
  })

  it('production sous --cache', function () {
    removedScene(project('node-purge-prod-cache'), ['--prod', '--cache'])
  })

  it('--cache=verify après le retrait : aucun écart, node/Probe.js part', function () {
    // préfixe d'URL fixe : la construction complète faite dans un autre dossier donne les mêmes noms
    const root  = project('node-purge-verifie', { urlPrefix: '/modularjs' })
    const first = build(root, ['--cache'])
    assert.equal(first.status, 0, first.out)
    dropProbe(root)
    const checked = build(root, ['--cache=verify'])
    assert.equal(checked.status, 0, checked.out)
    assert.match(checked.out, /^cache vérifié : /m, checked.out)
    assert.ok(!existsSync(node(root, 'Probe.js')), `node/Probe.js resté :\n${checked.out}`)
    assert.ok(named(checked.out, 'node/Probe.js'), checked.out)
    assert.deepEqual(registry(root).nodeClasses, ['Keep.js'])
    const full = build(root, ['--output', join(root, 'complet'), '--manifest', join(root, 'complet/bundle.js')])
    assert.equal(full.status, 0, full.out)
    assert.deepEqual(gaps(join(root, 'public/modularjs'), join(root, 'complet')), [])
  })

  for (const ending of ['\n', '\r\n']) {
    it(`copie d'une version d'avant (registre sans nodeClasses, fins de ligne ${JSON.stringify(ending)}) : reconnue à sa première ligne, elle part`, function () {
      const root  = project('node-purge-version-avant')
      const first = build(root, [])
      assert.equal(first.status, 0, first.out)
      const old = registry(root)
      delete old.nodeClasses
      writeFileSync(join(root, 'public/modularjs/.mjs-outputs.json'), `${JSON.stringify(old, null, 2)}\n`)
      const text = readFileSync(node(root, 'Probe.js'), 'utf-8')
      assert.equal(text.split('\n', 1)[0], HEAD)
      writeFileSync(node(root, 'Probe.js'), text.replace(/\n/g, ending))
      dropProbe(root)
      const again = build(root, [])
      assert.equal(again.status, 0, again.out)
      assert.ok(!existsSync(node(root, 'Probe.js')), `node/Probe.js resté :\n${again.out}`)
      assert.ok(named(again.out, 'node/Probe.js'), again.out)
      assert.deepEqual(registry(root).nodeClasses, ['Keep.js'])
    })
  }

  it('jamais touchés : fichier posé à la main, nom hors forme, sous-dossier, lien symbolique, classe encore là que plus rien ne cite', function () {
    const root = project('node-purge-jamais-touches')
    write(join(root, 'app/modularjs/extra.mjs'), '<p>extra</p>\n')
    const first = build(root, [])
    assert.equal(first.status, 0, first.out)
    const mine: Record<string, string> = {
      'Outil.js':     '// outil à moi\nexport const N = 1\n',
      'outil.js':     `${HEAD}\nexport const N = 2\n`,
      'lib/Probe.js': `${HEAD}\nexport const N = 3\n`
    }
    for (const [name, text] of Object.entries(mine)) write(node(root, name), text)
    write(join(root, 'cible.js'), `${HEAD}\nexport const N = 4\n`)
    symlinkSync(join(root, 'cible.js'), node(root, 'Lien.js'))
    const probe = readFileSync(node(root, 'Probe.js'))
    // extra.mjs retiré : la purge a de quoi tourner ; Probe.class.mjs reste, plus rien ne le cite
    rmSync(join(root, 'app/modularjs/extra.mjs'))
    write(join(root, 'app/modularjs/hello.mjs'), '<p>{µKeep.N}</p>\n')
    const again = build(root, [])
    assert.equal(again.status, 0, again.out)
    assert.match(again.out, /^ *– extra-[0-9a-z]{5}\.js$/m, `la purge n'a pas tourné :\n${again.out}`)
    for (const [name, text] of Object.entries(mine)) assert.equal(readFileSync(node(root, name), 'utf-8'), text, `node/${name} touché`)
    assert.ok(lstatSync(node(root, 'Lien.js')).isSymbolicLink(), 'node/Lien.js retiré')
    assert.equal(readFileSync(join(root, 'cible.js'), 'utf-8'), `${HEAD}\nexport const N = 4\n`)
    assert.ok(probe.equals(readFileSync(node(root, 'Probe.js'))), 'node/Probe.js d\'une classe encore là touché')
  })

  it('node/ lien symbolique vers un autre dossier : rien n\'y est retiré', function () {
    const root  = project('node-purge-lien-dossier')
    const other = join(root, 'ailleurs')
    write(join(other, 'Ancien.js'), `${HEAD}\nancien\n`)
    mkdirSync(join(root, 'public/modularjs'), { recursive: true })
    symlinkSync(other, join(root, 'public/modularjs/node'))
    const first = build(root, [])
    assert.equal(first.status, 0, first.out)
    dropProbe(root)
    const again = build(root, [])
    assert.equal(again.status, 0, again.out)
    assert.ok(lstatSync(join(root, 'public/modularjs/node')).isSymbolicLink(), 'node/ reste un lien')
    assert.ok(existsSync(join(other, 'Ancien.js')), `ailleurs/Ancien.js retiré à travers le lien :\n${again.out}`)
    assert.ok(existsSync(join(other, 'Probe.js')), `ailleurs/Probe.js retiré à travers le lien :\n${again.out}`)
    assert.ok(!named(again.out, 'node/Ancien.js') && !named(again.out, 'node/Probe.js'), again.out)
  })

  it('classe renommée (Probe → Sonde) : node/Probe.js part, node/Sonde.js arrive', function () {
    const root  = project('node-purge-renommee')
    const first = build(root, [])
    assert.equal(first.status, 0, first.out)
    rmSync(join(root, 'app/modularjs/engine/Probe.class.mjs'))
    write(join(root, 'app/modularjs/engine/Sonde.class.mjs'), 'class Sonde\n  LIMIT = 5\n')
    write(join(root, 'app/modularjs/hello.mjs'), '<p>{µKeep.N} {µSonde.LIMIT}</p>\n')
    const again = build(root, [])
    assert.equal(again.status, 0, again.out)
    assert.ok(!existsSync(node(root, 'Probe.js')), `node/Probe.js resté :\n${again.out}`)
    assert.ok(existsSync(node(root, 'Sonde.js')), again.out)
    assert.ok(named(again.out, 'node/Probe.js'), again.out)
    assert.deepEqual(registry(root).nodeClasses, ['Keep.js', 'Sonde.js'])
  })

  it('"prune": false : rien ne part', function () {
    const root  = project('node-purge-sans-purge', { prune: false })
    const first = build(root, [])
    assert.equal(first.status, 0, first.out)
    dropProbe(root)
    const again = build(root, [])
    assert.equal(again.status, 0, again.out)
    assert.ok(existsSync(node(root, 'Probe.js')), `node/Probe.js retiré sous "prune": false :\n${again.out}`)
    assert.ok(!named(again.out, 'node/Probe.js'), again.out)
  })

  it('construction en erreur (composant cassé) : rien ne part', function () {
    const root  = project('node-purge-build-en-erreur')
    const first = build(root, [])
    assert.equal(first.status, 0, first.out)
    dropProbe(root)
    write(join(root, 'app/modularjs/broken.mjs'), '<script>\n  x := (\n</script>\n<p>x</p>\n')
    const again = build(root, [])
    assert.notEqual(again.status, 0, again.out)
    assert.ok(existsSync(node(root, 'Probe.js')), `node/Probe.js retiré par une construction en erreur :\n${again.out}`)
    assert.ok(!named(again.out, 'node/Probe.js'), again.out)
  })

  it('"js": "bundle" : node/Probe.js part, nommé par la purge, node/Keep.js reste', function () {
    removedScene(project('node-purge-bundle', { js: 'bundle' }), [])
  })

  it('projet sans classe : le registre n\'a pas de clé nodeClasses', function () {
    const root = mjsTmp('node-purge-sans-classe')
    write(join(root, 'app/modularjs/hello.mjs'), '<p>bonjour</p>\n')
    write(join(root, 'mjs.config.json'), `${JSON.stringify(CONFIG, null, 2)}\n`)
    const made = build(root, [])
    assert.equal(made.status, 0, made.out)
    assert.equal(registry(root).nodeClasses, undefined)
    assert.ok(!existsSync(join(root, 'public/modularjs/node')))
  })
})
