// sorties du Bundler : écritures (atomiques, si changées, différées), registre des sorties (`.mjs-outputs.json`), refus d'écrire sur un
// fichier de l'auteur, purge des anciennes empreintes et des orphelins
// fonctions sorties de la classe Bundler, qui garde ses méthodes (mêmes noms, mêmes signatures) et leur passe l'instance : un membre
// privé de la classe s'y lit `bundler['nom']`, et tout appel de méthode passe par l'instance, comme avant la découpe
import { createHash } from 'node:crypto'
import { existsSync, writeFileSync, renameSync, unlinkSync, readdirSync, readFileSync, mkdirSync, statSync, realpathSync, lstatSync, chmodSync, type Dirent, type Stats } from 'node:fs'
import { dirname, basename, join, extname, resolve } from 'node:path'
import { t } from '../messages/index.js'
import { recordedSheets, staleRenderSheets } from '../server/render-outputs.js'
import { NODE_CLASS_HEAD } from './class-files.js'
import { pathInDir, rejectManifestPath } from './config.js'
import type { Bundler, CacheEntry } from './index.js'

/** pruneOrphans() — la famille des noms que LE BUNDLER LUI-MÊME
 * émet : `<base>-<empreinte5>.<ext>` et son `.map` (writeHashed : empreinte courte en base 36), `<base>-<empreinte8>.<ext>`
 * (copies brutes, ou fichiers d'un build d'avant l'empreinte courte), ou une variante
 * d'image `<base>-<largeur>-<empreinte8>.<format>` (image.ts, variantName). Un nom STABLE
 * (bundle.js, mjs-precache.json, card.wide.css…) ne la matche jamais. Aucune des deux formes ne
 * suffit à désigner une sortie du bundler : celle à 5 caractères est celle de n'importe quel mot
 * court (`theme-light.css`, `card-utils.js`), celle à 8 hexadécimaux celle d'un fichier déposé à la
 * main (`vendor-0123abcd.js`). Le ménage exige en plus que le registre la liste (cf. registeredOutputs). */
const HASHED_OUTPUT_RE = /-[a-f0-9]{8}\.[a-z0-9]+(?:\.map)?$/
/** forme d'un fichier à empreinte courte (`<base>-<5 caractères base 36>.<ext>`, `.map` compris) */
const SHORT_HASHED_RE = /-[0-9a-z]{5}\.[a-z0-9]+(?:\.map)?$/
/** nom de la famille qu'écrit le bundler, l'une ou l'autre forme d'empreinte */
const isHashedOutputName = (name: string): boolean => HASHED_OUTPUT_RE.test(name) || SHORT_HASHED_RE.test(name)
/** nom d'un fichier voisin du manifeste (un `.js` ou sa carte) : un nom simple, jamais un chemin ni un nom caché */
const BUNDLE_NEIGHBOR_RE = /^[^/\\\0.][^/\\\0]*\.js(?:\.map)?$/
// empreinte d'une feuille de variante écrite par le build (cf. layoutStylesNoted) : une feuille au contenu changé n'est plus la sienne
export const sheetDigest = (content: string | Buffer): string => createHash('sha256').update(content).digest('hex')
// nom d'une feuille de variante au registre (`<module>.<nom>.css`, cf. layoutStylesNoted) : un nom simple, jamais un chemin ni un fichier caché
const LAYOUT_STYLE_RE = /^[^/\\\0.][^/\\\0]*\.css$/
// nom d'une sortie pour Node d'une classe dans `node/` (`<Classe>.js`) : la forme d'un nom de classe (cf. class-files.collectClasses)
const NODE_CLASS_FILE_RE = /^[A-Z][A-Za-z0-9_]*\.js$/

/**
 * Les fichiers que des builds ont écrits à côté de `manifestPath` quand le fichier unique est coupé en morceaux (module chargé
 * à la demande, code qu'il partage avec le reste), tels que le registre `.mjs-outputs.json` les consigne (clé `chunks`) :
 * noms simples seulement, liste vide si le registre est absent ou illisible. C'est la seule liste de fichiers que le build
 * retire ou que les serveurs servent à côté du manifeste : jamais un nom reconnu à sa forme.
 */
export function bundleNeighborFiles(manifestPath: string): string[] {
  try {
    const registry = JSON.parse(readFileSync(join(dirname(manifestPath), '.mjs-outputs.json'), 'utf-8'))
    return Array.isArray(registry?.chunks) ? registry.chunks.filter((n: unknown): n is string => typeof n === 'string' && BUNDLE_NEIGHBOR_RE.test(n)) : []
  } catch {
    return []
  }
}

/** pruneOrphans() — les assets que le RENDU SERVEUR écrit lui-même dans le dossier de sortie
 * (`writeHashedAsset`, server/ssr-head.ts) : feuille scopée d'un composant sous le mode strict
 * `csp` (`mjs_ssr_style…`), feuille de `<@head>` (`mjs_ssr_head…`), module de la visionneuse
 * (`mjs_viewer_…`). Ils portent la même forme de nom hachée que les sorties du bundler mais ne
 * sortent d'AUCUN `compile()` — un `mjs build` les prendrait donc pour des orphelins et les
 * retirerait juste après que le prérendu les a écrits, laissant les `<link>` des fragments pointer
 * dans le vide. Protégés PAR LEUR NOM, comme le manifeste.
 *
 * Trois familles NOMMÉES, jamais un préfixe large : `mjs_style_…` est le stem des unités que CE
 * bundler émet pour les feuilles PARTAGÉES (`css: 'split'` → un `.js` par feuille, `css: 'lazy'` →
 * un `.css`). L'exempter aurait rendu ces unités-là impurgeables — une feuille retirée du projet
 * laissant son fichier compilé à vie. D'où la famille propre au rendu, `mjs_ssr_style…` : aucune
 * sortie du bundler ne commence par `mjs_ssr`. */
// `mjs_ssr_head` est un nom FIXE (server/ssr-head.ts) — ancré au tiret du suffixe haché
// (`mjs_ssr_head-<empreinte8>.ext`) depuis le 23/09/2026 : un asset PROJET nommé par ex.
// `mjs_ssr_headline-<empreinte8>.png` matchait à tort le préfixe non ancré (trouvé en revue),
// impurgeable pour toujours même orphelin réel. `mjs_ssr_style_`/`mjs_viewer_` gardent, eux, un
// suffixe LIBRE (nom de composant/module choisi par le projet) : un ancrage au tiret ne
// fermerait rien pour eux (le nom réel a lui aussi un tiret avant son empreinte) — la même
// collision résiduelle existe pour ces deux familles, non fermée, faute d'un marqueur qui les
// distinguerait d'un nom de projet coïncidant.
const SERVER_WRITTEN_RE = /^mjs_(?:ssr_style|viewer_)|^mjs_ssr_head-/

// marque des sorties à nom fixe d'une construction qui écrit dans le dossier des sources : première ligne du manifeste et des
// feuilles de mise en page, clé de `mjs-precache.json` — la preuve, dans le fichier même, qu'il vient d'une construction ; seule
// source de la marque, relue aussi par les serveurs (cf. server/render-server.ts)
export const OUTPUT_MARK       = '/* @generated by ModularJS */'
export const OUTPUT_MARK_KEY   = '@generated'
export const OUTPUT_MARK_VALUE = 'ModularJS'

// sorties à nom fixe : manifeste, `mjs-precache.json`, feuille `<module>.<nom>.css`, `.mjs-theme-vars.json`, `.mangle-cache.json`,
// carte du fichier unique (`<manifeste>.map`), fragment de traduction à nom clair (`i18n/<langue>/<section>.json`)
export type OutputKind = 'manifest' | 'precache' | 'sheet' | 'theme-registry' | 'short-names' | 'map' | 'translation'

