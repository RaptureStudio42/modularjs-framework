// `mjs build --prod` d'un projet de plusieurs composants : leurs minifications partent ensemble (plusieurs appels à esbuild en vol),
// chacune avec un cache des noms courts où ses propriétés internes ont déjà leur nom — aucune n'y crée de nom pendant qu'une autre
// est en vol ; la première unité de l'ordre, qui introduit ces noms, garde son tour ; reprise avec `.mangle-cache.json` : toutes
// ensemble, aucun nom créé, mêmes octets que la construction d'avant

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mjsTmp } from './helpers/tmp.js'
import { files, write } from './helpers/construction-cache.js'

const MJS    = fileURLToPath(new URL('../bin/mjs', import.meta.url))
const CONFIG = { sourceDir: 'app/modularjs', outputDir: 'public/modularjs', manifestPath: 'public/modularjs/bundle.js', urlPrefix: '/modularjs' }
const NAMES  = ['un', 'deux', 'trois', 'quatre', 'cinq', 'six', 'sept', 'huit', 'neuf', 'dix']

interface Call { overlapped: boolean, created: number }
interface Traced { status: number, out: string, calls: Call[] }

// dix composants de même forme : le premier de l'ordre introduit les propriétés internes, les autres n'en introduisent aucune
function project(label: string): string {
  const root = mjsTmp(label)
  for (const name of NAMES) write(join(root, `app/modularjs/${name}.mjs`), `<script>\n$n = 1\n$titre = '${name}'\n</script>\n<button @click={$n++}>{$titre} {$n}</button>\n`)
  write(join(root, 'mjs.config.json'), `${JSON.stringify(CONFIG, null, 2)}\n`)
  return root
}

// module chargé avant la commande, sur le fil principal : l'import d'esbuild passe par une enveloppe (fichier écrit dans le projet)
// dont chaque appel à transform qui reçoit un cache des noms courts ajoute une ligne à `trace` à son retour — `overlapped` : un autre
// appel de ce genre a été en vol pendant le sien ; `created` : noms que le cache rendu a de plus que celui donné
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
    '  const call = { overlapped: active.size > 0 }',
    '  for (const other of active) other.overlapped = true',
    '  active.add(call)',
    '  try {',
    '    const result  = await real.transform(input, options)',
    '    const created = Object.keys(result.mangleCache ?? {}).length - Object.keys(options.mangleCache).length',
    `    appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ overlapped: call.overlapped, created }) + '\\n')`,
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

describe('mjs build --prod : les minifications des unités partent ensemble, noms courts fixés d\'avance', function () {
  this.timeout(300_000)

  it('sans cache des noms : plusieurs minifications en vol, aucune n\'y crée de nom ; celle qui introduit les noms garde son tour', function () {
    const done = traced(project('minif-ensemble-froid'), 'froid')
    assert.equal(done.status, 0, done.out)
    const together = done.calls.filter(call => call.overlapped)
    assert.ok(together.length >= 2, `minifications en vol ensemble : ${together.length} sur ${done.calls.length}`)
    assert.deepEqual(together.filter(call => call.created !== 0), [], 'une minification en vol avec une autre a créé un nom court')
    assert.ok(done.calls.some(call => call.created > 0 && !call.overlapped), 'aucune minification n\'a introduit les noms courts seule')
  })

  it('reprise avec .mangle-cache.json : toutes ensemble, aucun nom créé, mêmes octets que la construction d\'avant', function () {
    const root  = project('minif-ensemble-reprise')
    const place = join(root, 'public/modularjs')
    const first = traced(root, 'premier')
    assert.equal(first.status, 0, first.out)
    const before = files(place)
    const again  = traced(root, 'second')
    assert.equal(again.status, 0, again.out)
    const together = again.calls.filter(call => call.overlapped)
    assert.ok(together.length >= 2, `minifications en vol ensemble : ${together.length} sur ${again.calls.length}`)
    assert.deepEqual(again.calls.filter(call => call.created !== 0), [], 'une minification a créé un nom court alors que le cache les avait tous')
    const after = files(place)
    assert.deepEqual([...after.keys()], [...before.keys()])
    for (const [rel, data] of before) assert.ok(data.equals(after.get(rel)!), `différent : ${rel}`)
  })
})
