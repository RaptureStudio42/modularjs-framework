// `mjs build` (avec ou sans `--cache`, sous `--cache=verify` aussi) et `mjs check` : modules de script, classes et bibliothèques
// compilés au fil principal, comme en 4.1.6 ; sous `--cache=verify`, la construction complète qui vérifie et, en écart, celle refaite
// sur place aussi. Par le premier ouvrier, le pic de mémoire d'une grosse construction à froid montait de 7 à 11 % (grosse application : +0,3 à
// +0,5 Go) ; `mjs dev` les y garde (cf. modules-de-script-reserves-aux-premiers-ouvriers). Relevé par un module chargé avant la CLI
// (`--import`) : chaque message envoyé à un ouvrier, avec son type et le numéro du fil qui le reçoit

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mjsTmp } from './helpers/tmp.js'
import { files, write } from './helpers/construction-cache.js'

const MJS     = fileURLToPath(new URL('../bin/mjs', import.meta.url))
const CONFIG  = { sourceDir: 'app/modularjs', outputDir: 'public/modularjs', manifestPath: 'public/modularjs/bundle.js', urlPrefix: '/modularjs' }
const CHECKED = /^cache vérifié : (\d+) fichiers identiques à l'octet$/m
// 25 modules et 25 composants : au-dessus du seuil de la compilation dans le processus principal (40 fichiers), les ouvriers démarrent
const MODULES = 25

type Construction = { status: number, out: string, fils: number[], composants: number }

// projet jetable, avec un dossier node_modules pour le cache
function projet(prefixe: string): string {
  const racine = mjsTmp(prefixe)
  for (let i = 0; i < MODULES; i++) {
    write(join(racine, 'app/modularjs', `m${i}.civet.mjs`), `export f${i} := (n) -> n + ${i}\n`)
    write(join(racine, 'app/modularjs', `p${i}.mjs`), `<p>composant ${i}</p>\n`)
  }
  write(join(racine, 'mjs.config.json'), `${JSON.stringify(CONFIG, null, 2)}\n`)
  mkdirSync(join(racine, 'node_modules'))
  return racine
}

// `mjs build` (ou `mjs check`) sur le projet ; un module chargé avant la CLI note chaque message envoyé à un ouvrier, une ligne par envoi
// avec son type et le numéro du fil qui le reçoit (dans un ouvrier, il ne fait rien)
function construire(racine: string, args: string[], commande = 'build'): Construction {
  const outils = mjsTmp('releve-ouvriers')
  const releve = join(outils, 'releve.txt')
  const script = join(outils, 'releve.mjs')
  writeFileSync(releve, '')
  writeFileSync(script, `import { Worker, isMainThread } from 'node:worker_threads'\nimport { appendFileSync } from 'node:fs'\nif (isMainThread) {\n  const post = Worker.prototype.postMessage\n  Worker.prototype.postMessage = function (msg, ...rest) {\n    if (typeof msg?.type === 'string') appendFileSync(${JSON.stringify(releve)}, msg.type + ' ' + this.threadId + '\\n')\n    return post.call(this, msg, ...rest)\n  }\n}\n`)
  const run = spawnSync(process.execPath, ['--import', pathToFileURL(script).href, MJS, commande, '--root', racine, ...args], { encoding: 'utf-8', env: { ...process.env, NO_COLOR: '1' }, maxBuffer: 64 * 1024 * 1024 })
  const envois = readFileSync(releve, 'utf-8').split('\n').filter(Boolean).map(l => l.split(' '))
  return { status: run.status ?? -1, out: `${run.stdout ?? ''}\n${run.stderr ?? ''}`, fils: envois.filter(([type]) => type === 'script-module').map(([, fil]) => Number(fil)), composants: envois.filter(([type]) => type === 'transpile').length }
}

describe('mjs build et mjs check — modules de script compilés au fil principal', function () {
  this.timeout(300_000)

  it('mjs build, avec ou sans --cache, sous --cache=verify, et mjs check : les composants vont aux ouvriers, aucun module de script', function () {
    const cas: [string, string[]][] = [['build', []], ['build', ['--cache']], ['build', ['--cache=verify']], ['check', []]]
    for (const [commande, args] of cas) {
      const nom = ['mjs', commande, ...args].join(' ')
      const run = construire(projet(`modules-${commande}`), args, commande)
      assert.equal(run.status, 0, `${nom}\n${run.out}`)
      // au-dessus du seuil : les ouvriers démarrent et compilent les composants
      assert.ok(run.composants >= MODULES, `${nom} : composants envoyés aux ouvriers : ${run.composants}\n${run.out}`)
      if (args[0] === '--cache=verify') assert.match(run.out, CHECKED, run.out)
      assert.deepEqual(run.fils, [], `${nom} : modules envoyés aux ouvriers : ${run.fils.length}, fils ${[...new Set(run.fils)].join(', ')}\n${run.out}`)
    }
  })

  it('--cache=verify en écart : la construction complète et celle refaite sur place gardent aussi leurs modules au fil principal', function () {
    const racine = projet('modules-verify-ecart')
    const cache  = join(racine, 'node_modules/.cache/mjs/build')
    const init   = construire(racine, ['--cache'])
    assert.equal(init.status, 0, init.out)
    // le .js gardé d'un composant, faussé : un dossier de sortie neuf le reprend tel quel, la vérification le voit
    const garde = [...files(join(cache, 'files')).keys()].find(f => /^p0-\w+\.js$/.test(f))
    assert.ok(garde !== undefined, `fichier gardé du composant : ${[...files(join(cache, 'files')).keys()].join(', ')}`)
    appendFileSync(join(cache, 'files', garde), '\n// faussé à la main\n')
    const neuf  = join(racine, 'essai/neuf')
    const ecart = construire(racine, ['--cache=verify', '--output', neuf, '--manifest', join(neuf, 'bundle.js')])
    assert.equal(ecart.status, 1, ecart.out)
    assert.match(ecart.out, /cache jeté/, ecart.out)
    assert.deepEqual(ecart.fils, [], `modules envoyés aux ouvriers sous --cache=verify en écart : ${ecart.fils.length}, fils ${[...new Set(ecart.fils)].join(', ')}\n${ecart.out}`)
  })
})
