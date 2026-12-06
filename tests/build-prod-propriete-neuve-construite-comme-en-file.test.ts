// `mjs build --prod` d'un projet qui a déjà son `.mangle-cache.json` : un composant ajouté introduit une propriété `_mjs_*` neuve —
// champ ou méthode de classe écrits après un champ sans point-virgule, champ nu, forme abrégée d'un nom lié au milieu d'un objet —
// la construction réussit, chacun minifié une fois, à son tour ; la suivante les minifie avec les autres sans créer de nom. Puis, par
// l'API, le filet : une propriété que le relevé du code ne voit pas (nom écrit avec une séquence d'échappement) fait créer un nom à
// esbuild dans une copie figée du cache des noms ; le composant est rejoué à son rang sur le cache des noms, avant celui d'après qui
// introduit un nom, et la sortie est celle d'une construction dont chaque minification prend ce cache, une à la fois, dans l'ordre

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Bundler, terminateSharedWorkerPool } from '../src/bundler/index.js'
import { mjsTmp } from './helpers/tmp.js'
import { files, write } from './helpers/construction-cache.js'

const MJS    = fileURLToPath(new URL('../bin/mjs', import.meta.url))
const CONFIG = { sourceDir: 'app/modularjs', outputDir: 'public/modularjs', manifestPath: 'public/modularjs/bundle.js', urlPrefix: '/modularjs' }
const BASE   = '<script>\n$n = 1\n$titre = \'a\'\n</script>\n<button @click={$n++}>{$titre} {$n}</button>\n'
// NOM : la propriété neuve du composant
const FORMS: Record<string, string> = {
  'champ-apres-champ':   'window.__f = class {\n  a = 1\n  NOM = 2\n}',
  'methode-apres-champ': 'window.__f = class {\n  a = 1\n  NOM() { return 2 }\n}',
  'champ-nu':            'window.__f = class {\n  a\n  NOM\n}',
  'champ-apres-appel':   'window.__f = class {\n  a = String(1)\n  NOM = 2\n}',
  'champ-apres-chaine':  'window.__f = class {\n  a = \'x\'\n  NOM = 2\n}',
  'abregee-liee-milieu': 'const NOM = 1\nwindow.__f = { a: 1, NOM, b: 2 }',
}

const component = (code: string, text: string): string => `<script lang="js">\n${code}\n</script>\n<p>${text}</p>\n`
const added     = (form: string): string => component(FORMS[form].replaceAll('NOM', '_mjs_neuf_' + form.replaceAll('-', '_')), form)

interface Call { file: string, overlapped: boolean, created: number }
interface Traced { status: number, out: string, calls: Call[] }

// module chargé avant la commande, sur le fil principal : l'import d'esbuild passe par une enveloppe (fichier écrit dans le projet)
// dont chaque appel à transform qui reçoit un cache des noms courts ajoute une ligne à `trace` à son retour — `file` : le fichier
// minifié ; `overlapped` : un autre appel de ce genre a été en vol pendant le sien ; `created` : noms que le cache rendu a de plus
function transformTracer(root: string, trace: string): string {
  const real    = JSON.stringify(pathToFileURL(createRequire(import.meta.url).resolve('esbuild')).href)
  const wrapper = join(root, 'esbuild-trace.mjs')
  write(wrapper, [
    `import * as real from ${real}`,
    `export * from ${real}`,
    `import { appendFileSync } from 'node:fs'`,
    'const active = new Set()',
    'export async function transform(input, options) {',
    '  if (!options?.mangleCache) return real.transform(input, options)',
    '  const call = { file: options.sourcefile, overlapped: active.size > 0, created: 0 }',
    '  for (const other of active) other.overlapped = true',
    '  active.add(call)',
    '  try {',
    '    const result = await real.transform(input, options)',
    '    call.created = Object.keys(result.mangleCache ?? {}).length - Object.keys(options.mangleCache).length',
    `    appendFileSync(${JSON.stringify(trace)}, JSON.stringify(call) + '\\n')`,
    '    return result',
    '  }',
    '  finally {',
    '    active.delete(call)',
    '  }',
    '}',
    '',
  ].join('\n'))
  const url    = JSON.stringify(pathToFileURL(wrapper).href)
  const source = [
    `import { registerHooks } from 'node:module'`,
    `import { isMainThread } from 'node:worker_threads'`,
    `if (isMainThread) registerHooks({ resolve: (specifier, context, next) => specifier === 'esbuild' && context.parentURL !== ${url} ? { url: ${url}, shortCircuit: true } : next(specifier, context) })`,
  ].join('\n')
  return 'data:text/javascript,' + encodeURIComponent(source)
}