// isBuildOutput() : `chemin` vient-il d'une construction ? Il porte la marque, ou c'est le manifeste ou la liste de pré-cache
// d'une version qui ne marquait pas ses sorties (2.5.0) : manifeste ouvert par `const µCore = '…';` avec sa ligne
// `µ.version = "<empreinte>";` ou fichier unique qui finit par `//# mjsVersion=<empreinte>`, liste réduite à `{ version,
// assets }`. Une feuille sans marque n'a aucun signe sûr : jamais reconnue. Les autres sorties JSON ne portent pas de clé de
// marque (le registre et les fragments la liraient comme une donnée) : elles sont reconnues à leur forme, la même dans toutes
// les versions — registre `{ <variable>: { declarations, readBy } }`, noms courts (cf. nameCache), carte de version 3,
// fragment écrit d'un seul tenant (`JSON.stringify`, sans espace ni fin de ligne). Fichier illisible (dossier, droits) : pas
// une sortie
export function isBuildOutput(path: string, kind: OutputKind): boolean {
  let text: string
  try {
    text = readFileSync(path, 'utf-8')
  }
  catch {
    return false
  }
  if (kind === 'short-names') return nameCache(text)
  if (kind === 'manifest' || kind === 'sheet') {
    if (text.split('\n', 1)[0].replace(/\r$/, '') === OUTPUT_MARK) return true
    if (kind === 'sheet') return false
    return (/^const µCore = '[^'\r\n]*';\r?\n/.test(text) && /^ *µ\.version = "[0-9a-f]{8}";\r?$/m.test(text)) || /^\/\/# mjsVersion=(?:[0-9a-f]{8})?\r?$/m.test(text)
  }
  let read: any
  try {
    read = JSON.parse(text)
  }
  catch {
    return false
  }
  if (read === null || typeof read !== 'object' || Array.isArray(read)) return false
  if (kind === 'precache') {
    if (read[OUTPUT_MARK_KEY] === OUTPUT_MARK_VALUE) return true
    return Object.keys(read).sort().join(',') === 'assets,version' && typeof read.version === 'string' && Array.isArray(read.assets) && read.assets.every((a: unknown) => typeof a === 'string')
  }
  if (kind === 'theme-registry') return Object.values(read).every((v: any) => v !== null && typeof v === 'object' && Array.isArray(v.declarations) && Array.isArray(v.readBy))
  if (kind === 'map') return read.version === 3 && typeof read.mappings === 'string'
  return text === JSON.stringify(read)
}

// nameCache() : `texte` a-t-il la forme du cache des noms courts (`.mangle-cache.json`, cf. Bundler.saveMangleCache) ? Un objet
// dont chaque clé est une propriété `_mjs_…` (son nom court, ou une valeur abîmée que le chargeur écarte) ou un nom réservé
// (`false`). Versionné, il peut sortir d'une fusion git en conflit, illisible : marqueurs de conflit retirés (`<<<<<<<`, `|||||||`,
// `>>>>>>>` et la fin de leur ligne, `=======`, collés à l'accolade finale quand ils la suivent : le cache ne finit pas par un saut
// de ligne), chaque ligne y reste une accolade ou une paire de cette forme, une par ligne comme il est écrit. Coupé en cours
// d'écriture ou de copie, sa dernière ligne n'est qu'un début de paire : une clé coupée, ou une clé suivie d'un début de valeur
// (n'importe laquelle pour une propriété `_mjs_…`, un début de `false` pour un nom réservé)
export function nameCache(text: string): boolean {
  const entry = (key: string, value: unknown): boolean => key.startsWith('_mjs_') || value === false
  try {
    const read = JSON.parse(text)
    return read !== null && typeof read === 'object' && !Array.isArray(read) && Object.entries(read).every(([key, value]) => entry(key, value))
  }
  catch {
    const lines = text.split('\n').map(l => l.replace(/\r$/, '').replace(/(?:<{7}|\|{7}|>{7})(?: .*)?$|={7}$/, ''))
    return lines.every((l, i) => {
      if (/^\s*(?:[{}],?)?\s*$/.test(l)) return true
      const pair = /^\s*"((?:[^"\\]|\\.)*)"\s*:\s*(.*?),?\s*$/.exec(l)
      if (pair !== null && entry(pair[1], pair[2] === 'false' ? false : pair[2])) return true
      const start = i === lines.length - 1 ? /^\s*"((?:[^"\\]|\\.)*)(")?(?:\s*:\s*(.*))?$/.exec(l) : null
      return start !== null && (start[2] === undefined || start[3] === undefined || start[1].startsWith('_mjs_') || 'false'.startsWith(start[3]))
    })
  }
}

// isEmptyFile() : un fichier de 0 octet à la place du manifeste n'a rien à perdre (fichier créé d'avance, écriture interrompue) :
// il est remplacé sans refus. Un seul octet suffit à le protéger
function isEmptyFile(path: string): boolean {
  try {
    const st = statSync(path)
    return st.isFile() && st.size === 0
  }
  catch {
    return false
  }
}

// une seule erreur pour toutes les sorties à nom fixe qui tomberaient sur des fichiers de l'auteur (cf. Bundler.authorOutputsReject) ;
// `avant` : levée avant toute écriture de la construction, sinon au moment d'écrire ce fichier. La marque n'est réclamée que des
// sorties qui la portent : les sorties JSON reconnues à leur seule forme (cf. isBuildOutput) ne la portent jamais
function authorFilesError(files: [string, OutputKind][], sources: string, before: boolean): Error {
  const unmarked = files.filter(([, kind]) => ['theme-registry', 'short-names', 'map', 'translation'].includes(kind)).length
  const reason   = unmarked === 0 ? 'mark' : unmarked === files.length ? 'shape' : 'both'
  return new Error(t('bundler.index.outputs-files-author', { count: files.length, files: files.map(([f]) => `\n  - ${f}`).join(''), sources, mark: OUTPUT_MARK, key: OUTPUT_MARK_KEY, before: before, reason: reason }))
}

// --------------------------------------------------------------------------
// DeliveredFiles — les fichiers que `mjs build` livre : chacun de ceux qu'une écriture faite pour le dossier de sortie de la
// construction suivie a écrits, gardés tels quels (même contenu déjà là) ou repris du cache, manifeste et voisins compris. La fin de
// la commande relit chacun par un `stat`, jamais son contenu : un autre programme (balai d'une série de tests, seconde construction,
// nettoyage) peut effacer la sortie pendant qu'elle tourne, `mkdirSync(…, { recursive: true })` recrée les dossiers sans rien dire, et
// la construction se disait réussie. Ce que la construction retire elle-même (anciennes empreintes, purge) sort de la liste : jamais
// un manque. La construction de contrôle de `--cache=verify` et celle du prérendu en `js: 'bundle'` écrivent dans des dossiers à
// elles, retirés ensuite : jamais notées. Hors `mjs build` (API, `mjs dev`), rien n'est suivi
// --------------------------------------------------------------------------
export class DeliveredFiles {
  private static outputDir: string | null = null
  private static files                    = new Set<string>()

  // suivre la construction qui écrit dans `outputDir` : la liste repart vide
  static follow(outputDir: string): void {
    DeliveredFiles.outputDir = resolve(outputDir)
    DeliveredFiles.files     = new Set()
  }

  // `path` livré par une écriture faite pour le dossier de sortie `dir`
  static note(dir: string, path: string): void {
    if (DeliveredFiles.outputDir !== null && resolve(dir) === DeliveredFiles.outputDir) DeliveredFiles.files.add(resolve(path))
  }

  // `path` retiré par la construction elle-même
  static drop(path: string): void {
    if (DeliveredFiles.outputDir !== null) DeliveredFiles.files.delete(resolve(path))
  }

  // les fichiers livrés, triés (cf. citedMissing, la garde de ce qu'ils citent)
  static list(): string[] {
    return [...DeliveredFiles.files].sort()
  }

  // les fichiers livrés qui ne sont plus là, triés : un `stat` chacun ; un dossier à sa place, ou un chemin que le `stat` ne traverse
  // plus, est un manque
  static missing(): string[] {
    const absent = (path: string): boolean => {
      try {
        return !statSync(path).isFile()
      }
      catch {
        return true
      }
    }
    return [...DeliveredFiles.files].filter(absent).sort()
  }
}

