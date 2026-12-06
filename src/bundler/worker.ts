// bundler/worker — worker_threads pour parallélisation du `transpile()`.
//
// Le profilage a montré que 66% du temps de compilation est passé dans
// `transpile()` (Civet parser + analyzer + generator). Comme JS est
// single-threaded, `Promise.all` ne donne PAS de parallélisme CPU réel —
// on a besoin de worker_threads.
//
// Architecture :
//   - Master (Bundler) : maintient l'état partagé (cache, mangleCache,
//     manifest, partialDependents). Pour chaque `.mjs` à compiler :
//       1. Pre-résout les `µasset('...')` litéraux (cf. preResolveAssets)
//       2. Submit au pool : `{ type: 'transpile', content, opts, preResolved }`
//       3. Reçoit `{ output, data }` du worker
//       4. Fait resolveMagicAssets (post-compile pour les cas dynamiques)
//       5. Fait minify (séquentiel — mangleCache partagé esbuild)
//       6. Écrit le fichier hashé
//
//   - Worker (ce fichier) : reçoit le message, prend la langue des messages du
//     master (le thread a son propre catalogue, resté en français), puis délègue
//     à `transpileFromMsg` (transpile-msg.ts), partagé avec le chemin « dans le
//     processus principal » que le master emprunte sous le seuil de fichiers —
//     une seule définition de l'appel à `transpile()` et de la projection du
//     TranspileData.
//   - Un module de script ou une classe (`{ type: 'script-module' }`) : la partie pure de
//     sa compilation (pré-passe, Civet, analyses), aiguillée par `transpileFromMsg` vers
//     `Bundler.scriptModuleFromMsg` ; ses effets reviennent avec le résultat.
//
// Gain mesuré attendu : ~2.4× sur build prod 474 fichiers (41.5s → ~17s).

import { parentPort } from 'node:worker_threads'
import { transpileFromMsg, type TranspileMsg } from './transpile-msg.js'
import type { ScriptModuleMsg } from './index.js'
import { t, setMessagesLang } from '../messages/index.js'

if (!parentPort) {
  throw new Error(t('bundler.worker.parent-port-missing'))
}

parentPort.on('message', async (msg: TranspileMsg | ScriptModuleMsg) => {
  // vidage (cf. WorkerPool.flush) : une marque sur chacune des deux sorties de ce fil — elle y suit tout ce qu'il a déjà écrit, et le
  // pool, qui la voit passer, sait que ces lignes sont arrivées
  if ((msg as { type: string }).type === 'flush') {
    const { mark } = msg as unknown as { mark: string }
    process.stdout.write(mark)
    process.stderr.write(mark)
    return
  }
  if (msg.type !== 'transpile' && msg.type !== 'script-module') {
    parentPort!.postMessage({
      id: (msg as { id: number }).id,
      ok: false,
      error: `Unknown message type: ${(msg as any).type}`,
    })
    return
  }

  // accusé de début : le délai du pool part d'ici, ni de l'envoi ni de l'attente du démarrage de ce thread (cf. worker-pool.ts)
  parentPort!.postMessage({ id: msg.id, started: true })

  if (msg.lang) setMessagesLang(msg.lang)

  try {
    const result = await transpileFromMsg(msg)
    parentPort!.postMessage({ id: msg.id, ok: true, result })
  } catch (e: any) {
    parentPort!.postMessage({
      id: msg.id,
      ok: false,
      error: e?.message ?? String(e),
      stack: e?.stack,
    })
  }
})