function traced(root: string, label: string): Traced {
  const trace = join(root, `appels-${label}.jsonl`)
  const run   = spawnSync(process.execPath, ['--import', transformTracer(root, trace), MJS, 'build', '--root', root, '--prod'], { encoding: 'utf-8', env: { ...process.env, NO_COLOR: '1' }, maxBuffer: 64 * 1024 * 1024 })
  const calls = existsSync(trace) ? readFileSync(trace, 'utf-8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Call) : []
  return { status: run.status ?? -1, out: `${run.stdout ?? ''}\n${run.stderr ?? ''}`, calls }
}

describe('mjs build --prod : propriété neuve d\'un composant ajouté à un projet qui a déjà son .mangle-cache.json', function () {
  this.timeout(300_000)

  it('six formes : la construction réussit, chaque composant ajouté minifié une fois, à son tour ; la suivante les minifie avec les autres, sans créer de nom', function () {
    const root  = mjsTmp('propriete-neuve-formes')
    const place = join(root, 'public/modularjs')
    write(join(root, 'mjs.config.json'), `${JSON.stringify(CONFIG, null, 2)}\n`)
    write(join(root, 'app/modularjs/a.mjs'), BASE)
    const first = traced(root, 'premier')
    assert.equal(first.status, 0, first.out)
    assert.ok(existsSync(join(place, '.mangle-cache.json')), 'aucun .mangle-cache.json après la première construction')
    for (const form of Object.keys(FORMS)) write(join(root, `app/modularjs/z-${form}.mjs`), added(form))
    const grown = traced(root, 'ajout')
    assert.equal(grown.status, 0, grown.out)
    for (const form of Object.keys(FORMS)) {
      const calls = grown.calls.filter(call => call.file === `z-${form}.mjs`)
      assert.equal(calls.length, 1, `z-${form}.mjs minifié ${calls.length} fois`)
      assert.ok(calls[0].created > 0 && !calls[0].overlapped, `z-${form}.mjs : son nom neuf n'a pas été créé à son tour, seul`)
    }
    const before = files(place)
    const again  = traced(root, 'suivant')
    assert.equal(again.status, 0, again.out)
    assert.deepEqual(again.calls.filter(call => call.created !== 0), [], 'un nom créé alors que le cache les avait tous')
    assert.ok(again.calls.filter(call => call.overlapped).length >= 2, 'moins de deux minifications en vol ensemble')
    const after = files(place)
    assert.deepEqual([...after.keys()], [...before.keys()])
    for (const [rel, data] of before) assert.ok(data.equals(after.get(rel)!), `différent : ${rel}`)
  })
})

interface Minification { file: string, frozen: boolean, rejected: boolean, start: number, end: number }
interface ApiBuild { errors: string[], log: Minification[], out: Map<string, Buffer> }

// construction de production par l'API, partie du `.mangle-cache.json` donné (aucun : sans) ; chaque minification différée notée —
// copie figée reçue, rejetée, ordre de départ et de fin ; `inTurn` : chacune prend le cache des noms lui-même, que son verrou fait
// passer une à la fois, dans l'ordre : une construction toute en file
async function apiBuild(root: string, names: Buffer | undefined, inTurn: boolean): Promise<ApiBuild> {
  const place = join(root, 'public/modularjs')
  rmSync(place, { recursive: true, force: true })
  if (names !== undefined) write(join(place, '.mangle-cache.json'), names)
  const here = process.cwd()
  process.chdir(root)
  try {
    const log: Minification[] = []
    let clock                 = 0
    const b: any              = new Bundler({ sourceDir: join(root, 'app/modularjs'), outputDir: place, manifestPath: join(place, 'bundle.js'), urlPrefix: '/modularjs', env: 'prod', minify: true } as any)
    const flush               = b.flushPendingMinifyTasks
    b.flushPendingMinifyTasks = async function (withCached: boolean): Promise<void> {
      for (const task of this.pendingMinifyTasks) {
        const minify = task.minify
        task.minify  = async (frozen?: Record<string, string | false>): Promise<unknown> => {
          const entry = { file: task.file === undefined ? task.stem : basename(task.file), frozen: frozen !== undefined && !inTurn, rejected: true, start: clock++, end: -1 }
          log.push(entry)
          try {
            const minified = await minify(inTurn ? undefined : frozen)
            entry.rejected = false
            return minified
          }
          finally {
            entry.end = clock++
          }
        }
      }
      return flush.call(this, withCached)
    }
    const done = await b.compile()
    await b.close()
    return { errors: done.errors.map((e: Error) => e.message), log, out: files(place) }
  }
  finally {
    process.chdir(here)
  }
}

describe('construction de production par l\'API : nom créé dans une copie figée du cache des noms, rejoué en file', function () {
  this.timeout(300_000)
  after(async () => { await terminateSharedWorkerPool() })

  it('le composant dont le relevé ne voit pas la propriété neuve est rejoué à son rang ; mêmes octets qu\'une construction toute en file', async function () {
    const root = mjsTmp('nom-cree-copie-figee')
    write(join(root, 'package.json'), '{"name":"essai","private":true}\n')
    write(join(root, 'app/modularjs/a.mjs'), BASE)
    const first = await apiBuild(root, undefined, false)
    assert.deepEqual(first.errors, [])
    const names = readFileSync(join(root, 'public/modularjs/.mangle-cache.json'))
    // m : propriété écrite avec une séquence d'échappement, que le relevé ne voit pas ; z, après lui : propriété neuve écrite en clair
    write(join(root, 'app/modularjs/m.mjs'), component('window.__m = (o) => o.\\u005fmjs_neuf_m', 'm'))
    write(join(root, 'app/modularjs/z.mjs'), component('window.__z = (o) => o._mjs_neuf_z', 'z'))
    for (const form of Object.keys(FORMS)) write(join(root, `app/modularjs/z-${form}.mjs`), added(form))
    const inTurn = await apiBuild(root, names, true)
    assert.deepEqual(inTurn.errors, [])
    const built = await apiBuild(root, names, false)
    assert.deepEqual(built.errors, [])
    const m = built.log.filter(entry => entry.file === 'm.mjs')
    assert.deepEqual(m.map(entry => [entry.frozen, entry.rejected]), [[true, true], [false, false]], 'm.mjs : pas une copie figée rejetée puis un rejeu sur le cache des noms')
    const z = built.log.filter(entry => entry.file === 'z.mjs')
    assert.deepEqual(z.map(entry => entry.frozen), [false], 'z.mjs : pas minifié une fois, à son tour')
    assert.ok(z[0].start > m[1].end, 'z.mjs a introduit son nom avant le rejeu de m.mjs')
    for (const form of Object.keys(FORMS)) assert.deepEqual(built.log.filter(entry => entry.file === `z-${form}.mjs`).map(entry => entry.frozen), [false], `z-${form}.mjs : pas minifié une fois, à son tour`)
    const cache = JSON.parse(built.out.get('.mangle-cache.json')!.toString('utf-8')) as Record<string, string | false>
    assert.ok(typeof cache._mjs_neuf_m === 'string' && typeof cache._mjs_neuf_z === 'string', JSON.stringify(cache))
    assert.deepEqual([...built.out.keys()], [...inTurn.out.keys()])
    for (const [rel, data] of inTurn.out) assert.ok(data.equals(built.out.get(rel)!), `différent d'une construction toute en file : ${rel}`)
  })
})
