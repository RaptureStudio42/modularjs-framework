// La compilation d'un module de script, d'une classe ou d'une bibliothèque (Civet) laisse sa mémoire dans l'ouvrier qui l'a faite :
// faite par les huit ouvriers, elle grossissait chacun d'eux, et le pic de mémoire d'une grosse construction montait d'un cinquième à un tiers.
// Ces tâches sont donc réservées aux premiers ouvriers du pool (`submit(msg, only)`) : elles ne vont qu'à eux, les autres tâches
// (les composants) vont à tous, et une tâche réservée qui attend son tour ne retient jamais une tâche libre

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { mjsTmp } from './helpers/tmp.js'
import { WorkerPool } from '../src/bundler/worker-pool.js'
import { Bundler, terminateSharedWorkerPool } from '../src/bundler/index.js'

// nombre d'ouvriers réservés aux modules de script par le bundler
const RESERVES = 1

// faux worker, même protocole que worker.ts : répond, après `msg.ms` millisecondes, le numéro de son fil
function echo(dir: string): string {
  const path = join(dir, 'echo.mjs')
  writeFileSync(path, "import { parentPort, threadId } from 'node:worker_threads'\nparentPort.on('message', (msg) => { setTimeout(() => parentPort.postMessage({ id: msg.id, ok: true, result: threadId }), msg.ms ?? 5) })\n")
  return path
}

describe('réserve d’ouvriers — modules de script réservés aux premiers ouvriers', function () {
  this.timeout(120000)
  after(async () => { await terminateSharedWorkerPool() })

  it('une tâche réservée aux premiers workers ne va qu’à eux ; une tâche libre va à tous', async () => {
    const pool = new WorkerPool(4, { workerPath: echo(mjsTmp('pool-reserve')) })
    try {
      const reservees = await Promise.all(Array.from({ length: 12 }, () => pool.submit<number>({ type: 'essai', ms: 20 }, 1)))
      const libres    = await Promise.all(Array.from({ length: 12 }, () => pool.submit<number>({ type: 'essai', ms: 20 })))
      assert.equal(new Set(reservees).size, 1, `tâches réservées au premier worker, faites par les fils ${[...new Set(reservees)].join(', ')}`)
      assert.ok(new Set(libres).size > 1, `tâches libres, faites par les fils ${[...new Set(libres)].join(', ')}`)
    }
    finally {
      await pool.terminate()
    }
  })

  it('une tâche réservée qui attend son tour ne retient pas une tâche libre', async () => {
    const pool = new WorkerPool(2, { workerPath: echo(mjsTmp('pool-reserve')) })
    try {
      const fini   = [] as string[]
      const longue = pool.submit<number>({ type: 'essai', ms: 400 }, 1).then(() => fini.push('réservée 1'))
      const suite  = pool.submit<number>({ type: 'essai', ms: 5 }, 1).then(() => fini.push('réservée 2'))
      const libre  = pool.submit<number>({ type: 'essai', ms: 5 }).then(() => fini.push('libre'))
      await Promise.all([longue, suite, libre])
      assert.deepEqual(fini, ['libre', 'réservée 1', 'réservée 2'])
    }
    finally {
      await pool.terminate()
    }
  })

  it('par la réserve, les modules de script ne vont qu’aux premiers ouvriers, les composants à tous', async () => {
    const racine = mjsTmp('modules-reserves')
    const src    = join(racine, 'src')
    mkdirSync(src, { recursive: true })
    for (let i = 0; i < 12; i++) {
      writeFileSync(join(src, `m${i}.civet.mjs`), `export f${i} := (n) -> n + ${i}\n`)
      writeFileSync(join(src, `p${i}.mjs`), `<p>composant ${i}</p>\n`)
    }
    const fils     = new Map<string, Set<number>>()
    const original = (WorkerPool.prototype as any).dispatch
    ;(WorkerPool.prototype as any).dispatch = function (w: any, task: any) {
      const type = String(task.msg.type)
      if (!fils.has(type)) fils.set(type, new Set())
      fils.get(type)!.add(w.threadId)
      return original.call(this, w, task)
    }
    try {
      const b: any  = new Bundler({ sourceDir: src, outputDir: join(racine, 'out'), manifestPath: join(racine, 'out', 'bundle.js'), inlineTranspileLimit: 0 } as any)
      const st: any = await b.compile()
      await b.close()
      assert.deepEqual(st.errors, [])
    }
    finally {
      ;(WorkerPool.prototype as any).dispatch = original
    }
    const modules    = fils.get('script-module') ?? new Set()
    const composants = fils.get('transpile') ?? new Set()
    assert.equal(modules.size > 0 && modules.size <= RESERVES, true, `modules de script compilés par ${modules.size} ouvriers`)
    assert.ok(composants.size > RESERVES, `composants compilés par ${composants.size} ouvriers`)
  })
})
