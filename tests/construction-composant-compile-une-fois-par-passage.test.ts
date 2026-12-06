// Une construction compile chaque composant une fois : demandé APRÈS la fin de sa compilation, au cours du même passage de
// compile() (cité par un parent qui démarre tard, ou repris par la boucle des composants après qu'un parent l'a fait compiler),
// il rend la sortie déjà faite, sans repasser par le chemin froid (transpilation, minification). La dédup des compilations EN VOL
// (compileWithDedup) ne couvrait pas ce cas : la compilation finie était oubliée, la demande suivante la refaisait, pour la même
// sortie.
//
// Le cas se provoque sans course : la boucle des composants en compile au plus 8 à la fois (PARALLEL_LIMIT) ; huit parents qui
// citent les deux enfants par µasset() ne finissent qu'après eux, donc les entrées suivantes de la boucle ne démarrent qu'une fois
// les enfants compilés, et les redemandent.

import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { mjsTmp } from './helpers/tmp.js'
import { Bundler, terminateSharedWorkerPool } from '../src/bundler/index.js'

function makeProject(prefix: string) {
  const root   = mjsTmp(prefix)
  const srcDir = join(root, 'src')
  mkdirSync(srcDir, { recursive: true })
  return { srcDir, outDir: join(root, 'out'), manifest: join(root, 'bundle.js') }
}

// huit parents, chacun cite les fichiers donnés par µasset()
function writeParents(srcDir: string, cited: string[]): void {
  for (let i = 1; i <= 8; i++) writeFileSync(join(srcDir, `m${i}.mjs`), ['<script lang="coffee">', ...cited.map((f, j) => `  p${j} = µasset('${f}')`), '</script>', `<p>${cited.map((_, j) => `{p${j}}`).join(' ')}</p>`].join('\n'))
}

// les appels de la méthode `name` de ce Bundler, comptés par nom de fichier
function countCalls(bundler: Bundler, name: string): Map<string, number> {
  const counts   = new Map<string, number>()
  const original = (bundler as any)[name].bind(bundler)
  ;(bundler as any)[name] = (file: string, ...rest: any[]) => {
    counts.set(basename(file), (counts.get(basename(file)) ?? 0) + 1)
    return original(file, ...rest)
  }
  return counts
}