// Écriture NON ATOMIQUE : un
// `writeFileSync` direct sur le chemin FINAL peut être interrompu à
// mi-chemin (crash process, OOM-kill, coupure d'alim) — le fichier reste
// alors TRONQUÉ sur disque. Le nom étant dérivé du hash du CONTENU SOURCE
// (jamais revérifié contre les octets RÉELLEMENT écrits), `existsSync
// (target)` renvoie ensuite `true` pour ce fichier CORROMPU à CHAQUE build
// suivant → l'écriture est skippée (« il existe déjà ») → le fichier
// tronqué n'est JAMAIS réparé, à vie, jusqu'à suppression manuelle.
// Fix : écriture dans un fichier temporaire PUIS `renameSync` — un rename
// sur le même volume est ATOMIQUE au niveau filesystem (POSIX comme NTFS) :
// soit l'ancien contenu reste intact, soit le nouveau le remplace
// ENTIÈREMENT, jamais un état intermédiaire visible depuis `target`. Si
// deux compilations concurrentes produisent par coïncidence le MÊME hash
// (donc le même contenu, par construction), l'écriture atomique de l'une
// ou l'autre suffit — inoffensif.
export function writeFileAtomic(bundler: Bundler, target: string, content: string | Buffer): void {
  // le nom vient du contenu : un fichier de ce nom au même contenu est déjà le bon. Un autre contenu : seul le lien vers la carte
  // diffère (`sourceMap` changée) ou le fichier est coupé, il est réécrit ; sinon c'est une collision d'empreinte avec un fichier
  // d'une construction d'avant (la garde de writeHashed ne voit que celle-ci) : erreur, jamais l'ancien contenu servi sous ce nom
  const present = existsSync(target)
  if (present) {
    const wanted  = typeof content === 'string' ? Buffer.from(content, 'utf-8') : content
    const current = readFileSync(target)
    // déjà là : gardé tel quel, livré comme écrit
    if (current.equals(wanted)) return DeliveredFiles.note(bundler.outputDir, target)
    const withoutLink = (b: Buffer): string => b.toString('latin1').replace(/\n\/\/# sourceMappingURL=[^\n]*\n$/, '')
    if (withoutLink(current) !== withoutLink(wanted) && !wanted.subarray(0, current.length).equals(current)) {
      // collision vraie : le contenu du disque porte lui aussi l'empreinte de ce nom ; sinon le fichier a été changé après son écriture
      // (fins de ligne d'un checkout git, outil de déploiement, retouche à la main) : il est réécrit, comme un fichier coupé
      const bare = Buffer.from(withoutLink(current), 'latin1')
      const name = basename(target)
      if (name.includes(`-${bundler.fingerprintOf(bare).short}.`) || name.includes(`-${createHash('md5').update(bare).digest('hex').slice(0, 8)}.`)) throw new Error(t('bundler.index.collision-hash', { file: name }))
    }
  }
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  // le temporaire s'écrit dans la garde : un disque plein au milieu de l'écriture ne le laisse pas dans le dossier de sortie
  try {
    writeFileSync(tmp, content, 'utf-8')
    renameSync(tmp, target)
  } catch (e) {
    try { unlinkSync(tmp) } catch {}
    throw e
  }
  DeliveredFiles.note(bundler.outputDir, target)
  // tient la liste mémoïsée de outputDir à jour (cf. son bandeau) : un fichier qui vient
  // d'apparaître doit être visible du PROCHAIN cleanupOldHashes() de CE tour, sans reforcer
  // une lecture disque. `dirname(target) === this.outputDir` : cette méthode sert aussi à
  // d'autres dossiers (aucun cas réel actuellement, filet). Un fichier réécrit y est déjà.
  if (!present && bundler['outputDirListingCache'] && dirname(target) === bundler.outputDir) {
    bundler['outputDirListingCache'].push(basename(target))
  }
}

// currentOutputDirListing() : jumeau lazy de outputDirListingCache (cf. son bandeau) — lit
// outputDir UNE fois par compile(), au premier besoin, jamais plus.
export function currentOutputDirListing(bundler: Bundler): string[] {
  if (bundler['outputDirListingCache'] === null) bundler['outputDirListingCache'] = readdirSync(bundler.outputDir)
  return bundler['outputDirListingCache']
}

// writeIfChanged() : jumeau de la garde déjà en place dans writeManifest() (même motif
// exact), généralisé ici pour tout fichier à nom STABLE dont le CONTENU varie d'un build
// à l'autre (variants `<style name="…">`, registre `.mjs-theme-vars.json`).
// `writeFileAtomic` NE CONVIENT PAS : un autre contenu sous un nom déjà sur le disque y est une
// collision d'empreinte, refusée (pensé pour un nom HASHÉ, jamais pour un nom stable). Un build qui
// ne change rien ne doit pas non plus TOUCHER le fichier (nouveau mtime → le watcher se
// redéclencherait pour rien).
// feuille de mise en page `<module>.<nom>.css` : nom stable, sans empreinte, donc lue tout de suite par le site servi.
// En build (`keepFailedComponents: false`), elle attend la publication du manifeste (compile(), étape 4) : un build en
// échec ne publie rien et laisse les feuilles du dernier build réussi
// construction qui écrit dans le dossier des sources : la feuille porte la marque, et un fichier de l'auteur du même nom n'est
// jamais réécrit (cf. authorFileReject ; refusé dès la tête de compile() quand la recherche des variantes l'a trouvé)
// la feuille écrite est notée au registre des sorties (clé `layoutStyles`, cf. layoutStylesNoted) : la purge la retire quand sa
// variante quitte les sources ; une feuille déposée à la main n'y est jamais notée
export function writeLayoutCss(bundler: Bundler, target: string, content: string): void {
  const reject = bundler['authorFileReject'](target, 'sheet')
  if (reject) {
    bundler['authorRefusals'].set(target, reject)
    return
  }
  const text = bundler['writesToSources']() ? `${OUTPUT_MARK}\n${content}` : content
  if (bundler.keepFailedComponents) {
    bundler['writeIfChanged'](target, text)
    bundler['layoutStylesWritten'].set(basename(target), sheetDigest(text))
  }
  else bundler['pendingLayoutWrites'].push({ target, content: text, layout: true })
}

// fragment de traduction à nom clair (`i18n/<langue>/<section>.json`) et registre des variables de thème : même règle que la
// feuille de mise en page, le site servi (ou l'atelier du thème) les lit tout de suite — un build en échec laisse ceux du dernier
// build réussi ; un fichier de l'auteur du même nom n'est jamais réécrit (cf. authorFileReject)
export function writeDeferredOutput(bundler: Bundler, target: string, content: string, kind: OutputKind): void {
  const reject = bundler['authorFileReject'](target, kind)
  if (reject) {
    bundler['authorRefusals'].set(target, reject)
    return
  }
  if (bundler.keepFailedComponents) bundler['writeIfChanged'](target, content)
  else bundler['pendingLayoutWrites'].push({ target, content })
}

export function writeIfChanged(bundler: Bundler, target: string, content: string): void {
  if (existsSync(target)) {
    const current = readFileSync(target, 'utf-8')
    // déjà là : gardé tel quel, livré comme écrit (une écriture, elle, est notée par Bundler.writeFileAtomicAlways)
    if (current === content) return DeliveredFiles.note(bundler.outputDir, target)
  }
  bundler['writeFileAtomicAlways'](target, content)
}

// Cette logique de nettoyage était
// DUPLIQUÉE (quasi identique) 2 fois DANS writeHashed() lui-même, et
// ABSENTE d'un 3e site qui en aurait eu tout autant besoin (copie
// d'assets binaires, cf. resolveOneAsset ci-dessous) : un binaire
// (logo.png, etc.) réédité au fil du temps voyait CHAQUE ANCIENNE
// version (`logo-<vieuxhash>.png`) s'accumuler indéfiniment dans
// outputDir, jamais nettoyée — contrairement au JS compilé (writeHashed),
// qui purge déjà ses anciennes versions. Factorisé ici pour les 3 sites.
// La suppression n'est plus IMMÉDIATE : elle est mise EN ATTENTE
// (pendingHashCleanup), purgée pour de bon seulement après que writeManifest() ait republié le
// manifeste (cf. flushPendingHashCleanup, appelée en fin d'étape 4 de compile()). Sans ce
// report, un composant qui recompile supprimait son ancien fichier haché DÈS cette étape 2 —
// AVANT que writeManifest() (étape 4) ne republie la nouvelle URL — fenêtre où le manifeste
// ENCORE PUBLIÉ (celui qu'un navigateur/CDN a déjà chargé) nommait un fichier déjà disparu.
// Seul un fichier qu'un build a écrit (registre, cf. registeredOutputs) est remplacé, jamais un fichier de l'auteur qui n'a
// que la forme d'une sortie : `card-utils.js` à côté d'un composant `card.mjs`, `logo-white.png` à côté d'une image
// `logo.png`, un fichier source quand le dossier de sortie est le dossier source. `prune: false` : rien n'est retiré.
export function cleanupOldHashes(bundler: Bundler, baseName: string, ext: string, keepFilenames: string[]): void {
  if (!bundler.prune) return
  const re = new RegExp(`^${baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-(?:[0-9a-z]{5}|[a-f0-9]{8})${ext.replace('.', '\\.')}(\\.map)?$`)
  const written = bundler['registeredOutputs']()
  // mémoïsée le temps du compile() (cf. currentOutputDirListing) plutôt que relue à CHAQUE
  // appel : un projet de plusieurs centaines d'unités relisait sinon outputDir en entier une
  // fois PAR fichier écrit.
  for (const f of bundler['currentOutputDirListing']()) {
    if (re.test(f) && !keepFilenames.includes(f) && written.has(f.replace(/\.map$/, ''))) {
      bundler['pendingHashCleanup'].push(join(bundler.outputDir, f))
    }
  }
}

// registeredOutputs() : les fichiers que des builds de ce constructeur ont écrits, tels que le registre les consigne (clé
// `files`) — la seule liste de ce que le ménage peut retirer. Lue une fois par compile(), comme la liste de outputDir
export function registeredOutputs(bundler: Bundler): Set<string> {
  if (bundler['registryFilesCache'] === null) bundler['registryFilesCache'] = new Set(bundler['readRegistryFiles']())
  return bundler['registryFilesCache']
}

// flushPendingHashCleanup() : supprime pour de bon les anciens fichiers hachés mis en attente
// par cleanupOldHashes() ci-dessus. Appelée UNIQUEMENT après que writeManifest() ait réussi
// (compile(), étape 4) : avant cet instant, l'ancien fichier peut encore être celui que le
// manifeste PUBLIÉ sur disque promet à un visiteur/CDN.
// PUBLIC : bundler/startup.ts écrit ses fichiers de page APRÈS compile() et suit la même
// discipline — nouveau fichier écrit, fragment réécrit, ANCIEN supprimé seulement ensuite.
// Le registre des sorties suit (cf. writeOutputsRegistry) : les fichiers retirés en sortent, ceux écrits depuis le compile()
// (fichiers de page de startup.ts) y entrent — le ménage du build suivant les connaîtra.
export function flushPendingHashCleanup(bundler: Bundler): void {
  for (const f of bundler['pendingHashCleanup']) {
    if (!bundler['flushWillRemove'](basename(f))) continue
    // retiré par la construction elle-même : jamais un manque (cf. DeliveredFiles)
    DeliveredFiles.drop(f)
    try { unlinkSync(f) } catch {}
  }
  bundler['pendingHashCleanup'] = []
  bundler['writeOutputsRegistry']()
}

// flushWillRemove() : un fichier en attente part-il au prochain flushPendingHashCleanup() ? Non s'il a été émis par CE compile
// (homonyme d'un autre dossier, a/util.js et b/util.js, ou réémis depuis sa mise en attente), ou cité par une unité que le
// cache a resservie CE tour-ci (un homonyme resté en cache, donc non réécrit) : encore référencé, jamais supprimé — sa carte
// `.map` non plus. Un fichier dont la source existe toujours mais que plus personne ne cite n'est pas protégé : il part.
// `prune: false` : rien ne part, quelle que soit la file qui l'a mis en attente (ménage des empreintes, fichiers voisins
// du manifeste en mode 'bundle')
export function flushWillRemove(bundler: Bundler, name: string): boolean {
  return bundler.prune && !bundler['emittedThisCompile'].has(name) && !bundler['cachedAssetNames'].has(name) && !(name.endsWith('.map') && bundler['emittedThisCompile'].has(name.slice(0, -4)))
}

// keepCachedAssets() : les images, sons et .js voisins d'une unité que le cache resert ne sont pas réécrits
// ce tour-ci (cf. cachedAssetNames) : le précache les garde
export function keepCachedAssets(bundler: Bundler, cached: CacheEntry): void {
  for (const dep of cached.importedModules ?? []) {
    const published = bundler['publishedAssets'].get(dep)
    if (!published) continue
    bundler['cachedAssetNames'].add(published.name)
    for (const variant of published.variants) bundler['cachedAssetNames'].add(variant)
  }
}

// notePublished() : le nom que porte, sous outputDir, la copie de CETTE source — l'ancien nom du même
// chemin cesse d'être protégé (il part au prochain ménage), le nom d'un autre chemin reste protégé
export function notePublished(bundler: Bundler, source: string, filename: string): void {
  if (bundler['publishedAssets'].get(source)?.name === filename) return
  bundler['publishedAssets'].set(source, { name: filename, variants: new Set() })
}

// --------------------------------------------------------------------------
// outputsRegistry — `.mjs-outputs.json`, à côté du manifeste, réécrit à
// CHAQUE build réussi. Ne mémorise PAS les noms de fichiers (déjà couverts par
// emittedThisCompile, qui ne survit pas d'un compile() à l'autre) mais les EXTENSIONS que ce
// bundler sait produire : `.js`/`.css`/`.map` toujours, les formats image CONFIGURÉS
// (imageConfig.formats, même si aucune image n'a encore été compilée), et toute extension
// RÉELLEMENT vue dans emittedThisCompile (assets µasset() génériques : .png, .woff2, un .pdf
// légitimement servi…) — le tout ACCUMULÉ avec ce qui était déjà dans le registre (une
// extension vue un jour le reste, même si un rebuild n'y touche plus ou que la config change).
//
// Sert de garde-fou à pruneOrphans() (ci-dessous) : un fichier au nom hachage-compatible mais
// dont l'extension n'y a JAMAIS figuré n'est pas un candidat, même s'il en a la forme — c'est
// exactement le cas d'un fichier étranger déposé à la main (rapport-1a2b3c4d.pdf), que
// docs/32-cli-et-configuration.md promet intact et que HASHED_OUTPUT_RE seul ne peut pas
// distinguer d'une vraie sortie.
// --------------------------------------------------------------------------
export function outputsRegistryPath(bundler: Bundler): string {
  return join(dirname(bundler.manifestPath), '.mjs-outputs.json')
}

export function writeOutputsRegistry(bundler: Bundler): void {
  const known = new Set<string>(['.js', '.css', '.map'])
  for (const fmt of bundler.imageConfig.formats) known.add(`.${fmt}`)
  for (const f of bundler['emittedThisCompile']) known.add(extname(f.endsWith('.map') ? f.slice(0, -4) : f))
  // fragments de traduction : ceux d'avant (que la purge n'a pas encore retirés) + ceux de ce build
  const fragments = new Map<string, Set<string>>()
  const adds      = (lang: string, name: string): void => { (fragments.get(lang) ?? fragments.set(lang, new Set()).get(lang)!).add(name) }
  try {
    const prev = JSON.parse(readFileSync(bundler['outputsRegistryPath'](), 'utf-8'))
    if (Array.isArray(prev?.extensions)) for (const e of prev.extensions) if (typeof e === 'string') known.add(e)
    for (const [lang, names] of Object.entries(prev?.i18nFragments ?? {})) if (Array.isArray(names)) for (const name of names) if (typeof name === 'string') adds(lang, name)
  } catch { /* registre absent ou périmé : repart d'une base saine, réécrite juste après */ }
  for (const [lang, names] of bundler.i18nWritten) for (const name of names) adds(lang, name)
  // fichiers écrits par les builds, l'une ou l'autre forme d'empreinte : ceux d'avant + ceux de ce build — la seule liste de ce
  // que le ménage peut retirer (cf. registeredOutputs, pruneOrphans)
  // (ceux que le build a déjà remplacés n'existent plus : ils sortent de la liste, qui ne grossit pas à chaque édition)
  const files = new Set<string>(bundler['readRegistryFiles']().filter(f => existsSync(join(bundler.outputDir, f))))
  for (const f of bundler['emittedThisCompile']) if (isHashedOutputName(f)) files.add(f)
  // premier build en échec : le dossier du manifeste n'existe pas encore (writeManifest(), qui le crée, n'a pas tourné)
  mkdirSync(dirname(bundler['outputsRegistryPath']()), { recursive: true })
  bundler['writeIfChanged'](bundler['outputsRegistryPath'](), bundler['serializeOutputsRegistry'](known, fragments, files, bundler['registryChunks']()))
}

/** `chunks` du registre : les fichiers écrits à côté du manifeste (cf. bundleNeighborFiles) qui existent encore, avec ceux de ce build */
export function registryChunks(bundler: Bundler): Set<string> {
  const dir       = dirname(bundler.manifestPath)
  const neighbors = new Set<string>(bundleNeighborFiles(bundler.manifestPath).filter(f => existsSync(join(dir, f))))
  for (const f of bundler['bundleChunkFiles']) neighbors.add(f)
  return neighbors
}

/** `files` du registre : les fichiers à empreinte que des builds ont écrits (liste vide si registre absent ou illisible) */
export function readRegistryFiles(bundler: Bundler): string[] {
  try {
    const prev = JSON.parse(readFileSync(bundler['outputsRegistryPath'](), 'utf-8'))
    return Array.isArray(prev?.files) ? prev.files.filter((n: unknown): n is string => typeof n === 'string') : []
  } catch {
    return []
  }
}

/** `layoutStyles` du registre : les feuilles `<module>.<nom>.css` que des builds ont écrites pour un `<style name>` (cf. writeLayoutCss),
 *  nom → empreinte du contenu écrit, noms simples seulement ; seulement celles dont le contenu sur le disque est encore celui que le build
 *  a écrit (marque des sorties comprise) — une feuille de l'auteur mise à leur place n'en est plus une (vide si registre absent ou illisible) */
export function layoutStylesNoted(bundler: Bundler): Map<string, string> {
  let prev: any
  try {
    prev = JSON.parse(readFileSync(bundler['outputsRegistryPath'](), 'utf-8'))
  }
  catch {
    return new Map()
  }
  const noted = new Map<string, string>()
  const list  = prev?.layoutStyles
  if (list === null || typeof list !== 'object' || Array.isArray(list)) return noted
  for (const [name, digest] of Object.entries(list)) {
    if (typeof digest !== 'string' || !LAYOUT_STYLE_RE.test(name)) continue
    let content: Buffer
    try {
      content = readFileSync(join(bundler.outputDir, name))
    }
    catch {
      continue
    }
    if (sheetDigest(content) === digest) noted.set(name, digest)
  }
  return noted
}

/** `nodeClasses` du registre : les sorties pour Node des classes (`node/<Classe>.js`, par leur nom `<Classe>.js`) que des builds ont
 *  écrites, noms de cette forme seulement (vide si registre absent ou illisible) */
function nodeClassesNoted(bundler: Bundler): Set<string> {
  try {
    const prev = JSON.parse(readFileSync(bundler['outputsRegistryPath'](), 'utf-8'))
    return new Set(Array.isArray(prev?.nodeClasses) ? prev.nodeClasses.filter((n: unknown): n is string => typeof n === 'string' && NODE_CLASS_FILE_RE.test(n)) : [])
  }
  catch {
    return new Set()
  }
}

// writesToSources() : le dossier de sortie ou le manifeste sont dans le dossier des sources. Les sorties à nom fixe y côtoient
// les fichiers de l'auteur : elles portent la marque des fichiers produits, et seul un fichier qui la porte est remplacé
// (cf. isBuildOutput). Hors de ce cas, aucune marque
export function writesToSources(bundler: Bundler): boolean {
  return pathInDir(bundler.outputDir, bundler.sourceDir) || pathInDir(bundler.manifestPath, bundler.sourceDir)
}

// authorFileReject() : dans une construction qui écrit dans le dossier des sources, une sortie à nom fixe tomberait sur un
// fichier qui existe sans être une sortie du build (cf. isBuildOutput) : c'est peut-être un fichier de l'auteur, jamais remplacé
export function authorFileReject(bundler: Bundler, target: string, kind: OutputKind): Error | null {
  if (!existsSync(target) || !bundler['writesToSources']() || isBuildOutput(target, kind)) return null
  return authorFilesError([[target, kind]], bundler.sourceDir, false)
}

// authorOutputsReject() : la même règle pour toutes les sorties à nom fixe d'un coup — le manifeste, `mjs-precache.json` et
// les feuilles de mise en page trouvées par expectedSheets() : une seule erreur les nomme toutes, avant toute écriture
// Hors du dossier des sources, seul le manifeste peut tomber sur un fichier de l'auteur (`manifestPath` vise
// `app/assets/javascripts/application.js`) : il ne porte jamais la marque, il est reconnu à sa forme, de cette version ou
// d'une précédente (cf. isBuildOutput) ; un dossier à sa place n'est pas un fichier à protéger, son écriture échoue d'elle-même.
// Dans les sources comme dehors, un fichier vide à la place du manifeste est remplacé (cf. isEmptyFile), et un manifeste déjà
// refusé (`manifeste` faux, cf. manifestPathReject) n'est pas nommé une seconde fois
export function authorOutputsReject(bundler: Bundler, manifest = true, fragments = true): Error | null {
  if (!bundler['writesToSources']()) {
    if (!manifest || !existsSync(bundler.manifestPath) || !statSync(bundler.manifestPath).isFile() || isEmptyFile(bundler.manifestPath) || isBuildOutput(bundler.manifestPath, 'manifest')) return null
    return new Error(t('bundler.index.manifest-file-author', { path: bundler.manifestPath }))
  }
  const targets: [string, OutputKind][] = manifest ? [[bundler.manifestPath, 'manifest']] : []
  targets.push([join(bundler.outputDir, 'mjs-precache.json'), 'precache'])
  if (!bundler['isProd']()) targets.push([join(bundler.outputDir, '.mjs-theme-vars.json'), 'theme-registry'])
  if (bundler.shouldMinify()) targets.push([bundler['mangleCachePath'], 'short-names'])
  if (bundler.jsMode === 'bundle' && bundler.shouldEmitSourceMap()) targets.push([`${bundler.manifestPath}.map`, 'map'])
  if (fragments) for (const f of bundler['expectedFragments']()) targets.push([f, 'translation'])
  const files = targets.filter(([f, kind]) => existsSync(f) && !(kind === 'manifest' && isEmptyFile(f)) && !isBuildOutput(f, kind))
  for (const f of bundler['expectedSheets']()) files.push([f, 'sheet'])
  return files.length > 0 ? authorFilesError(files, bundler.sourceDir, true) : null
}

// i18nHashed() : fragments de traduction sous empreinte (`i18n.hash`, `'auto'` = en production seulement) ou à nom clair
export function i18nHashed(bundler: Bundler): boolean {
  const hashMode = bundler.i18n?.hash ?? 'auto'
  return hashMode === 'auto' ? bundler['isProd']() : hashMode
}

// expectedFragments() : les fragments à nom clair que les traductions par sections (`i18n/<langue>/<section>.json|yml`)
// feront écrire dans `outputDir/i18n/<langue>/` ; un fragment qui échapperait à cette liste reste refusé au moment de
// l'écrire (cf. writeDeferredOutput)
export function expectedFragments(bundler: Bundler): string[] {
  const i18nDir = join(bundler.sourceDir, 'i18n')
  if (bundler['i18nHashed']() || !bundler['hasI18nConfigured']()) return []
  const fragments: string[] = []
  try {
    for (const lang of readdirSync(i18nDir).sort()) {
      if (!statSync(join(i18nDir, lang)).isDirectory()) continue
      for (const f of readdirSync(join(i18nDir, lang)).sort()) {
        if (['.yml', '.yaml', '.json'].includes(extname(f))) fragments.push(join(bundler.outputDir, 'i18n', lang, `${basename(f, extname(f))}.json`))
      }
    }
  }
  catch {
    // dossier illisible : i18nInPlaceReject() rend son erreur
  }
  return fragments
}

// beforeWriteRejects() : ce que compile() refuse avant d'écrire quoi que ce soit — un manifeste qui remplacerait un fichier source
// (cf. manifestPathReject), le dossier des traductions comme dossier de sortie (cf. i18nInPlaceReject), et des sorties à nom fixe
// sur des fichiers de l'auteur (cf. authorOutputsReject)
export function beforeWriteRejects(bundler: Bundler): Error[] {
  const manifest = bundler['manifestPathReject']()
  const i18n     = bundler['i18nInPlaceReject']()
  // un manifeste ou des traductions déjà refusés ne sont pas nommés une seconde fois comme fichiers de l'auteur
  return [manifest, i18n, bundler['authorOutputsReject'](manifest === null, i18n === null)].filter((e): e is Error => e !== null)
}

// manifestPathReject() : les refus de `manifestPath` que mjs.config.json et la ligne de commande appliquent déjà (cf.
// rejectManifestPath, config.ts), pour `new Bundler()` appelé par l'API — sinon le fichier visé était écrasé à chaque construction
export function manifestPathReject(bundler: Bundler): Error | null {
  const reject = rejectManifestPath({ manifestPath: bundler.manifestPath, sourceDir: bundler.sourceDir, outputDir: bundler.outputDir, manifestExternal: bundler.manifestExternal })
  if (reject === null) return null
  if (reject.reason === 'extension') return new Error(t('bundler.index.manifest-refused-extension', { path: bundler.manifestPath, extension: reject.extension }))
  if (reject.reason === 'external') return new Error(t('bundler.index.manifest-refused-external', { path: bundler.manifestPath }))
  return new Error(t('bundler.index.manifest-refused-sources', { path: bundler.manifestPath, sourceDir: bundler.sourceDir, outputDir: bundler.outputDir }))
}

// i18nInPlaceReject() : traductions par sections (`i18n/<langue>/*.json|yml`) et dossier de sortie qui mène au dossier des
// traductions — même règle que scanI18n(), qui ne tourne qu'après l'écriture des sorties. Une entrée illisible du dossier des
// traductions ferait échouer scanI18n() : son erreur est rendue ici, avant toute écriture
export function i18nInPlaceReject(bundler: Bundler): Error | null {
  const i18nDir = join(bundler.sourceDir, 'i18n')
  try {
    if (!existsSync(i18nDir) || !statSync(i18nDir).isDirectory()) return null
    for (const lang of readdirSync(i18nDir).sort()) {
      const dir = join(i18nDir, lang)
      if (!statSync(dir).isDirectory()) continue
      if (!readdirSync(dir).some(f => ['.yml', '.yaml', '.json'].includes(extname(f)))) continue
      const outDir = join(bundler.outputDir, 'i18n', lang)
      if (pathInDir(outDir, i18nDir)) return new Error(t('bundler.index.i18n-output-in-sources', { dir: outDir, sources: i18nDir }))
    }
  } catch (e: any) {
    return e instanceof Error ? e : new Error(String(e))
  }
  return null
}

/** Forme écrite de `.mjs-outputs.json` : `extensions` toujours ; chaque autre clé seulement si sa liste n'est pas vide (`files`, `chunks`,
 *  `ssrStyles`, `layoutStyles`, `nodeClasses` : sorties pour Node des classes, `i18nFragments` : langue → noms). */
export function serializeOutputsRegistry(bundler: Bundler, known: Set<string>, fragments: Map<string, Set<string>>, files: Set<string> = new Set(), chunks: Set<string> = new Set()): string {
  const body: { extensions: string[], i18nFragments?: Record<string, string[]>, files?: string[], chunks?: string[], ssrStyles?: string[], layoutStyles?: Record<string, string>, nodeClasses?: string[] } = { extensions: [...known].sort() }
  if (files.size > 0) body.files = [...files].sort()
  // fichiers écrits à côté du manifeste quand le fichier unique est coupé en morceaux : la seule liste de ceux que le build peut retirer ou que les serveurs servent
  if (chunks.size > 0) body.chunks = [...chunks].sort()
  // feuilles partagées que le rendu serveur a écrites (cf. server/render-outputs.ts) : gardées d'un build au suivant, celles qui n'existent plus sortent de la liste
  const render = recordedSheets(dirname(bundler.manifestPath)).filter(f => existsSync(join(bundler.outputDir, f)))
  if (render.length > 0) body.ssrStyles = render
  // feuilles `<module>.<nom>.css` écrites pour un `<style name>` (cf. writeLayoutCss) : celles d'avant qui existent encore + celles de ce build — les seules que la purge retire, quand leur variante a quitté les sources (cf. pruneLayoutStyles)
  const variants = new Map([...layoutStylesNoted(bundler), ...bundler['layoutStylesWritten']])
  const kept     = [...variants.keys()].filter(f => existsSync(join(bundler.outputDir, f))).sort()
  if (kept.length > 0) body.layoutStyles = Object.fromEntries(kept.map(f => [f, variants.get(f)!]))
  // sorties pour Node des classes (`node/<Classe>.js`, cf. Bundler.noteNodeClass) : celles d'avant qui existent encore + celles de ce build — la purge retire celle d'une classe qui a quitté les sources (cf. pruneNodeClasses)
  const nodeClasses = [...new Set([...nodeClassesNoted(bundler), ...bundler['nodeClassesWritten']])].filter(f => NODE_CLASS_FILE_RE.test(f) && existsSync(join(bundler.outputDir, 'node', f))).sort()
  if (nodeClasses.length > 0) body.nodeClasses = nodeClasses
  const langs = [...fragments.keys()].filter(l => fragments.get(l)!.size > 0).sort()
  if (langs.length > 0) {
    body.i18nFragments = {}
    for (const l of langs) body.i18nFragments[l] = [...fragments.get(l)!].sort()
  }
  return JSON.stringify(body, null, 2) + '\n'
}

// retire de `i18n/<langue>/` les fragments que le registre dit écrits par un build et que CE build n'a pas
// réécrits ; seuls des noms simples (jamais un chemin) sont suivis. Le registre est réécrit avec ce qui reste
export function pruneI18nFragments(bundler: Bundler, knownExt: Set<string>, purged: Set<string>): { removed: string[], failed: string[] } {
  const removed: string[] = []
  const failed: string[]  = []
  let prev: any
  try {
    prev = JSON.parse(readFileSync(bundler['outputsRegistryPath'](), 'utf-8'))
  } catch {
    return { removed, failed }
  }
  const simple    = (n: string): boolean => n !== '' && n !== '.' && n !== '..' && !n.startsWith('.') && !/[\\/\0]/.test(n)
  const remaining = new Map<string, Set<string>>()
  for (const [lang, names] of Object.entries(prev?.i18nFragments ?? {})) {
    if (!Array.isArray(names) || !simple(lang)) continue
    const current = bundler.i18nWritten.get(lang) ?? new Set<string>()
    for (const name of names) {
      if (typeof name !== 'string' || !simple(name) || !name.endsWith('.json')) continue
      if (!current.has(name)) {
        const path = join(bundler.outputDir, 'i18n', lang, name)
        // jamais une traduction de l'auteur (sortie = sources), même nommée par le registre : elle reste, et sort du registre
        if (pathInDir(path, join(bundler.sourceDir, 'i18n'))) continue
        DeliveredFiles.drop(path)
        try {
          if (existsSync(path)) unlinkSync(path)
          removed.push(`i18n/${lang}/${name}`)
          continue
        } catch {
          failed.push(`i18n/${lang}/${name}`)
        }
      }
      ;(remaining.get(lang) ?? remaining.set(lang, new Set()).get(lang)!).add(name)
    }
  }
  const files = new Set(bundler['readRegistryFiles']().filter(f => !purged.has(f)))
  bundler['writeIfChanged'](bundler['outputsRegistryPath'](), bundler['serializeOutputsRegistry'](knownExt, remaining, files, bundler['registryChunks']()))
  return { removed, failed }
}

// pruneLayoutStyles() : retire du dossier de sortie les feuilles `<module>.<nom>.css` que le registre dit écrites par un build pour un
// `<style name>` (cf. layoutStylesNoted) et que CE build n'a pas réécrites : leur variante a quitté les sources. Restée sur place, une
// telle feuille passerait pour une feuille déposée à la main, et le cœur garderait le module des variantes (cf. collectUsedFeatures).
// Une feuille déposée à la main n'est jamais notée, donc jamais retirée. L'appelant réécrit ensuite le registre, qui ne cite plus que
// les feuilles restées
function pruneLayoutStyles(bundler: Bundler, removed: string[], failed: string[]): void {
  for (const name of layoutStylesNoted(bundler).keys()) {
    const file = join(bundler.outputDir, name)
    if (bundler['layoutStylesWritten'].has(name) || !existsSync(file)) continue
    DeliveredFiles.drop(file)
    try {
      unlinkSync(file)
      removed.push(name)
    }
    catch {
      failed.push(name)
    }
  }
}

// pruneNodeClasses() : retire de `node/` la sortie pour Node d'une classe qui a quitté les sources (`node/<Classe>.js`, nom fixe, cf.
// class-files.nodeClassSource). Seul part un fichier ordinaire posé directement dans `node/` (jamais un dossier, un lien symbolique ni un
// fichier plus profond), au nom de la forme d'une classe, qui n'est pas une classe de ce build (cf. Bundler.compileClassFiles), et que la
// construction a écrit : le registre le consigne (clé `nodeClasses`), ou sa première ligne est celle de la construction (NODE_CLASS_HEAD)
// — la copie laissée par une version qui ne notait pas ces fichiers ; un fichier de l'auteur qui commence par cette ligne, sous le nom
// d'une classe absente du projet, part aussi. Tout autre fichier de `node/` reste, le dossier aussi, même vide ; un `node/` qui est
// lui-même un lien symbolique n'est pas purgé (ses fichiers sont ceux d'un autre dossier). L'appelant réécrit ensuite le registre, qui
// ne cite plus que les fichiers restés
function pruneNodeClasses(bundler: Bundler, removed: string[], failed: string[]): void {
  const dir = join(bundler.outputDir, 'node')
  let entries: Dirent[]
  try {
    // `node/` lien symbolique vers un autre dossier : rien n'y est retiré
    if (!lstatSync(dir).isDirectory()) return
    entries = readdirSync(dir, { withFileTypes: true })
  }
  catch {
    return // pas de dossier `node/` : aucune classe n'a encore été construite ici
  }
  const noted = nodeClassesNoted(bundler)
  // première ligne (fin `\r` retirée) celle de la sortie pour Node d'une classe ; fichier illisible : non
  const builtHead = (file: string): boolean => {
    try {
      return readFileSync(file, 'utf-8').split('\n', 1)[0].replace(/\r$/, '') === NODE_CLASS_HEAD
    }
    catch {
      return false
    }
  }
  for (const entry of entries) {
    const name = entry.name
    if (!entry.isFile() || !NODE_CLASS_FILE_RE.test(name)) continue // jamais un dossier ni un lien symbolique, ni un nom hors de la forme d'une classe
    if (Object.hasOwn(bundler.classes, name.slice(0, -3))) continue // classe de ce build
    const file = join(dir, name)
    if (!noted.has(name) && !builtHead(file)) continue // jamais un fichier que la construction n'a pas écrit
    DeliveredFiles.drop(file)
    try {
      unlinkSync(file)
      removed.push(`node/${name}`)
    }
    catch {
      failed.push(`node/${name}`)
    }
  }
}

// --------------------------------------------------------------------------
// pruneBundleChunks() : la purge du mode 'bundle'. Le cœur est dans le fichier unique : `mjs_core-….js` n'existe pas, la garde
// `no-core` de pruneOrphans() ne dit rien ici. Les seuls candidats sont les fichiers que le registre dit écrits à côté du
// manifeste par un build (clé `chunks`) et que CE build n'a pas réécrits — un module retiré ou renommé laisse les siens d'un
// processus à l'autre —, jamais un fichier reconnu à la forme de son nom : un fichier d'auteur nommé `chunk-deadbeef.js`, posé à
// côté du manifeste (dans le dossier de sortie ou ailleurs), n'y figure pas. Un registre présent mais illisible bloque tout.
// Hors ces fichiers, seules partent les feuilles des variantes retirées des sources et les sorties pour Node des classes retirées des
// sources, comme dans les autres modes (cf. pruneLayoutStyles, pruneNodeClasses).
// --------------------------------------------------------------------------
export function pruneBundleChunks(bundler: Bundler): { removed: string[], failed: string[], skipped?: 'registry-unreadable' } {
  const dir  = dirname(bundler.manifestPath)
  const path = bundler['outputsRegistryPath']()
  if (!existsSync(path)) return { removed: [], failed: [] }
  try {
    JSON.parse(readFileSync(path, 'utf-8'))
  } catch {
    return { removed: [], failed: [], skipped: 'registry-unreadable' }
  }
  const removed: string[] = []
  const failed: string[]  = []
  pruneLayoutStyles(bundler, removed, failed)
  pruneNodeClasses(bundler, removed, failed)
  const manifest = basename(bundler.manifestPath)
  for (const name of bundleNeighborFiles(bundler.manifestPath)) {
    if (bundler['bundleChunkFiles'].has(name) || name.replace(/\.map$/, '') === manifest) continue // écrit ce tour-ci, ou le manifeste lui-même
    const file = join(dir, name)
    if (!existsSync(file)) continue
    DeliveredFiles.drop(file)
    try {
      unlinkSync(file)
      removed.push(name)
    } catch {
      failed.push(name)
    }
  }
  if (removed.length > 0) bundler['writeOutputsRegistry']() // le registre ne consigne plus ce qui n'existe plus
  removed.sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
  failed.sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
  return { removed, failed }
}

// --------------------------------------------------------------------------
// pruneOrphans() : purge — le build remplace déjà l'empreinte
// d'un fichier qui CHANGE (cleanupOldHashes ci-dessus), mais jamais un NOM qui DISPARAÎT
// (composant renommé ou supprimé) : mesuré sur un vrai projet, 893 fichiers / 17 Mo dans
// outputDir pour 330 écrits par le dernier build. Rien n'est SERVI (le manifeste ne les
// référence plus), mais le dossier MENT sur ce que le site contient réellement.
//
// Retire d'outputDir tout fichier qu'un build a écrit (registre `.mjs-outputs.json`, clé `files`, au nom de la famille
// émise par CE bundler) qu'AUCUNE émission de ce compile() n'a produit (`emittedThisCompile`) — jamais un fichier sur la
// seule forme de son nom, même à huit hexadécimaux (`vendor-0123abcd.js` déposé à la main). `prune: false` : rien.
//
// Dans `i18n/<langue>/`, seuls partent les fragments que le registre dit écrits par un build et que ce build
// n'a pas réécrits (cf. pruneI18nFragments) : jamais un fichier de l'utilisateur, jamais d'après la forme du nom.
// Une feuille `<module>.<nom>.css` que le registre dit écrite pour un `<style name>` et que ce build n'a pas réécrite part aussi : sa
// variante a quitté les sources (cf. pruneLayoutStyles).
// Dans `node/`, seule part la sortie pour Node d'une classe qui a quitté les sources (`node/<Classe>.js`), notée au registre (clé
// `nodeClasses`) ou reconnue à sa première ligne (cf. pruneNodeClasses) : jamais un autre fichier de `node/`, ni un fichier plus profond.
//
// JAMAIS touché : un autre SOUS-DOSSIER (mjs_pages/…) ni ce qu'il contient, hors des deux cas dits ci-dessus (la boucle d'outputDir est
// filtrée à `isFile()`) ; un
// DOTFILE (`.mangle-cache.json`, `.mjs-theme-vars.json`) ; un nom STABLE qui ne matche pas la
// famille hachée (le manifeste, un CSS de layout `<module>.<layout>.css` déposé à la main, `mjs-precache.json`) ;
// tout fichier ÉTRANGER au build ; ni sur un compile qui a resservi son cache. LE MANIFESTE, PAR
// SON NOM, même s'il matche la famille hachée par collision de config
// (`manifestPath`/`--manifest` en `<base>-<empreinte>.<ext>`) : `writeManifest()` écrit hors de
// `emittedThisCompile`, un nom qui matche s'auto-détruisait sinon au build qui vient de l'écrire.
//
// Mode `js: 'bundle'` : le cœur est dans le fichier unique, le reste de cette méthode ne s'applique pas ; seule tourne la
// purge des fichiers écrits à côté du manifeste que le registre consigne, des feuilles des variantes et des sorties pour Node des
// classes retirées (cf. pruneBundleChunks).
//
// GARDES, sans exception (rendent `{ removed: [], failed: [], skipped: '…' }` sans rien lire ni
// supprimer — `skipped` absent seulement quand la purge a tourné) :
//  - aucun compile() n'a encore tourné, OU le dernier est EN ERREUR (`skipped: 'errors'`) : un
//    build partiel garde tout (cf. recoverFailedComponentManifest) — purger sur un ensemble
//    d'émissions incomplet effacerait des fichiers ENCORE valides.
//  - `emittedThisCompile` est vide (`skipped: 'empty'`) : rien de fiable à quoi comparer.
//  - AUCUNE entrée de `emittedThisCompile` n'est le runtime `mjs_core-<empreinte>.js`
//    (`skipped: 'no-core'`) — il est émis par TOUT build sain ; son absence signale un
//    ensemble non fiable plutôt qu'un site sans runtime — une garde MUETTE ici effacerait TOUT
//    outputDir.
//  - outputDir n'existe pas (`skipped: 'no-dir'`).
//  - CE compile() a resservi au moins un composant depuis un compile() PRÉCÉDENT (`skipped:
//    'cache'`, cf. `cacheHitsThisCompile`/
//    `compileGeneration`) : `_compileMjsInner`/`_compileScriptModuleInner` réinjectent le `.js` du
//    cache hit dans `emittedThisCompile` mais jamais ses assets annexes (`µasset`, variantes
//    d'image — `resolveOneAsset` n'est rappelé QUE sur recompilation) ; purger sur cet ensemble
//    partiel retirerait un asset encore référencé en dur par le `.js` resservi. NE COMPTE PAS un
//    hit sur une entrée posée PENDANT ce même compile() (composant redemandé 2 fois dans le même
//    tour — resolveTagShortcuts, une inclusion…) : ses assets annexes ont déjà été émis ce
//    tour-ci, hit inoffensif (11 hits de ce genre mesurés sur un build FROID d'un site réel,
//    685 fichiers — la garde se déclenchait alors sur CHAQUE `mjs build` d'un vrai
//    projet, la purge n'y tournait donc JAMAIS). Cette garde ne vise plus que l'instance réutilisée
//    entre au moins 2 `compile()` (watcher, `mjs dev`, API).
// --------------------------------------------------------------------------
export function pruneOrphans(bundler: Bundler): { removed: string[], failed: string[], skipped?: 'errors' | 'empty' | 'no-core' | 'no-dir' | 'cache' | 'registry-unreadable' | 'registry-empty' | 'disabled' } {
  if (!bundler.prune) return { removed: [], failed: [], skipped: 'disabled' } // `prune: false` : rien n'est retiré
  if (bundler['lastCompileErrors'] !== 0) return { removed: [], failed: [], skipped: 'errors' } // aucun compile, ou un compile en erreur
  if (bundler.jsMode === 'bundle') return bundler['pruneBundleChunks']() // fichier unique : pas de cœur à part, seuls les fichiers consignés à côté du manifeste
  if (bundler['emittedThisCompile'].size === 0) return { removed: [], failed: [], skipped: 'empty' } // rien à comparer
  if (![...bundler['emittedThisCompile']].some(f => /^mjs_core-(?:[0-9a-z]{5}|[a-f0-9]{8})\.js$/.test(f))) return { removed: [], failed: [], skipped: 'no-core' } // ensemble non fiable
  if (!existsSync(bundler.outputDir)) return { removed: [], failed: [], skipped: 'no-dir' }
  // assets annexes non réinjectés par le(s) cache hit(s) ; ceux d'une unité reprise du cache sur disque le sont (cf. restoreOwned)
  if (bundler['cacheHitsThisCompile'] > 0 && bundler['diskCacheDir'] === '') return { removed: [], failed: [], skipped: 'cache' }

  // Extensions que CE bundler sait produire (cf. writeOutputsRegistry) :
  // garde-fou EN PLUS de emittedThisCompile, pas à sa place — un fichier qui matche
  // HASHED_OUTPUT_RE par pure coïncidence de nom (rapport-1a2b3c4d.pdf déposé à la main) mais
  // dont l'extension n'a JAMAIS figuré au registre n'est pas un candidat. Registre absent (jamais
  // écrit encore) : base sûre minimale, rien de perdu — PRÉSENT mais illisible : garde muette
  // interdite, la purge ENTIÈRE est bloquée plutôt que de deviner.
  let knownExt: Set<string>
  const registryPath = bundler['outputsRegistryPath']()
  if (existsSync(registryPath)) {
    try {
      const parsed = JSON.parse(readFileSync(registryPath, 'utf-8'))
      if (!Array.isArray(parsed?.extensions) || !parsed.extensions.every((e: unknown) => typeof e === 'string')) throw new Error('forme inattendue')
      knownExt = new Set<string>(parsed.extensions)
    } catch {
      return { removed: [], failed: [], skipped: 'registry-unreadable' }
    }
    // `{"extensions":[]}` est un JSON PARFAITEMENT valide
    // (tableau, `.every()` vacuement vrai sur un tableau vide) : sans cette garde, `knownExt`
    // restait VIDE, chaque fichier échouait silencieusement le test d'extension connue plus bas,
    // removed:[] était rendu SANS jamais poser `skipped` — même silhouette qu'un run sain « rien
    // à purger ». Un zombie survivait indéfiniment, indiscernable d'un build propre.
    if (knownExt.size === 0) return { removed: [], failed: [], skipped: 'registry-empty' }
  } else {
    knownExt = new Set<string>(['.js', '.css', '.map'])
    for (const fmt of bundler.imageConfig.formats) knownExt.add(`.${fmt}`)
  }
  const hashedOutputExt = (name: string): string => extname(name.endsWith('.map') ? name.slice(0, -4) : name)

  // le manifeste ne passe jamais par emittedThisCompile (écrit par writeManifest(), hors filet) :
  // protégé PAR SON NOM quand il est logé DANS outputDir, sans condition de motif — sur les chemins
  // RÉELS : un lien symbolique vers outputDir faisait échouer l'égalité de chaînes, manifeste retiré
  const sameDir      = (a: string, b: string): boolean => { try { return realpathSync(a) === realpathSync(b) } catch { return a === b } }
  const manifestName = sameDir(dirname(bundler.manifestPath), bundler.outputDir) ? basename(bundler.manifestPath) : null

  const removed: string[] = []
  const failed: string[]  = []
  const registryFiles     = new Set(bundler['readRegistryFiles']())
  // feuilles partagées du rendu serveur que ce processus n'a pas réécrites : celles que le dernier prérendu n'utilise plus
  const unusedRenderSheets = new Set(staleRenderSheets(dirname(bundler.manifestPath)))
  const shortPurges        = new Set<string>()
  for (const entry of readdirSync(bundler.outputDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue // jamais un sous-dossier (i18n/ et node/ ont leur purge à part, cf. pruneI18nFragments, pruneNodeClasses)
    const name = entry.name
    if (name.startsWith('.')) continue // jamais un dotfile (.mangle-cache.json…, .mjs-outputs.json compris)
    if (manifestName !== null && name.replace(/\.map$/, '') === manifestName) continue // jamais le manifeste, ni son .map
    // seul un fichier qu'un build a écrit est candidat (registre, clé `files`), ou une feuille partagée que le registre dit
    // écrite par un prérendu : aucune forme de nom ne suffit, ni à cinq caractères (`theme-light.css`) ni à huit
    // hexadécimaux (`vendor-0123abcd.js` déposé à la main)
    const recorded = registryFiles.has(name.replace(/\.map$/, '')) || unusedRenderSheets.has(name)
    if (!recorded || !isHashedOutputName(name)) continue // jamais un nom STABLE (bundle.js, mjs-precache.json, CSS de layout…)
    if (SERVER_WRITTEN_RE.test(name) && !unusedRenderSheets.has(name)) continue // jamais un asset écrit par le rendu serveur (cf. SERVER_WRITTEN_RE), sauf une feuille partagée que le registre dit écrite par un prérendu précédent et que celui-ci n'a pas réécrite
    if (bundler['emittedThisCompile'].has(name)) continue // émis ce tour-ci
    if (bundler['diskCacheDir'] !== '' && bundler['cachedAssetNames'].has(name)) continue // publié par une unité reprise du cache sur disque
    if (name.endsWith('.map') && bundler['emittedThisCompile'].has(name.slice(0, -4))) continue // .map d'un .js émis ce tour-ci
    if (!knownExt.has(hashedOutputExt(name))) continue // Extension jamais produite par CE bundler : jamais un candidat
    if (name.endsWith('.json') && !name.startsWith('mjs_err-')) continue // en JSON, ce bundler n'écrit que les fichiers de messages : tout autre nom est au projet
    DeliveredFiles.drop(join(bundler.outputDir, name))
    try {
      unlinkSync(join(bundler.outputDir, name))
      removed.push(name)
      shortPurges.add(name)
    } catch {
      failed.push(name)
    }
  }
  // feuilles des variantes et sorties pour Node des classes retirées des sources : avant la réécriture du registre par
  // pruneI18nFragments, qui ne les cite plus
  pruneLayoutStyles(bundler, removed, failed)
  pruneNodeClasses(bundler, removed, failed)
  if (existsSync(registryPath)) {
    const fragments = bundler['pruneI18nFragments'](knownExt, shortPurges)
    removed.push(...fragments.removed)
    failed.push(...fragments.failed)
  }
  // l'index des images ne cite plus les variantes que la purge vient de retirer (cf. Bundler.saveImageIndex)
  if (removed.length > 0) bundler['saveImageIndex'](true)
  removed.sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
  failed.sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
  return { removed, failed }
}

// même motif que writeFileAtomic ci-dessus, non réutilisable ici : le
// manifest change de contenu à chaque build, alors que writeFileAtomic
// skippe si `target` existe déjà — inadapté à un chemin FIXE dont le
// contenu varie. Aide commune de toutes les écritures atomiques d'un chemin fixe (manifeste, `bundle.js`, cache sur disque, cache du
// mangle, registre et feuilles du rendu, journal du serveur) : le temporaire s'écrit DANS la garde, un échec (disque plein, droits) le
// retire avant de rendre l'erreur (cf. tests/bundler-manifest-atomic.test.ts, tests/ecritures-atomiques-disque-plein.test.ts)
export function writeFileAtomicAlways(target: string, content: string | Buffer): void {
  // un lien symbolique reste un lien : l'écriture va à sa cible réelle ; le fichier remplacé garde ses droits (un fichier neuf prend ceux du
  // masque de création, comme avant)
  let real = target
  let st: Stats | undefined
  try {
    if (lstatSync(target).isSymbolicLink()) real = realpathSync(target)
    st = statSync(real)
  } catch {}
  // un lien vers un dossier : refusé, et dit (un fichier ne remplace pas un dossier, le lien et le dossier restent tels quels)
  if (real !== target && st?.isDirectory()) throw Object.assign(new Error(t('bundler.outputs.link-to-a-dir', { file: target, target: real })), { code: 'EISDIR' })
  const mode = st === undefined ? undefined : st.mode & 0o7777
  const tmp  = `${real}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  try {
    writeFileSync(tmp, content, 'utf-8')
    if (mode !== undefined) chmodSync(tmp, mode)
    renameSync(tmp, real)
  } catch (e: any) {
    try { unlinkSync(tmp) } catch {}
    // un lien vers un fichier d'un dossier en lecture seule : refusé, et dit (rien n'est détruit)
    if (real !== target && (e?.code === 'EACCES' || e?.code === 'EPERM' || e?.code === 'EROFS')) throw Object.assign(new Error(t('bundler.outputs.link-target-read-only', { file: target, dir: dirname(real) })), { code: e.code })
    throw e
  }
}