describe('construction — un composant compilé une fois par passage de compile()', function () {
  this.timeout(30000)

  after(async () => {
    await terminateSharedWorkerPool()
  })

  it("un composant demandé après la fin de sa compilation, dans le même passage, n'est pas recompilé", async function () {
    const { srcDir, outDir, manifest } = makeProject('compile-une-fois')
    writeFileSync(join(srcDir, 'a-enfant.mjs'), '<p>enfant du debut</p>')
    writeFileSync(join(srcDir, 'z-enfant.mjs'), '<p>enfant de la fin</p>')
    writeParents(srcDir, ['a-enfant.mjs', 'z-enfant.mjs'])

    const bundler = new Bundler({ sourceDir: srcDir, outputDir: outDir, manifestPath: manifest })
    const cold    = countCalls(bundler, 'compileMjsCold')
    const stats   = await bundler.compile()
    assert.equal(stats.errors.length, 0, stats.errors.map(e => e.message).join('\n'))
    const twice = [...cold].filter(([, n]) => n > 1).map(([f, n]) => `${f} : ${n} fois`)
    assert.deepEqual(twice, [], `chaque composant se compile une fois par passage ; compilés plus d'une fois : ${twice.join(', ')}`)
    assert.equal(cold.size, 10, `les dix composants passent au chemin froid : ${[...cold.keys()].join(', ')}`)
    await bundler.close()
  })

  it("un composant compilé d'abord à la demande d'un parent écrit son avertissement lint.a11y une fois, ni perdu ni répété", async function () {
    const { srcDir, outDir, manifest } = makeProject('compile-une-fois-a11y')
    writeFileSync(join(srcDir, 'a-enfant.mjs'), '<p>enfant du debut</p>')
    writeFileSync(join(srcDir, 'z-enfant.mjs'), '<p>enfant de la fin</p>\n<input type="text">')
    writeParents(srcDir, ['a-enfant.mjs', 'z-enfant.mjs'])

    const bundler = new Bundler({ sourceDir: srcDir, outputDir: outDir, manifestPath: manifest, colorsEnabled: false })
    // la pile de chaque compilation de l'enfant au chemin froid : la première doit venir d'un parent (resolveOneAsset)
    const stacks   = [] as string[]
    const original = (bundler as any).compileMjsCold.bind(bundler)
    ;(bundler as any).compileMjsCold = (file: string, ...rest: any[]) => {
      if (basename(file) === 'z-enfant.mjs') {
        const limit           = Error.stackTraceLimit
        Error.stackTraceLimit = 50
        stacks.push(new Error().stack ?? '')
        Error.stackTraceLimit = limit
      }
      return original(file, ...rest)
    }
    const written = [] as string[]
    const warn    = console.warn
    console.warn  = (...args: unknown[]) => { written.push(args.map(String).join(' ')) }
    const stats   = await bundler.compile().finally(() => { console.warn = warn })
    assert.equal(stats.errors.length, 0, stats.errors.map(e => e.message).join('\n'))
    assert.match(stacks[0] ?? '', /resolveOneAsset/, "l'enfant est compilé d'abord à la demande d'un parent")
    const lines = written.filter(l => l.includes('z-enfant') && l.endsWith('[lint.a11y]'))
    assert.equal(lines.length, 1, `l'avertissement de l'enfant s'écrit une fois : ${lines.length} fois\n${lines.join('\n')}`)
    await bundler.close()
  })

  it('deux passages de suite sur le même Bundler (comme mjs dev) : le composant changé entre eux est recompilé au second', async function () {
    const { srcDir, outDir, manifest } = makeProject('compile-deux-passages')
    const child = join(srcDir, 'a-enfant.mjs')
    writeFileSync(child, '<p>enfant du premier passage</p>')
    writeFileSync(join(srcDir, 'z-enfant.mjs'), '<p>enfant de la fin</p>')
    writeParents(srcDir, ['a-enfant.mjs', 'z-enfant.mjs'])

    const bundler = new Bundler({ sourceDir: srcDir, outputDir: outDir, manifestPath: manifest })
    const stats1  = await bundler.compile()
    assert.equal(stats1.errors.length, 0, stats1.errors.map(e => e.message).join('\n'))
    const cold = countCalls(bundler, 'compileMjsCold')
    writeFileSync(child, '<p>enfant du second passage</p>')
    const stats2 = await bundler.compile()
    assert.equal(stats2.errors.length, 0, stats2.errors.map(e => e.message).join('\n'))
    assert.ok((cold.get('a-enfant.mjs') ?? 0) >= 1, `le composant changé est recompilé au second passage : ${[...cold.keys()].join(', ')}`)
    const path = stats2.manifest['a-enfant']
    assert.notEqual(path, stats1.manifest['a-enfant'], 'le second passage publie la nouvelle sortie du composant changé')
    assert.match(readFileSync(join(outDir, basename(path)), 'utf-8'), /enfant du second passage/)
    await bundler.close()
  })

  it("une compilation en échec n'est pas gardée : la demande suivante du même passage la refait", async function () {
    const { srcDir, outDir, manifest } = makeProject('compile-echec-refait')
    writeFileSync(join(srcDir, 'a-casse.mjs'), ['<script lang="coffee">', "  path = µasset('absent.png')", '</script>', '<p>{path}</p>'].join('\n'))
    writeParents(srcDir, ['a-casse.mjs'])

    const bundler = new Bundler({ sourceDir: srcDir, outputDir: outDir, manifestPath: manifest })
    const tries   = countCalls(bundler, '_compileMjsInner')
    const stats   = await bundler.compile()
    assert.ok(stats.errors.length > 0, 'le composant cassé fait échouer la construction')
    assert.ok((tries.get('a-casse.mjs') ?? 0) >= 2, `demandé après son échec, le composant est recompilé : ${tries.get('a-casse.mjs') ?? 0} fois`)
    await bundler.close()
  })
})
