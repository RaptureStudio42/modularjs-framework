// bundler — orchestrateur du cycle de compilation V2.
// Port simplifié d'un outillage de synchronisation interne antérieur (Ruby).
//
// Responsabilités :
//   1. Compile le runtime mjs_*.ts → mjs_core.js
//   2. Compile les .mjs (composants) via transpiler → fichiers .js
//   3. Compile les .coffee (modules ES) via language adapter
//   4. Hash MD5 dans les filenames pour cache busting
//   5. Génère un manifest `µ.paths = {...}`
//   6. Watch mode via chokidar (re-compile au changement)
//   7. Résolution µasset() inline

import { FaultFix } from '../fault-fix.js'
import { readImportDirectives, importActiveView, DIRECTIVE_LINE_RE } from '../transpiler/directives.js'
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync, unlinkSync, realpathSync, copyFileSync, rmSync, utimesSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { resolve, basename, extname, dirname, relative, isAbsolute, join, sep, posix } from 'node:path'
import { createHash } from 'node:crypto'
import { shortFingerprintFromHex, FINGERPRINT_LENGTH } from './fingerprint.js'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { AsyncLocalStorage } from 'node:async_hooks'
import * as acorn from 'acorn'
import * as walk from 'acorn-walk'
import { transpile } from '../transpiler/index.js'
import { fontSizeSettings, type FontSizeSettings } from '../transpiler/font-size.js'
import { findConstReassignment } from '../transpiler/const-reassign.js'
import { warnUnreachableCode } from '../transpiler/unreachable.js'
import { includeTargets, resolvePartial } from '../transpiler/macros.js'
import { OUTSIDE_MARKUP, scanImgTags, isResolvableSrc, parseWidths, rewriteImgTag, type ImgTag } from '../transpiler/img-tag.js'
import { tagsOf, readComponent, nameOf } from '../transpiler/template-tree.js'
import { scanEffectImages, imageCall, type EffectImage } from '../transpiler/effect-images.js'
import { getAdapter } from '../languages/index.js'
import { ParamReadOtherwiseError } from '../languages/civet-params.js'
import { esbuiltText, minifyJs, frozenMangleCache, FrozenNameCreatedError, stripMsgFallbacks, collectInstanceNames, reserveMangleNames, reserveDataMarkers, CORE_HELPER_NAMES, CORE_API_NAMES, PLATFORM_NAMES, TRACE_READ_MESSAGES, levelCutsTraces, runtimeCallsCut, messagesWithoutTraces, messagesWithoutDevBlocks, traceMessages, traceKeysIn, type MinifyResult } from './minify.js'
import { readImageSize, generateVariants, animatedKind, sharpVersions, imageIndexKey, readIndexedVariants, parseImageIndex, isImageIndex, serializeImageIndex, type GeneratedVariant, type IndexedVariant, type VariantRequest } from './image.js'
import { shiftGeneratedPosition, chainOverMap } from '../transpiler/source-map-chain.js'
import { oneByteSource } from './one-byte.js'
import { compileThemeFile, assembleThemes, isThemeFile } from './themes.js'
import { chartProblems, chartWarnings } from './core-chart.js'
import { quoteClose } from '../quoted-span.js'
import { coreCamelProps, camelAttrProblems } from './core-attrs.js'
import { isTypesFile, collectTypeDefs } from './types-files.js'
import { isClassFile, isComponentFile, isModuleFile, MJS_MODULE_EXTS, classNameOf, collectClasses, classesCitedBy, classImport, nodeClassSource, classLayout, classScope } from './class-files.js'
import type { ClassLayout } from './class-files.js'
import { isEffectsFile, collectEffectDefs, countEffectUses, ALIAS_TABLE_MIN_USES } from './effects-files.js'
import { EFFECTS, devCatalog, fxRangesSource, withProjectEffects, effectSpec, fixedImages, imageValue, typoDistance, replacedThemeVar, type ProjectEffect } from '../effects/catalog.js'
import type { RuleAst } from '../transpiler/var-types.js'
import { withState } from '../generator/state.js'
import { applyPathTrackingMapped } from '../generator/path-tracker.js'
import { hasUnnamedSetting } from '../generator/attributes/index.js'
import { cpus } from 'node:os'
import { WorkerPool, resolveWorkerScript } from './worker-pool.js'
import { transpileFromMsg, tagSpans, effectDefsToWire, type TranspileMsg } from './transpile-msg.js'
import { normalizeUrlPrefix, OPTIONAL_RUNTIME_MODULES, DETECTED_CORE_MODULES, RUNTIME_PRESETS, expandRuntimePresets, levenshtein, resolveLogLevel, resolveTerminalLogLevel, logLevelAllows, durationInMs, checkDurationCap, pathInDir } from './config.js'
import type { PreloadConfig, RuntimeConfig, VtValue, I18nConfig, CssConfig, JsConfig, LogLevelConfig, RenderConfig, RenderMode, EffectsConfig, BundleGroupConfig } from './config.js'
import { normalizeMode, FALLBACK_MODE } from '../server/render-routes.js'
import { assembleGroups, type GroupReport } from './startup.js'
import { t, getMessagesLang } from '../messages/index.js'
import { MU_IMPORT_BODY, rewriteMuImportAst } from '../sigils.js'
import { runtimeLabelsFor, runtimeMessagesFor, coreLabelKeys, fxLabelKeys, RUNTIME_LANGS } from '../runtime-labels.js'
import { typedLine, printDiagnostic, resolveColorsEnabled, LINT_ERROR_TYPES, type LintType, type LintToggles } from '../diagnostics.js'
import { AT_RESERVED_NAMES, componentSkeleton, type TagRef, type TagRefKind } from '../parser/index.js'
import { SIGN_RE } from '../parser/mjs-words.js'
import { attributeReads, nameRoutes, styleTargets, type BuildChecks } from '../transpiler/build-checks.js'
import { checkProject, type ProjectDictionary } from './build-checks.js'
import { loadSites } from '../transpiler/load-sites.js'
import { unescapeMu } from '../transpiler/mu-escapes.js'
import { sectionBounds, extractSections } from '../transpiler/sections.js'
import { scanCompiledFeatures, FIELD_BIND, scanJsTimers, scanJsReffets, scanCollections, COLLECTIONS, WEAK_COLLECTIONS, optionalSignal, fxAliasSignal, FX_KEYS, FX_CHUNK_KEYS, FX_NAMED, FX_NAMEABLE_KEYS, AUTOLOADER_MENTION, PRELOAD_MENTION, I18N_PACKS, I18N_LOADER, I18N_USED, LOOPS, FINE, VIEW_PART, STORE_HELD, RES_READ, RETAINED_WAKES, ATTACH_KEEP, ROUTES_IDLE, CHILD_PROPS, PRELOAD_LINK, WAKE_INTERACTION, FILTERED_BINDINGS, VIEW_TAG, NATIVE_HELPERS, SPREAD_CLASS, SPREAD_TAG_CLASS, SPREAD_COMPONENT, GLOBAL_ATTR_COMPONENT, ATTR_UPDATE, ATTR_SELECT, PROPS_PENDING, ATTR_FILTER, ROOT_TEXT, DYNAMIC_ELEMENT, DYNAMIC_MODULE, DERIVED_VALUES, SIG_READS, DERIVED_CHOICE, REFRESH_RUNE, STATE_ALIAS, EVERY_ID, EVERY_PAGE, EFFECT_BEFORE, EFFECT_STORE, EFFECT_ROOT, STORE_DESTROY, SIG_FREE, SIG_QUEUE, AWAIT_KEEP, AWAIT_PENDING, AWAIT_SIGNAL, LOAD_REVIEW, LOAD_FORGOTTEN, OPAQUE_MU, OPAQUE_MU_AT, opaqueMuSignal, opaqueMuOffset, opaqueMuSourceLine, OPAQUE_AJAX, OPAQUE_AJAX_AT, NAV_SERVER, VT_USED, opaqueAjaxSignal, opaqueAjaxOffset, opaqueAjaxSourceLine, TYPES_DEFAULTS, TYPES_STRICT, TYPES_HARD, AJAX_CALL, DEEP_GUARD, STORE_GUARD, STORE_KEY, TRANSITION_DIRECTIVES } from './features.js'
import { ROW_CLONE, RAW_ROWS, LAYOUT_VAR, ATTACHMENTS, LONE_HELPERS, loneHelperSignal, scanRawRows, CANCELABLE_ZONES } from './features.js'
import { parsePlaceholder, PLACEHOLDER_CONFIG, type Placeholder } from '../effects/placeholder.js'
import { selectFxSections, type FxClient } from './fx-sections.js'
import { selectCoreSections, TRANSITION_LABEL, RESUME_LABEL, TOOL_PREFIX, TOOL_GROUPS, STRICT_ATTRS } from './core-sections.js'
import { hologramClient, HOLOGRAM_FILE } from './hologram-styles.js'
import { HOLOGRAM_MOTIFS, hologramMotifsOf, injectHologramImages } from './hologram-motifs.js'
import { collectCoreCalls, missingCoreSymbols } from './core-contract.js'
import { relativeJsImports, type JsImportSpecifier } from './js-imports.js'
import { maskInertKeepingTemplateCode, maskInertSameLength } from '../lexer/index.js'
import { FX_TOOLS, FX_TOOL_KEYS, fxToolsWanted, fxToolsCalled, fxToolsMissing } from './fx-tools.js'
import * as styles from './styles.js'
import * as outputs from './outputs.js'
import * as manifest from './manifest.js'
import { OUTPUT_MARK_KEY, OUTPUT_MARK_VALUE, isBuildOutput, nameCache, type OutputKind } from './outputs.js'
import { decodePathValue } from './manifest.js'
import type { ClassifiedDerived } from '../analyzer/derived-classes.js'
import { readFile, traverse, reveal, type Code } from '../reader/index.js'
import { passDeclarations } from '../languages/civet-declarations.js'
// marque des sorties, voisins du manifeste et table compacte des chemins : définis dans outputs.ts et manifest.ts, ré-exportés ici
// (le code extérieur et les tests les importent de ce module)
export { OUTPUT_MARK, OUTPUT_MARK_KEY, OUTPUT_MARK_VALUE, bundleNeighborFiles } from './outputs.js'
export { decodePathValue, encodePathValue, PATHS_ENCODE_MIN_ENTRIES } from './manifest.js'

// les fichiers d'effets dont les étiquettes de section ont leur vocabulaire, et leur passe de finition (cf. fx-sections.ts) ; les autres
// fichiers se filtrent sans client
const FX_CLIENTS: Record<string, FxClient> = { [HOLOGRAM_FILE]: hologramClient }

// un fichier d'effet ou d'outil (mjs_fx_<nom>.ts) : ceux dont la garde des outils lit les appels ; le moteur (mjs_fx.ts) n'en est pas, il
// cite la garde de cadence sans l'exiger (`if (µ._mjs_fxGauge)`)
const FX_MODULE = /^mjs_fx_[a-z0-9_]+\.ts$/

// un import relatif d'un .js copié tel quel dont le fichier n'existe pas : qui l'écrit, ce qu'il écrit, où il le cherche
interface MissingNeighbor { from: string, spec: string, abs: string }

// Pool global partagé entre tous les Bundlers du process (process-wide).
// Évite de créer/terminer un pool par instance — coût d'init non négligeable
// (esbuild compile + démarrage workers ~200ms). Le pool est lazy, créé au 1er
// usage, et `bundler.close()` le termine seulement si plus aucun Bundler ne
// l'utilise (refcount).
let _sharedWorkerPool: WorkerPool | null = null
// mémoïse la PROMESSE de création (pas
// seulement la valeur résolue `_sharedWorkerPool`) : cf. le commentaire détaillé
// dans ensureWorkerPool() plus bas, qui explique le TOCTOU que cette variable
// referme.
let _sharedWorkerPoolPromise: Promise<WorkerPool> | null = null
let _sharedWorkerPoolRefCount = 0

/** Force la fermeture du pool partagé. Utile pour les tests qui créent
 * plusieurs Bundlers et veulent un cleanup propre à la fin de la suite. */
export async function terminateSharedWorkerPool(): Promise<void> {
  if (_sharedWorkerPool) {
    await _sharedWorkerPool.terminate()
    _sharedWorkerPool = null
    _sharedWorkerPoolPromise = null
    _sharedWorkerPoolRefCount = 0
  }
}

// avertissements que buildWarn() a écrits au terminal, par dossier de sources : chaque rendu du prérendu rend les avertissements de
// la compilation sur laquelle il rend (celle de la construction, ou la sienne quand il compile à part) — ceux que le bilan de la
// construction vient d'écrire n'y sont pas répétés (cf. prerenderPages, server/prerender.ts)
const _writtenWarnings = new Map<string, Set<string>>()

/** Cet avertissement a-t-il déjà été écrit au terminal par `buildWarn()` d'une construction de ce dossier de sources ? */
export function warningAlreadyWritten(sourceDir: string, message: string): boolean {
  return _writtenWarnings.get(resolve(sourceDir))?.has(message.trim()) === true
}

/** Un pool de threads est-il VIVANT dans ce processus ? Sonde de test : « ce projet
 * a-t-il seulement démarré des threads ? » ne se lit nulle part ailleurs — un pool
 * jamais créé est indiscernable d'un pool créé puis inutilisé. */
export function isSharedWorkerPoolAlive(): boolean {
  return _sharedWorkerPool !== null
}

/**
 * Map parallèle avec limite de concurrence. Lance au plus `concurrency`
 * promesses simultanément ; les autres attendent qu'un slot se libère.
 *
 * Sans cette limite, `Promise.all(474 items)` lance 474 compilations en même
 * temps → sature l'I/O fichier, pression mémoire, V8 thrashing → BIEN plus
 * lent que séquentiel. Avec un cap raisonnable (~CPU count × 2), on garde
 * le throughput optimal.
 */
async function parallelMap<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
  concurrency: number,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length)
  let cursor = 0
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor++
      try {
        results[idx] = { status: 'fulfilled', value: await fn(items[idx]) }
      } catch (reason) {
        results[idx] = { status: 'rejected', reason }
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, worker)
  )
  return results
}

// Concurrency cap : aligné sur le nombre de workers du pool.
//
// **Mémoire** : chaque worker_threads spawned charge le bundle worker (~700 MB
// quand bundle:true esbuild). Avec 8 workers, ça fait 5-6 GB de RAM rien que
// pour les workers. Sur un système 8 GB, ça déclenche OOM-kill et fait crasher
// le shell / l'éditeur. On dimensionne donc en fonction de la RAM dispo :
//   - système <= 8 GB : 2-4 workers
//   - système <= 16 GB : 4-6 workers
//   - système >= 16 GB : up to cpus().length, plafonné à 8.
import { totalmem } from 'node:os'
import { compileAjaxTypes, compileAjaxCall, checkAjaxVerbNames, ajaxOptionsOnTree, ajaxPlacesAsText, storeRuleShown, type AjaxRewrite } from '../transpiler/var-types.js'
import { freeReads, freeAssignments } from '../transpiler/timers.js'
const _totalGb = totalmem() / 1024 / 1024 / 1024
const _maxWorkers = _totalGb < 8 ? 2 : _totalGb < 16 ? 4 : Math.min(8, cpus().length)
const PARALLEL_LIMIT = Math.max(2, _maxWorkers)
// modules de script, classes et bibliothèques : au premier ouvrier du pool seulement (cf. WorkerPool.submit). Leur compilation (Civet)
// laisse sa mémoire dans l'ouvrier qui l'a faite : répartie sur tous, elle grossissait chacun d'eux et le pic d'une grosse construction
// montait d'un cinquième à un tiers (grosse application, 8 ouvriers) ; sur un seul, encore de 7 à 12 % : `mjs build` et `mjs check` les gardent
// au fil principal (cf. compileScriptModuleCold)
const MODULE_WORKERS = 1

// Seuil en DESSOUS duquel la transpilation se fait dans le processus principal, sans
// aucun thread : un thread coûte ~570 ms de chargement (paquet worker, sass, civet) et le
// maître attend le pool ~190 ms, pour un travail qui dure quelques dizaines de ms par
// composant. Sous le seuil, le pool coûte donc plus cher que ce qu'il abat.
// Mesuré le 16/09/2026, 8 cœurs / 30 Go, construction `--prod` d'un projet dupliqué à
// partir d'une appli réelle — médiane de 5 constructions, en ms, direct vs threads :
//   8 comp. : 703 / 1292    16 : 790 / 1466    24 : 947 / 1649    40 : 1140 / 1892
// Le direct gagne partout dans la plage mesurée ; poussé plus loin (80/160/320 composants, mêmes
// 5 constructions), il gagne encore (1705/2778, 3002/4205, 4735/7214) — aucun point de
// croisement observé sur ces petits composants (styles vides, HTML court).
// Sur un site réel à composants lourds (SASS, HTML volumineux), 742 composants + 13 modules et des
// sous-ensembles fermés sur leurs dépendances, médianes de 3 à 5 constructions froides alternées,
// même machine, le croisement tombe entre 37 et 56 fichiers — direct / threads, en ms :
//   21 fichiers : 941 / 1216    29 : 1036 / 1396    37 : 1152 / 1419
//   56 : 3230 / 2751    101 : 3704 / 3069    213 : 5343 / 4124    755 : 12383 / 7728
// Le seuil de 40 tombe dans ce croisement : il est gardé. Le nombre de fichiers reste un indicateur
// grossier du travail (les petits composants croisent bien plus haut, au-delà de 320).
const INLINE_LIMIT = 40

export interface BundlerOpts {
  /** Répertoire racine des sources (.mjs/.coffee). */
  sourceDir?: string
  /** Répertoire racine du runtime CoffeeScript (mjs_*.coffee). */
  runtimeDir?: string
  /** Répertoire de sortie des fichiers compilés et hashés. */
  outputDir?: string
  /** Path du manifest entrypoint généré. */
  manifestPath?: string
  /** Path du manifest externe (format require/require_dir/require_tree). */
  manifestExternal?: string
  /** Lang par défaut pour `<script>` sans `lang=`. */
  defaultScriptLang?: 'civet' | 'coffee' | 'ts' | 'js'
  /**
   * Grammaire des interpolations `{…}` du template ET des handlers inline
   * (`@click={…}`). Défaut `'civet'`
   * (appliqué côté transpiler, pas ici) ; `'js'` = repli comportement
   * historique. ENCORE INUTILISÉ : l'option existe et circule, mais rien ne la
   * consomme — les briques handlers/interpolations n'existent pas encore.
   */
  templateLang?: 'civet'
  /** Sigil tapé par le dev : `'µ'` (défaut) ou `'mjs'` (fallback ASCII). */
  sigil?: 'µ' | 'mjs'
  /** Alias ASCII contexte/partagé `__context.X`/`__shared.X` (opt-in, off déf.). */
  contextAlias?: boolean
  /** Mode strict « politique de sécurité de contenu » : zéro `<style>`/`<script>` en ligne (opt-in, off déf.). */
  csp?: boolean
  /** Chaque ancre d'une même page, une entrée d'historique (opt-in, off déf. : une vraie page). */
  anchorHistory?: boolean
  /** Émission des cartes de source : `'prod'` (défaut, historique), `'dev'`, `'always'`, `'never'`. */
  sourceMap?: 'never' | 'dev' | 'prod' | 'always'
  /** Seuil du lint « trop de variables d'état » (entier ≥ 0, 0 = désactivé ; défaut 40 côté transpiler). */
  maxStateVars?: number
  /** politique des variantes d'image produites par `µimage` (clé `image`
   *  de mjs.config.json). Défauts résolus au constructeur : `[480, 960, 1920]`,
   *  `['webp']`, qualité 78. */
  image?: { widths?: number[]; formats?: string[]; quality?: number }
  /** Lint d'accessibilité (a11y) au build — cf. transpiler/a11y.ts. Défaut `true`
   *  (activé) appliqué côté transpiler, pas ici ; `false` désactive tout le contrôle. */
  a11y?: boolean
  /** Lint « <form> sans action ni méthode » (ujsForm) — cf. transpiler/ujs-form.ts. Défaut
   *  `true` (activé) appliqué côté transpiler, pas ici ; `false` désactive tout le contrôle. */
  ujsForm?: boolean
  /** classement des valeurs dérivées (« précise » ou « horloge ») de chaque composant compilé, rendu dans
   *  `Bundler.derivees` — `mjs check --derived` ; sans lui (défaut), rien n'est calculé */
  derived?: boolean
  /** valeurs calculées : absent ou `'precise'` (défaut ; `derived` de mjs.config.json), le compilateur pose les sources des valeurs
   *  qu'il prouve précises et le cœur les compare ; `'clock'`, le code produit et le cœur sont ceux de la règle de l'horloge, à l'octet
   *  pour une construction neuve (cf. projectPrecision) */
  derivedMode?: 'clock' | 'precise'
  /** reffets d'un composant redessiné par un état partagé : absent ou `'precise'` (défaut ; `reffets` de mjs.config.json), seuls passent
   *  ceux qui ont lu cet état et ceux du doute ; `'all'`, tous passent — le code produit et le cœur sont ceux de cette règle (cf.
   *  Bundler.reffetsAll) */
  reffetsMode?: 'precise' | 'all'
  /** pages d'une table de routes (`routes.preload` de mjs.config.json) : 'on' toutes demandées au montage du composant qui porte la
   *  table, 'idle' (défaut) chargées au repos après l'affichage, 'off' chacune à sa première visite */
  routesPreload?: 'on' | 'idle' | 'off'
  /** pages qui ne partent qu'à leur visite (`routes.preloadExcept` de mjs.config.json), sous 'idle' comme sous 'on' : nom du composant tel
   *  que la table l'écrit, `mjs-` devant permis, ou préfixe suivi de `*` (cf. TranspileOpts.routesPreloadExcept) */
  routesPreloadExcept?: string[]
  /** composants écrits seulement sous une branche fermable (`blocks.preload` de mjs.config.json) : 'idle' (défaut) préchargés au repos
   *  après l'événement load, 'off' demandés à l'ouverture de leur branche, 'on' préchargés au démarrage avec leur parent (cf. writeManifest) */
  blocksPreload?: 'idle' | 'on' | 'off'
  /** part des collections de l'état (`collections` de mjs.config.json) : `true`, ajoutée au cœur sans toucher au repérage des autres
   *  modules (cf. bundleRuntime, blocs `<collections>` et `<weak>`) ; absente ou `false`, elle suit le code du projet */
  collections?: boolean
  /** objets de l'état : absent ou `true` (défaut ; `proxy` de mjs.config.json), un objet rangé dans une variable `$` est enveloppé
   *  (Proxy), filet des changements faits hors de MJS ; `false`, il est rangé tel quel — les écritures que le compilateur voit
   *  préviennent, un changement fait hors de MJS se signale par `µrefresh($x)`, et le cœur ne porte plus l'enveloppe (blocs
   *  `<wrapper>`, en production comme en développement, cf. projectBlocks) */
  proxy?: boolean
  /** cœur destiné à happy-dom (harnais de test `createHarness`, tests) : `true`, il garde la reprise des props par un hôte pas encore
   *  connecté (bloc `<shadow-before-host>`, mjs_element.ts), utile au seul moteur qui connecte le contenu d'une ombre avant son hôte ; absent
   *  (défaut), le cœur des navigateurs n'en porte rien */
  happyDom?: boolean
  /** Coupe individuellement les AUTRES types d'avertissement de build (`lint.<type>` de
   *  mjs.config.json, hors `a11y`/`maxStateVars`/`ujsForm` ci-dessus, gérés par leur propre
   *  champ) — cf. src/diagnostics.ts pour la table complète des types et leur gravité. */
  lint?: LintToggles
  /** Le terminal accepte-t-il la couleur — calculé UNE fois par le CLI (`resolveColorsEnabled`,
   *  src/diagnostics.ts) et transmis ici. Défaut : recalculé au constructeur si absent (un
   *  appelant direct du Bundler, hors CLI, garde quand même un résultat cohérent). */
  colorsEnabled?: boolean
  /** Un composant qui échoue à compiler garde-t-il son ANCIENNE sortie référencée au manifeste ?
   *  `true` (défaut) en dev/serve : le site reste utilisable pendant qu'on corrige. `false` en
   *  build : la version repêchée peut importer un `mjs_core-<hash>` supprimé depuis — page morte
   *  au navigateur alors que rien ne le dit. */
  keepFailedComponents?: boolean
  /** `false` : le build ne retire aucun fichier du dossier de sortie — ni l'ancienne empreinte d'une sortie remplacée, ni un
   *  orphelin (`pruneOrphans()`). Défaut `true` : il ne retire que ce qu'un build de ce constructeur a écrit, tel que le
   *  registre `.mjs-outputs.json` le consigne, jamais un fichier sur la seule forme de son nom ; dans `node/`, la sortie d'une
   *  classe retirée des sources qu'une version d'avant a écrite sans la noter se reconnaît en plus à sa première ligne. */
  prune?: boolean
  /** `true` (`mjs build --cache`) : ce que la construction compile est gardé dans `<projet>/node_modules/.cache/mjs/build/`, et la
   *  suivante ne recompile que les fichiers changés (cf. Bundler.loadDiskCache). En production aussi : un fichier repris garde les noms
   *  courts qu'une construction complète lui donnerait (cf. Bundler.flushPendingMinifyTasks). `'rebuild'` (`mjs build --cache=rebuild`) :
   *  le cache n'est pas lu, tout est recompilé, puis il est réécrit sous la même clé ; la construction suivante avec `true` en repart. */
  cache?: boolean | 'rebuild'
  /**
   * LEGACY (interne, tests/CI) — « build de prod minifié » d'un bloc : équivaut à
   * `env: 'prod'` + `minify: true`, et cède devant l'un ou l'autre s'il est posé.
   * La clé PUBLIQUE `minify` de mjs.config.json ne passe PLUS par ici :
   * elle ne décide que de la minification (cf. `minify` ci-dessous).
   */
  forceMinify?: boolean
  /**
   * ENVIRONNEMENT du build — SEULE source de vérité de `isProd()`. Défaut `'dev'`.
   * En CLI, c'est le DRAPEAU qui le pose : `mjs build` = dev, `mjs build --prod` = prod.
   * Décide du hachage i18n, du `dev:` du manifeste, de l'exposition de `window.µ`,
   * des cartes de source (via `sourceMap`) et de la présence des modules
   * d'inspection (`mjs_debug`/`mjs_devinspect`/`mjs_devpanel`).
   */
  env?: 'dev' | 'prod'
  /** `'auto'` (défaut) : on minifie là où `env` dit prod. `true`/`false` : imposé. */
  minify?: boolean | 'auto'
  /** Répertoire des styles partagés (référencés par `@css name` dans .mjs). */
  stylesheetsDir?: string
  /** Dossiers d'images EN PLUS de `sourceDir` (clé `assetDirs` de mjs.config.json, chemins absolus ou relatifs au cwd) :
   *  `µimage`, `µasset` et `<@@img>` y cherchent ce que `sourceDir` ne porte pas, dans l'ordre de la liste. */
  assetDirs?: string[]
  /** Préfixe des variables de thème : `$$brand` → `var(--<varPrefix>-brand)`. Défaut `mjs`. */
  varPrefix?: string
  /** Thème qui vaut sans attribut (posé aussi sur `:root`). Défaut `light`. */
  defaultTheme?: string
  /**
   * Mode "runtime minimal" : exclut les modules optionnels du bundle
   * `mjs_core.js`. Désactivés par défaut (`false`) pour rétrocompat ; activer
   * pour gagner ~10-20KB sur des apps simples (benchs, widgets isolés) qui
   * n'utilisent pas Router/UJS/AJAX/animations/flip/spring.
   *
   * Modules retirés en mode minimal :
   *   - mjs_easing (transitions)
   *   - mjs_flip (FLIP layouts)
   *   - mjs_spring (interpolation physique)
   *   - mjs_ajax (helpers HTTP)
   *   - mjs_router (Router)
   *   - mjs_ujs (intercepts links/forms)
   *
   * Modules conservés (toujours requis) :
   *   - mjs_init, mjs_interpolate, mjs_store, mjs_runes, mjs_debug,
   *     mjs_autoloader, mjs_element
   */
  minimalRuntime?: boolean
  /**
   * Sélection fine des modules runtime (généralise `minimalRuntime`). `'all'`
   * (défaut) / `'core'` / tableau de modules optionnels à ajouter au cœur.
   * Exposé dans mjs.config.json (clé `runtime`). Si fourni, prime sur
   * `minimalRuntime`.
   */
  runtime?: RuntimeConfig
  /**
   * Mode d'émission des styles partagés — cf. le JSDoc complet de `MjsConfig.css`
   * (bundler/config.ts). `'bundle'` (défaut, inchangé) / `'split'` (un fichier par
   * feuille, importé par les seuls modules qui la déclarent) / `'lazy'` (pas encore
   * implémenté, échec de build explicite). Exposé dans mjs.config.json (clé `css`).
   */
  css?: CssConfig
  /** taille du texte adaptée à l'écran (clé `responsiveFontSize` de mjs.config.json, cf. transpiler/font-size) : absent ou `true` =
   *  réglages par défaut, `false` = coupé, objet = réglages (`base`, `breakpoint`, `factor`, `unit`) */
  responsiveFontSize?: boolean | Partial<FontSizeSettings>
  /**
   * Mode d'émission des composants/modules/cœur — cf. le JSDoc complet de `MjsConfig.js`
   * (bundler/config.ts). `'split'` (défaut, inchangé) / `'bundle'` (un seul fichier JS pour
   * toute l'appli, exige `css: 'bundle'`). Exposé dans mjs.config.json (clé `js`).
   */
  js?: JsConfig
  /**
   * Préfixe URL public des fichiers émis (utilisé dans `µ.paths`, dirInject,
   * etc.). Si non fourni, dérivé automatiquement de `outputDir` en retirant
   * le préfixe `public/` (convention universelle : la doc-root du serveur HTTP).
   *
   * Exemples :
   *   outputDir='public/modularjs'                  → urlPrefix='/modularjs'
   *   outputDir='public/assets/modularJS_compiled'  → urlPrefix='/assets/modularJS_compiled'
   *   outputDir='public'                            → urlPrefix='' (la racine servie elle-même)
   *   outputDir='dist'                              → urlPrefix='/dist' ; `urlPrefix: '/'` si `dist` est servi à la racine
   * `'/'` et les slashs finaux se normalisent comme dans mjs.config.json (`'/'` → aucun préfixe).
   * Une adresse d'un autre hôte, absolue (`'https://cdn.example.com/m'`) ou protocole-relative (`'//cdn.example.com/m'`),
   * est publiée telle quelle, sans ses slashs finaux.
   */
  urlPrefix?: string
  /** Préchargement des liens : émis dans le manifeste (`µ.preload`) pour le client. */
  preload?: PreloadConfig
  /** Transitions de page : émis dans le manifeste (µ.viewTransition) pour le client —
   *  "none" (défaut, désactivé) ou nom de préréglage (cf. VT_PRESET_BASES, config.ts) —
   *  aucun booléen, cf. `VtValue`. */
  viewTransition?: VtValue
  /**
   * Niveau de la console (navigateur ET build) — cf. le JSDoc de `MjsConfig.logLevel`
   * (config.ts) pour la sémantique complète. Défauts résolus au point de consommation
   * (`Bundler.currentLogLevel`/`prodLogLevel`), comme `preload`/`viewTransition` ci-dessus.
   */
  logLevel?: LogLevelConfig
  /** Clé `messages` (cf. `MjsConfig.messages`, config.ts) : `'idle'` = fichier de messages chargé d'avance. */
  messages?: 'demand' | 'idle'
  /**
   * Types et valeurs permises — ce que fait, en DÉVELOPPEMENT, une valeur ramenée dans sa plage ou
   * refusée : `'warn'` (défaut, un avertissement dans la console) ou `'error'` (une erreur qui
   * arrête l'écriture). Émis au manifeste de développement seulement (`µ._typesMode`) : en
   * production, rien ne s'affiche. `'throw'` : une valeur refusée lève une µTypeError, en développement
   * comme en production (`µ._typesThrow`).
   */
  types?: 'warn' | 'error' | 'throw'
  /** Clé `typesReport` (cf. `MjsConfig.typesReport`) : en production, l'adresse où part chaque valeur refusée. */
  typesReport?: string
  /** Effets que MJS pose de lui-même (thème en cercle, effets économes) — cf. `MjsConfig.effects` ;
   * émis au manifeste (`µ._fxConf`) seulement quand la clé est écrite. */
  effects?: EffectsConfig
  /** Groupes de fichiers — cf. `MjsConfig.bundles` ; assemblés en production seulement. */
  bundles?: Record<string, BundleGroupConfig>
  /**
   * i18n façon Rails — cf. le JSDoc de `MjsConfig.i18n` (config.ts) pour la
   * sémantique complète. Scanné dans `sourceDir/i18n/` au build, émis dans le
   * manifeste (`µ._i18nData`) pour le runtime optionnel `mjs_i18n.ts`.
   */
  i18n?: I18nConfig
  /**
   * Bloc `render` du projet (pages → composant + mode) — cf. le JSDoc de `RenderConfig`
   * (config.ts). Le bundler n'en lit QUE les modes, et pour une seule décision : embarquer ou
   * non le module d'hydratation `mjs_hydrate.ts` (`ssr:markers`/`ssr:positional`/`ssr:diff` —
   * cf. `resolveRuntimeFiles`). Le prérendu et le serveur de rendu, eux, le lisent entier de
   * leur côté.
   */
  render?: RenderConfig
  /**
   * Construction d'un moteur de rendu serveur (renderToString, prérendu) — option interne (pas dans `MjsConfig`/mjs.config.json,
   * même statut que `minimalRuntime`), posée par ces moteurs sur la compilation qu'ils évaluent : les morceaux du runtime qui ne
   * servent qu'au rendu serveur restent, même sans bloc `render` (cf. `rendersOnServer`).
   */
  serverRender?: boolean
  /**
   * Filet de sécurité anti-interblocage pour la dédup de compiles concurrents
   * (cf. `compileWithDedup`) : délai max (ms) d'attente d'une compilation
   * DÉJÀ en vol avant d'abandonner avec une erreur explicite. Option interne
   * (pas dans `MjsConfig`/mjs.config.json — même statut que `minimalRuntime`),
   * exposée surtout pour les tests (permet un délai court plutôt que
   * d'attendre la vraie valeur de prod). Défaut : 600000ms (10 min).
   */
  dedupWaitTimeoutMs?: number
  /**
   * Répertoire du catalogue de modules cœur (invoqués via `<@mjs-nom>`),
   * résolu par défaut relativement au PAQUET ModularJS (`src/core-modules/`),
   * jamais au projet compilé. Option interne (pas dans `MjsConfig`/
   * mjs.config.json — même statut que `dedupWaitTimeoutMs`), exposée surtout
   * pour les tests (catalogue de test isolé, sans toucher au vrai dossier) ; ses modules gardent leurs minuteries
   * brutes (setTimeout, setInterval), d'où sa place hors des types publics.
   * @internal
   */
  coreModulesDir?: string
  /**
   * Seuil de bascule « transpilation dans le processus principal » (cf. INLINE_LIMIT) :
   * un projet d'au plus N fichiers compilés ne démarre aucun thread. Option interne
   * (pas dans `MjsConfig`/mjs.config.json — même statut que `dedupWaitTimeoutMs`),
   * exposée pour les tests et les mesures : 0 force le chemin par threads, une valeur
   * très grande force le direct. Défaut : INLINE_LIMIT.
   */
  inlineTranspileLimit?: number
}

/**
 * Données i18n d'un build (contrat FIGÉ avec le runtime `mjs_i18n.ts`) — objet EN
 * MÉMOIRE, dont le manifeste ne publie qu'une PARTIE (`i18nPublicData()`) :
 * `root`/`sections` partent, eux, dans un fichier PAR LANGUE
 * (`mjs_i18n-<langue>-<hash>.js`, cf. `scanI18n`), téléchargé pour la seule langue
 * affichée — le manifeste est servi sur CHAQUE page et ne doit plus porter la
 * prose des langues qu'on ne voit pas. Le rendu serveur, lui, garde tout sous la
 * main (renderToString.ts sème chaque langue par `µ._i18nLang`).
 *   `root`     = dictionnaires racine (`sourceDir/i18n/<langue>.yml|.json`) ;
 *   `sections` = nom COMPACT du fragment de chaque section (hash en prod, nom
 *                clair en dév) — l'URL se reconstitue `prefix/<langue>/<nom>.json`,
 *                formule unique côté runtime (`__i18nSectionUrl`) ;
 *   `prefix`   = préfixe public des fragments (`<urlPrefix>/i18n`) ;
 *   `langs`    = langues SÉLECTIONNABLES (dictionnaire racine présent) ;
 *   `files`    = URL publique du fichier de chaque langue.
 * `dev: !isProd()` — jamais varié par `hash` (toujours faux hors prod).
 */
export interface I18nManifestData {
  dev: boolean
  default: string
  /** l'attente des textes : wait | key | *skeleton | *loader */
  placeholder: string
  /** les réglages écrits de l'effet d'attente (`*loader(bloom)` → `{ style: 'bloom' }`), seulement s'il y en a */
  fx?: Record<string, unknown>
  /** le délai de secours de `wait`, en millisecondes — seulement s'il diffère de 3000 (`i18n.timeout`) */
  timeout?: number
  persist: boolean
  detect: boolean
  urlParam: boolean
  prefix: string
  langs: string[]
  files: Record<string, string>
  root: Record<string, Record<string, any>>
  sections: Record<string, Record<string, string>>
}

/** Sous-ensemble RÉELLEMENT émis dans le manifeste (`µ._i18nData`) : tout sauf
 *  `root`/`sections`, partis dans les fichiers de langue. */
export type I18nPublicData = Omit<I18nManifestData, 'root' | 'sections'>

export interface CompileStats {
  written: number
  errors: Error[]
  /** Avertissements non-bloquants : collisions de noms de fichiers (deux `.mjs`
   * avec le même basename → conflit autoloader), assets ratés, etc. */
  warnings: string[]
  /** Lignes d'avertissement étiquetées `[lint.<type>]` imprimées par les transpilations de ce
   *  tour, threads de travail compris (cf. printDiagnostic, src/diagnostics.ts) : la CLI en
   *  déduit sa ligne d'aide quand aucune n'est passée par `warnings`. */
  lintPrinted?: number
  /** Composants qui n'ont pas pu être construits ce tour, un par fichier (cf. le bilan de `mjs build`) ; absent : aucun. */
  failedComponents?: number
  manifest: Record<string, string>
  sizes: SizeReport[]
  durationMs: number
  /**
   * Rechargement CSS à chaud (mode watch seulement — cf. `cssOnlyTracking`) :
   * `undefined` hors watch (`build`/`check`/`serve`, jamais calculé) ; `null` en watch
   * quand ce recompile n'est PAS qualifiable "css-only" (repli reload complet, au
   * moindre doute) ; un objet non vide quand CHAQUE fichier recompilé ce tour-ci est
   * soit un composant dont seul le CSS a changé, soit une feuille partagée de
   * `stylesheetsDir` — cf. `watch()`/`_compileMjsInner`/`bundleSharedStyles`.
   */
  cssOnly?: CssOnlyPayload | null
  /**
   * Rechargement à chaud des composants (mode watch seulement, mêmes valeurs que `cssOnly`) : un objet quand CHAQUE fichier recompilé
   * ce tour-ci est un composant déjà connu dont la nature ne change pas (cf. hotNatureHash, transpile-msg.ts) et que rien d'autre n'a
   * changé de contenu (cœur, module `.civet`/`.coffee`, feuille partagée…) ; `null` sinon, ou quand `cssOnly` suffit.
   */
  hot?: HotPayload | null
  /**
   * Mode watch seulement : `true` quand ce tour n'a rien changé pour la page (sauvegarde sans changement, fichier réécrit à
   * l'identique) — aucun fichier réémis autrement qu'à l'identique, rien de disqualifiant, rien de reporté d'un tour précédent ;
   * `mjs dev` ne notifie alors rien. Absent hors watch et sur un tour en erreur.
   */
  unchanged?: boolean
}

export interface SizeReport {
  /** Nom logique (basename sans hash). */
  name: string
  /** Path web complet. */
  path: string
  /** Taille en octets. */
  bytes: number
}

/** Subset de TranspileData utilisé par le bundler après le retour worker.
 * Pas besoin d'importer le type complet — worker_threads structuredClone
 * retourne un plain object. */
type TranspileDataLike = {
  usedAnimations: string[]
  /** ceux de usedAnimations écrits avec un réglage sans nom (`*nom(down)`), jugés en fin de compile() */
  unnamedSettingAnimations?: string[]
  /** cf. BundlerOpts.derived : présent seulement quand le classement est demandé */
  derivedClasses?: ClassifiedDerived[]
  // jumeau de usedAnimations côté anims DÉFINIES
  // dynamiquement (µanim.create/crossfade) ; cf. Bundler.definedAnimations.
  definedAnimations: string[]
  /** Noms de feuilles partagées `@css nom1 nom2…` référencées par ce composant
   * (crash-si-absent) — projeté par le worker (worker.ts) au même
   * titre que usedAnimations ; alimente `Bundler.requestedSharedSheets`
   * (cf. validateSharedSheets()). Optionnel (`?? []` partout où il est consommé)
   * par prudence — même style défensif que usedAnimations/definedAnimations
   * sur un CacheEntry, même si `this.cache` est un Map en mémoire pur (jamais
   * persisté sur disque, donc pas de vieux cache d'avant cette politique à redouter ici). */
  sharedCssNames?: string[]
  includedPartials: string[]
  /** Diagnostics de processIncludes
   * (partial introuvable, <@include> circulaire) remontés depuis le worker. */
  macroErrors: string[]
  /** 2e <script>/<style>
   * silencieusement jeté par extractSections (composant OU partial inclus),
   * remonté depuis le worker. Non fatal (contrairement à macroErrors) →
   * stats.warnings, pas stats.errors. */
  sectionWarnings: string[]
  lintPrinted?: number
  /** Références `<@nom>`/`<mjs-nom>`/`<mjs-core-nom>` (notation
   * unique, `<@mjs-nom>` est une erreur de migration) collectées par le
   * parseur pour ce fichier, remontées depuis le worker (cf. worker.ts) —
   * résolues par `resolveTagShortcuts` en fin de compile(). */
  tagRefs?: TagRef[]
  /** Dépendances DIRECTES de balises du gabarit (cf. collectDirectComponentDeps,
   * generator/compile.ts), remontées depuis le worker — table de préchargement
   * du manifeste (cf. Bundler.pendingComponentDeps/buildManifestDeps). */
  componentDeps?: string[]
  /** Tag custom element (`mjs-xxx`) — clé du payload `cssOnly.components`
   * (rechargement CSS à chaud, cf. dataEqualExceptBaseCss/computeScopedCss). */
  tagName: string
  /** Tag alias additionnel éventuel (même CSS que tagName) — cf. injectTemplate. */
  aliasTag?: string
  /** CSS brut compilé du `<style>` du composant (AVANT le préfixe `:host{display}`)
   * — le SEUL champ de `data` qui peut différer pour qu'un recompile soit
   * qualifié "css-only" (cf. dataEqualExceptBaseCss). */
  baseCss: string
  /** `@display` du composant — entre dans le CSS scopé final (computeScopedCss)
   * mais fait partie de l'empreinte "hors-baseCss" (restHash) : un changement
   * de @display n'est PAS un css-only (repli full, sans risque). */
  moduleDisplay: string
  /** CSS de chaque `<style name="…">`, par nom — écrit en fichier frère du module. */
  layoutCss?: Record<string, string>
  /** Variables de thème `$$` DÉCLARÉES par les blocs `<theme>` du composant — alimente le registre. */
  themeVars?: { name: string; variant: string; line: number; doc: string }[]
  /** Variables de thème `$$` LUES par le composant — sert à repérer un nom que personne ne déclare. */
  varsRead?: string[]
  /** relevé des contrôles de construction (cf. transpiler/build-checks.ts) */
  checks?: BuildChecks
  /** Noms des variantes `<theme name="…">` déclarées. */
  themeVariants?: string[]
  /** le composant pose un effet d'un fichier `*.effects.mjs` : il dépend de ces fichiers (projeté par
   * transpile-msg.ts, sans quoi un effet modifié en `mjs dev` ne le recompilerait pas) */
  usesProjectEffects?: boolean
  /** EMPREINTE (SHA-256, 16 hex) de TOUT le TranspileData privé de baseCss,
   * calculée DANS LE WORKER (cf. worker.ts) : préserve l'optimisation (les gros
   * champs — surgicalHtml, createFnBody… — ne repassent jamais au master)
   * tout en permettant le test « hors-baseCss strictement identique ». En mode
   * veille seulement (cf. TranspileMsg.watchHashes) : absente d'une construction, que rien ne compare. */
  restHash?: string
  /** tailles du texte rendues adaptables (cf. TranspileData.fontSizes), hors de restHash comme baseCss */
  fontSizes?: string[]
  /** empreinte de la nature du composant (crochets de vie, règles des variables, slots…), cf. hotNatureHash (transpile-msg.ts) ; en mode veille seulement */
  hotHash?: string
  /** ce que le script fait hors de ses fonctions et ses valeurs de départ, développement seulement (cf. hotScriptFacts, transpile-msg.ts) */
  hotScript?: { pure: boolean, inits: Record<string, string>, reason?: string }
  // ... le reste passe via structuredClone mais on n'y accède pas dans le bundler
  [key: string]: any
}

/** Payload « rechargement CSS à chaud » — un recompile où SEUL le CSS a
 * changé (composants et/ou feuilles partagées de `stylesheetsDir`). Consommé par
 * `server/hmr.ts` (notifyCssUpdate) puis le runtime (`µ._hotCss`, mjs_element.ts). */
export interface CssOnlyPayload {
  /** tag custom element (`mjs-xxx`) → CSS scopé complet (déjà préfixé `:host{display}`). */
  components: Record<string, string>
  /** nom de feuille partagée (`@css nom`) → CSS compilé. */
  sheets: Record<string, string>
  /** CSS de `mjs_root.{sass,scss}` (adopté globalement), si présent ET changé. */
  root?: string
}

/** Charge « rechargement à chaud » : balise → adresse du nouveau fichier du composant. Consommée par `server/hmr.ts`
 * (notifyHotUpdate) puis le runtime de développement (`µ._hotSwap`, mjs_hotswap.ts). */
export interface HotPayload {
  components: Record<string, string>
  /** langues dont le fichier de traductions est réécrit ce tour (`.yml`/`.json` de `i18n/` changé) : langue → adresse du nouveau
   * fichier ; la page en reprend les textes et redessine les composants qui traduisent */
  i18n?: Record<string, string>
}

// premier tri de l'échange à chaud : les deux scripts tiennent dans la liste blanche (cf. hotScriptFacts) et chaque variable ou
// constante présente des deux côtés garde la même valeur de départ (sinon l'état gardé n'aurait plus la forme que lit le nouveau code,
// ou ne serait plus celui qu'il aurait calculé) ; une dérivée modifiée se recalcule avec le nouveau code. Le dernier mot revient à la
// page (mjs_hotswap.ts : garde des champs de l'instance, plantage pendant l'échange)
function hotScriptSafe(before: TranspileDataLike, after: TranspileDataLike): boolean {
  const a = before.hotScript, b = after.hotScript
  if (!a?.pure || !b?.pure) return false
  for (const k of Object.keys(b.inits)) {
    if (!Object.prototype.hasOwnProperty.call(a.inits, k) || a.inits[k] === b.inits[k]) continue
    if (a.inits[k][0] !== 'ƒ' || b.inits[k][0] !== 'ƒ') return false
  }
  return true
}

// dataEqualExceptBaseCss — compare deux TranspileData en ignorant `baseCss` (seul
// champ pouvant différer pour un recompile "css-only"), via
// l'empreinte `restHash` calculée dans le worker (SHA-256 du data privé de
// baseCss — cf. worker.ts : évite de ré-expédier les gros champs au master).
// Empreinte absente d'un côté (data hors pipeline worker) → jamais égal,
// repli reload complet (fail-safe).
function dataEqualExceptBaseCss(a: TranspileDataLike, b: TranspileDataLike): boolean {
  return typeof a.restHash === 'string' && a.restHash.length > 0 && a.restHash === b.restHash
}

// computeScopedCss — MÊME formule que injectTemplate() (transpiler/index.ts,
// `displayPrefix + data.baseCss`, ce qui alimente `this._mjs_baseCss` côté runtime)
// dupliquée ICI plutôt qu'importée de src/transpiler/**.
// DOIT rester en phase si cette formule change un jour côté transpiler.
function computeScopedCss(data: TranspileDataLike): string {
  return `:host{display:${data.moduleDisplay}}` + (data.baseCss ?? '')
}

// escapeRegex — échappe les métacaractères regex d'un fragment interpolé dans un `new
// RegExp(...)` (même besoin que `cleanupOldHashes` plus bas, trop loin dans ce fichier
// pour partager l'inline sans y perdre en lisibilité).
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// scanDeclaredVars — registre des variables de thème, source 4 : toute déclaration
// `--<prefix>-<nom>: valeur` d'un texte CSS DÉJÀ COMPILÉ, `$$` ou CSS brut confondus (les
// deux sortent identiques une fois compilés). Une déclaration = le nom suivi de `:` ;
// `var(--mjs-x)` est une LECTURE, jamais capturée ici (aucun `:` ne suit le nom).
function scanDeclaredVars(css: string, prefix: string): { name: string; value: string }[] {
  const re = new RegExp(`--${escapeRegex(prefix)}-([A-Za-z_][A-Za-z0-9_-]*)\\s*:\\s*([^;{}]+)`, 'g')
  const out: { name: string; value: string }[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(css)) !== null) out.push({ name: m[1], value: m[2].trim() })
  return out
}

// scanDefaultReads — registre des variables de thème, source 5 : toute LECTURE avec défaut
// `var(--<prefix>-<nom>, défaut)` d'un texte CSS DÉJÀ COMPILÉ. Le défaut est le texte du second argument tel qu'il
// est écrit, jusqu'à la parenthèse qui referme la lecture : une cascade `var(--mjs-a, var(--mjs-b, #fff))` garde son
// texte entier et la lecture de `--mjs-b` qu'elle porte n'est pas relevée à part. Une lecture sans défaut
// (`var(--mjs-x)`) ou à défaut vide n'a rien à afficher. La valeur d'une variable DÉCLARÉE est déjà au registre
// telle quelle : les lectures qu'elle porte (`--mjs-a: var(--mjs-b, #fff)`) n'en ressortent pas.
function scanDefaultReads(css: string, prefix: string): { name: string; value: string }[] {
  const text = css.replace(new RegExp(`--${escapeRegex(prefix)}-[A-Za-z_][A-Za-z0-9_-]*\\s*:\\s*[^;{}]+`, 'g'), '')
  const re   = new RegExp(`var\\(\\s*--${escapeRegex(prefix)}-([A-Za-z_][A-Za-z0-9_-]*)\\s*,`, 'g')
  const out: { name: string; value: string }[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    let depth = 1
    let i     = re.lastIndex
    for (; i < text.length && depth > 0; i++) {
      const c = text[i]
      if (c === '"' || c === '\'') i = quoteClose(text, i)
      else if (c === '(') depth++
      else if (c === ')') depth--
    }
    if (depth > 0) break
    const value = text.slice(re.lastIndex, i - 1).trim()
    if (value) out.push({ name: m[1], value })
    re.lastIndex = i
  }
  return out
}

// scanReadNames — registre des variables de thème : les noms qu'un texte CSS DÉJÀ COMPILÉ lit, avec ou sans défaut
// (`var(--<prefix>-<nom>`), commentaires exclus. Sert à dire qui lit quoi (`readBy`) : ni les rappels ni le silence par défaut
// ne le consultent.
function scanReadNames(css: string, prefix: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '')
  return [...new Set([...text.matchAll(new RegExp(`var\\(\\s*--${escapeRegex(prefix)}-([A-Za-z_][A-Za-z0-9_-]*)`, 'g'))].map(m => m[1]))]
}

// scanPosedVars — registre des variables de thème : les variables que le composant POSE lui-même, relevées dans sa
// source brute. Trois écritures : `setProperty('--p-nom', …)` du script, la liaison `--p-nom={…}` (ou `@style.--p-nom`)
// d'une balise, l'attribut `style="--p-nom: …"`. Un nom construit (`'--p-' + k`) ne se relève pas : le composant qui
// pose ainsi garde ses lectures au registre.
function scanPosedVars(source: string, prefix: string): string[] {
  const p     = escapeRegex(prefix)
  const name  = '([A-Za-z_][A-Za-z0-9_-]*)'
  const found = new Set<string>()
  for (const m of source.matchAll(new RegExp(`setProperty\\s*\\(?\\s*(['"\`])--${p}-${name}\\1`, 'g'))) found.add(m[2])
  for (const m of source.matchAll(new RegExp(`(?<![\\w-])--${p}-${name}\\s*[={]`, 'g'))) found.add(m[1])
  for (const m of source.matchAll(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    for (const d of (m[1] ?? m[2]).matchAll(new RegExp(`--${p}-${name}\\s*:`, 'g'))) found.add(d[1])
  }
  return [...found]
}

// scanPrivateVars — registre des variables de thème : celles que le composant pose par son propre CSS sur un élément
// interne ET lit lui-même (`.face { --mjs-i: 1 }` puis `var(--mjs-i, 0)`) : posées par le composant, le registre les marque.
// Le sélecteur de la règle décide : `:host…` vise l'hôte, que le thème de l'application atteint ; tout autre sélecteur
// vise l'intérieur du composant, hors de portée du dehors. Un `:host(.a) .face` compte pour l'hôte (le doute garde
// la variable au registre). Une variable posée à la fois sur l'hôte et à l'intérieur reste réglable.
function scanPrivateVars(css: string, prefix: string): Set<string> {
  const text  = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const decl  = new RegExp(`^\\s*--${escapeRegex(prefix)}-([A-Za-z_][A-Za-z0-9_-]*)\\s*:`)
  const read  = new RegExp(`var\\(\\s*--${escapeRegex(prefix)}-([A-Za-z_][A-Za-z0-9_-]*)`, 'g')
  const host  = new Set<string>()
  const inner = new Set<string>()
  const rules: string[] = []
  let start = 0
  let depth = 0
  const declare = (end: number) => {
    const m = decl.exec(text.slice(start, end))
    if (!m) return
    const rule   = [...rules].reverse().find(r => !r.trim().startsWith('@')) ?? ''
    const target = rule.includes(':host') ? host : inner
    target.add(m[1])
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"' || c === '\'') i = quoteClose(text, i)
    else if (c === '(') depth++
    else if (c === ')') depth--
    else if (depth > 0) continue
    else if (c === '{') { rules.push(text.slice(start, i)); start = i + 1 }
    else if (c === '}') { declare(i); rules.pop(); start = i + 1 }
    else if (c === ';') { declare(i); start = i + 1 }
  }
  const readNames = new Set([...text.matchAll(read)].map(m => m[1]))
  return new Set([...inner].filter(n => !host.has(n) && readNames.has(n)))
}

// buildVarDeclarations — jumelle chaque déclaration trouvée par scanDeclaredVars() avec
// sa ligne/son commentaire/sa VARIANTE quand elle vient d'un `$$nom` tracé par le transpiler
// (`themeMeta`, même ORDRE d'apparition des deux côtés : le compilateur CSS ne réordonne pas
// les déclarations d'une règle). Une déclaration en CSS brut, jamais passée par `$$`, reçoit
// ligne 0, doc vide et variant vide — toujours légitime, juste sans provenance $$ à documenter.
function buildVarDeclarations(css: string, prefix: string, themeMeta: { name: string; variant: string; line: number; doc: string }[]): { name: string; value: string; variant: string; line: number; doc: string }[] {
  const queues = new Map<string, { variant: string; line: number; doc: string }[]>()
  for (const meta of themeMeta) {
    const q = queues.get(meta.name) ?? []
    q.push({ variant: meta.variant, line: meta.line, doc: meta.doc })
    queues.set(meta.name, q)
  }
  return scanDeclaredVars(css, prefix).map(({ name, value }) => {
    const q = queues.get(name)
    const { variant, line, doc } = q && q.length > 0 ? q.shift()! : { variant: '', line: 0, doc: '' }
    return { name, value, variant, line, doc }
  })
}

// isMuIdentifier / isAnimNode — sorties de la méthode
// extractAnimationsFromAst (où elles vivaient en closures locales) pour être
// PARTAGÉES avec extractAnimationsFromAstCombined (définitions
// µanim.create/crossfade). Fonctions pures (pas de `this`), même
// convention que dataEqualExceptBaseCss/computeScopedCss ci-dessus.
// Reconnaît `µ` ou `µ?.` (Identifier sur `µ`).
function isMuIdentifier(n: any): boolean {
  return n?.type === 'Identifier' && n.name === 'µ'
}

// Reconnaît `µ.anim` ou `window.µ.anim` (MemberExpression, optionnel ou pas).
function isAnimNode(n: any): boolean {
  if (!n || (n.type !== 'MemberExpression' && n.type !== 'ChainExpression')) return false
  const me = n.type === 'ChainExpression' ? n.expression : n
  if (me.type !== 'MemberExpression') return false
  if (me.property?.type !== 'Identifier' || me.property.name !== 'anim') return false
  if (isMuIdentifier(me.object)) return true
  // `window.µ.anim`
  if (me.object?.type === 'MemberExpression' &&
      me.object.object?.type === 'Identifier' && me.object.object.name === 'window' &&
      isMuIdentifier(me.object.property)) {
    return true
  }
  return false
}

// le nom d'une animation que `µanim.create` / `µanim.crossfade` enregistre, quand il est fixe : une chaîne, ou un gabarit sans substitution (`titre`) ;
// tout autre premier argument (variable, expression, gabarit à substitution) est un nom calculé, que la construction ne lit pas
function literalName(arg: any): string | null {
  if (arg?.type === 'Literal' && typeof arg.value === 'string') return arg.value
  if (arg?.type === 'TemplateLiteral' && arg.expressions.length === 0) return arg.quasis[0].value.cooked ?? null
  return null
}

// `at` est-il dans la valeur d'un attribut (entre guillemets ou accolades) de la balise ouverte en `start` ? Une directive s'écrit au niveau de la balise,
// jamais dans la valeur d'un autre attribut (`title="@in=*titre"` est un texte) ; mêmes règles de guillemets, d'antislash et d'accolades que tagSpans (transpile-msg.ts) en mode expressions
function insideValue(text: string, start: number, at: number): boolean {
  let quote  = ''
  let braces = 0
  for (let i = start + 1; i < at; i++) {
    const c = text[i]
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue }
    if (c === '"' || c === '\'') quote = c
    else if (c === '{') braces++
    else if (c === '}' && braces > 0) braces--
  }
  return quote !== '' || braces > 0
}

// repère (placeholder) : chemin provisoire de LONGUEUR ÉGALE au chemin final, écrit
// tant que le cœur (ou une feuille split) n'est pas encore connu (phase A) — `writeHashed()`
// pose une empreinte de 5 caractères minuscules ou chiffres, `Z` majuscule n'en fait jamais partie : aucun vrai hash ne peut ressembler
// à un repère, la longueur égale préserve les cartes de source colonne par colonne (cf.
// `Bundler.placeholderPath()`).
const HASH_PLACEHOLDER = 'Z'.repeat(FINGERPRINT_LENGTH)

// variant de mise en page déposé À LA MAIN dans outputDir (`<module>.<nom>.css`) — seul
// signal de `collectUsedFeatures()` qui ne vienne pas d'une unité compilée par CE build (cf.
// bandeau de la méthode).
const REGEX_VARIANT_FILE = /^([^.]+)\.[^.]+\.css$/
// extensions des images copiées telles quelles (resolveOneAsset), écrites à la publication (cf. pendingImageWrites)
const IMAGE_EXT_RE = /^\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|tiff?)$/i

// lecture du groupe `core` des libellés dans le texte d'un fichier du PROJET (la copie éjectée d'un module cœur garde son
// `µ._mjs_label('core', key)`) : cherchée sans l'objet (`µ`/`mjs` selon la config), cf. coreLabelModules()
const REGEX_CORE_LABEL_READ = /_mjs_label\(\s*['"]core['"]/

// une source du PROJET peut-elle donner l'attribut `attr` à une balise du module cœur `module` sans que le relevé des balises le voie (cf.
// coreAttrWrittenStrict) ? Requête sur l'arbre de la source (coreTagReadingOf), jamais sur un commentaire : un module .civet, .coffee, .js ou .ts,
// ou une classe `Nom.class.mjs`, dès qu'une chaîne, un gabarit, une regex ou un nom de son code nomme la balise (`mjs-core-chart`, `@@chart`) ; un
// composant .mjs, par tout son code de même — blocs <script>, expressions et gestionnaires du gabarit, têtes de blocs, valeur de `:html=!{…}` : un
// gestionnaire pose la balise (`innerHTML`), une expression la passe à qui la pose —, par la valeur texte d'un attribut qui l'écrit sous forme de balise
// (`<mjs-core-chart`, `<@@chart`), quelle que soit la balise qui la porte (un enfant la reçoit, et peut la poser en HTML brut), ou par une balise dynamique
// de son gabarit (<@element $tag>, <@module $comp>) qui écrit l'attribut, quelle que soit la forme de sa valeur, ou un étalement `{...p}`. Une source qui
// ne se lit pas sans faute : dans le doute, oui. Une source dont le texte ne porte ni le nom ni une balise dynamique n'a rien à fabriquer : son arbre
// n'est pas construit. `scriptLang` : la langue d'un <script> sans `lang` (réglage `defaultScriptLang` du projet)
export function coreTagDoubt(src: string, file: string, module: string, attr: string, scriptLang = 'civet'): boolean {
  const named  = new RegExp(`(?:mjs-core-|@@)${module}(?![\\w-])`, 'i')
  const script = !isComponentFile(file)
  if (!named.test(src) && (script || !REGEX_DYNAMIC_TAG.test(src))) return false
  const read = coreTagReadingOf(src, file, scriptLang)
  if (read === null) return true
  const wanted = attr.toLowerCase()
  const tag    = new RegExp('<' + named.source, 'i')
  return read.code.some(t => named.test(t)) || read.html.some(t => named.test(t)) || read.values.some(v => tag.test(v)) || read.dynamic.some(d => d.spread || d.attrs.includes(wanted))
}

// un module du catalogue cite-t-il la balise du module `stem` (`<@@stem`, `<mjs-core-stem`) ? Requête sur son arbre : une balise de son gabarit,
// une chaîne, un gabarit ou une regex de son code — jamais un commentaire, ni la valeur texte d'un attribut. Même garde et même doute que coreTagDoubt
export function citesCoreTag(src: string, file: string, stem: string): boolean {
  const tag = new RegExp(`<@@${stem}\\b|<mjs-core-${stem}\\b`, 'i')
  if (!tag.test(src)) return false
  const read = coreTagReadingOf(src, file)
  return read === null || read.tags.some(n => tag.test('<' + n)) || read.code.some(t => tag.test(t))
}

// ce que coreTagDoubt et citesCoreTag lisent dans l'arbre d'une source : `code`, les textes (chaînes, gabarits, regex) et les noms de tout son code (un
// module, les blocs <script> d'un composant, les expressions et gestionnaires de son gabarit, ses têtes de blocs) ; `html`, le texte des liaisons
// `:html=!{…}`, que le lecteur ne compile pas ; `values`, les valeurs texte de ses attributs (`nom="…"`, `nom=valeur`), nom compris, leurs `{…}` ôtés ;
// `tags`, les noms de ses balises ; `dynamic`, ses balises dynamiques, avec les noms de leurs attributs en minuscules et leur étalement. Un bloc
// <script> dans une langue que le lecteur ne lit pas (`lang="js"`, `lang="ts"`, un bloc sans `lang` d'un projet en js ou en ts) compte par son texte entier
interface CoreTagReading {
  code: string[]
  html: string[]
  values: string[]
  tags: string[]
  dynamic: Array<{ attrs: string[], spread: boolean }>
}

// une balise dynamique, toutes casses : dans le texte (garde rapide de coreTagDoubt), puis pour nom d'une balise de l'arbre
const REGEX_DYNAMIC_TAG  = /@(?:element|module)(?![\w-])/i
const REGEX_DYNAMIC_NAME = /^@(?:element|module)$/i
// le mot `:html` (liaison `:html=!{…}`), qui pose l'innerHTML de sa balise
const REGEX_HTML_WORD    = new RegExp(`^${SIGN_RE}html(?![\\w-])`)

// une lecture par fichier, texte, langue des scripts sans `lang` et langue des gestionnaires, gardée pour les questions suivantes (un tour de `mjs dev` qui change le fichier la
// refait) ; null : la source ne se lit pas sans faute (faute de lecture de l'arbre, module .js ou .ts qu'acorn ou esbuild refusent)
const coreTagReadings = new Map<string, { src: string, scriptLang: string, read: CoreTagReading | null }>()

export function coreTagReadingOf(src: string, file: string, scriptLang = 'civet'): CoreTagReading | null {
  const memo = coreTagReadings.get(file)
  if (memo?.src === src && memo.scriptLang === scriptLang) return memo.read
  let read: CoreTagReading | null
  try {
    read = /\.(?:js|ts)$/i.test(file) ? jsReading(src, file) : treeReading(src, file, scriptLang)
  }
  catch {
    read = null
  }
  coreTagReadings.set(file, { src, scriptLang, read })
  return read
}

// un composant .mjs, un module .civet, .coffee ou `nom.<langue>.mjs`, une classe `Nom.class.mjs` (du Civet) : l'arbre du lecteur unique (src/reader),
// chaque script dans sa langue — celle du module, le `lang` d'un bloc <script>, `scriptLang` pour un bloc sans `lang`. CoffeeScript n'a que des
// commentaires `#` : un `//` que Civet y prend pour un commentaire (`n //2`, la division entière collée à son second terme) est du code pour le
// compilateur CoffeeScript du projet, son texte compte — dans un script coffee
function treeReading(src: string, file: string, scriptLang: string): CoreTagReading | null {
  const component = isComponentFile(file)
  const lang      = /\.coffee(?:\.mjs)?$/.test(file) ? 'coffee' : component ? scriptLang : 'civet'
  const tree      = readFile(src, { file: file, lang: lang, ...(component ? {} : { module: true }) })
  if (tree.diagnostics.length > 0) return null
  const read: CoreTagReading = { code: [], html: [], values: [], tags: [], dynamic: [] }
  const coffee = new Set<Code>()
  traverse(tree, (n) => {
    if (n.kind === 'script' && n.code && n.lang === 'coffee') coffee.add(n.code)
  })
  const coffeeCode = (code: Code): boolean => coffee.has(code)
  const texts      = (code: Code): string[] => [...code.texts.filter(t => t.kind !== 'comment' || (coffeeCode(code) && (t.start === null || tree.source[t.start] !== '#'))).map(t => t.value), ...code.names.map(n => n.name), ...literalKeys(code.ast as acorn.Node | null, reveal)]
  for (const code of tree.codes) read.code.push(...texts(code))
  traverse(tree, (n) => {
    // les places de l'arbre sont celles de son texte (marque d'ordre des octets ôtée, fins de ligne `\r\n` ramenées à `\n`), pas celles de `src`
    if (n.kind === 'script' && !n.code) read.code.push(tree.source.slice(n.body.start, n.body.end))
    else if (n.kind === 'tag') {
      read.tags.push(n.name)
      if (REGEX_DYNAMIC_NAME.test(n.name)) read.dynamic.push({ attrs: n.attrs.flatMap(a => a.kind === 'attribute' && a.name ? [a.name.toLowerCase()] : []), spread: n.attrs.some(a => a.kind === 'spread') })
      for (const a of n.attrs) {
        if (!a.name) continue
        if (REGEX_HTML_WORD.test(a.name)) read.html.push(tree.source.slice(a.start, a.end))
        else if (a.kind === 'attribute' && (a.value === 'text' || a.value === 'bare')) read.values.push(a.interpolations.reduceRight((t, i) => t.slice(0, i.start - a.start) + t.slice(i.end - a.start), tree.source.slice(a.start, a.end)))
      }
    }
  })
  return read
}

// un module .js ou .ts : ses chaînes, gabarits et regex lus par acorn, les types d'un .ts ôtés d'abord par esbuild
function jsReading(src: string, file: string): CoreTagReading {
  const js      = /\.ts$/i.test(file) ? (createRequire(import.meta.url)('esbuild') as typeof import('esbuild')).transformSync(src, { loader: 'ts', charset: 'utf8' }).code : src
  const options = { ecmaVersion: 'latest', allowHashBang: true, allowReturnOutsideFunction: true } as const
  let ast: acorn.Node
  try {
    ast = acorn.parse(js, { ...options, sourceType: 'module', allowAwaitOutsideFunction: true })
  }
  catch {
    ast = acorn.parse(js, { ...options, sourceType: 'script' })
  }
  const texts: string[] = []
  walk.full(ast, (n: any) => {
    if (n.type === 'Literal' && typeof n.value === 'string') texts.push(n.value)
    else if (n.type === 'Literal' && n.regex) texts.push(n.regex.pattern)
    else if (n.type === 'TemplateElement') texts.push(n.value.cooked ?? n.value.raw)
  })
  texts.push(...literalKeys(ast))
  return { code: texts, html: [], values: [], tags: [], dynamic: [] }
}

// les clés écrites en toutes lettres d'un objet, d'une classe ou d'une déstructuration (`{ 'mjs-core-chart': … }`), qu'acorn-walk ne visite pas quand
// elles ne sont pas calculées : une table de fabriques nomme la balise par sa clé (`for tag of Object.keys(fabriques)`). `back` : le texte rendu
// dans son écriture (raccourcis déguisés du lecteur)
function literalKeys(ast: acorn.Node | null, back: (s: string) => string = (s) => s): string[] {
  const keys: string[] = []
  const key  = (p: any): void => {
    if (!p.computed && p.key?.type === 'Literal' && typeof p.key.value === 'string') keys.push(back(p.key.value))
  }
  if (ast) walk.full(ast, (n: any) => {
    if (n.type === 'Property' || n.type === 'MethodDefinition' || n.type === 'PropertyDefinition') key(n)
    else if (n.type === 'ObjectPattern') n.properties.forEach(key)
  })
  return keys
}

// fichiers du cœur que l'atelier de thème (/__mjs/theme, src/server/theme-viewer.mjs) appelle : ce que `scanCompiledFeatures`
// relève dans son code compilé, ni plus ni moins (tests/theme-atelier-coeur-developpement.test.ts le garde) — cf. resolveRuntimeFiles
const THEME_VIEWER_RUNTIME = ['mjs_deep.ts', 'mjs_destroy_hooks.ts', 'mjs_for.ts', 'mjs_for_nested.ts', 'mjs_if.ts', 'mjs_lifecycle.ts']

// modes de rendu qui ADOPTENT le DOM du serveur (mjs_hydrate.ts) — formes CANONIQUES, cf.
// `normalizeMode` (src/server/render-routes.ts) : `ssr` seul y devient `ssr:replace`, qui n'adopte
// rien (il jette la photo serveur et reconstruit la vue), comme `csr` et `prerender`.
const HYDRATING_MODES = new Set<string>(['ssr:markers', 'ssr:positional', 'ssr:diff'])

// unité en attente d'émission (phase A → phase C, cf. compile()). 'cold' : code
// fraîchement compilé (repères non résolus dans `code`), prêt à écrire dès que ses `deps`
// (stems) ont tous un chemin final. 'cached' : cache-hit CANDIDAT (contenu source inchangé
// depuis le tour précédent) — sa validité réelle ne se décide qu'en phase C, une fois le
// cœur/les feuilles split connus (cf. `CacheEntry.embeds`) ; si périmée, elle est recompilée
// au chemin froid et rejoint le pool 'cold'.
type PendingUnit =
  | { kind: 'cold'; file: string; stem: string; ext: string; code: string; map?: string; deps: string[]; features: string[]; cacheFields?: Omit<CacheEntry, 'hashedPath' | 'gen' | 'embeds' | 'features'> }
  | { kind: 'cached'; file: string; stem: string; cached: CacheEntry }

// cache sur disque (`mjs build --cache`, cf. Bundler.loadDiskCache) : Set et Map gardent leur forme à l'aller-retour JSON (fichiers
// publiés et leurs variantes) ; la marque commence par un caractère nul, qu'aucun nom de fichier, de store ou de mise en page ne porte
const DISK_SET           = '\u0000set'
const DISK_MAP           = '\u0000map'
const DISK_CACHE_VERSION = 1
// élagage (cf. Bundler.pruneDiskCache) : les clés gardées, les plus récemment servies, et la forme du nom de leur fichier
const DISK_CACHE_KEYS    = 4
const DISK_CACHE_KEY     = /^[0-9a-f]{16}\.json$/
export const encodeDiskCache = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) => v instanceof Set ? { [DISK_SET]: [...v] } : v instanceof Map ? { [DISK_MAP]: [...v] } : v)
export const decodeDiskCache = (text: string): any => JSON.parse(text, (_key, v: any) => {
  if (v === null || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).length !== 1) return v
  if (DISK_SET in v) return new Set(v[DISK_SET])
  if (DISK_MAP in v) return new Map(v[DISK_MAP])
  return v
})

// raisons d'un cache sur disque écarté (construction complète), et leur message
const DISK_CACHE_SKIPS = {
  'first':      'bundler.index.cache-reason-first-passage',
  'config':       'bundler.index.cache-reason-config',
  'framework':    'bundler.index.cache-reason-framework',
  'settings':     'bundler.index.cache-reason-settings',
  'unreadable':    'bundler.index.cache-reason-unreadable',
  'node-modules': 'bundler.index.cache-reason-node-modules',
  'rebuild':      'bundler.index.cache-reason-rebuild',
} as const
type DiskCacheSkip = keyof typeof DISK_CACHE_SKIPS
/** empreintes qui composent la clé du cache sur disque, gardées pour dire ce qui a changé quand la clé n'a pas de fichier */
interface DiskCacheParts { config: string; framework: string; settings: string }
interface DiskCacheFile {
  version:    number
  mangleGen:  number
  classesSig: string
  entries:    [string, CacheEntry][]
  published:  [string, { name: string, variants: Set<string> }][]
  /** dépendance, son état (cf. Bundler.depState), les unités qui en dépendent */
  dependents: [string, string, string[]][]
  /** noms gardés sous `files/` que cette clé cite (cf. Bundler.pruneDiskCache) */
  names:      string[]
  /** production : la place de chaque fichier dans la suite des minifications (cf. Bundler.flushPendingMinifyTasks) */
  trail?:     [string, MangleStep][]
  /** lectures rapides des sources (cf. Bundler.scanSource) : `[clé, date en ns, taille, relevé]` */
  scans?:     [string, string, number, unknown][]
  /** empreintes des dépendances (cf. Bundler.depDigest) : `[chemin, date en ns, taille, empreinte]` */
  digests?:   [string, string, number, string][]
}
/** un fichier dans la suite des minifications d'une construction de production : l'empreinte du cache des noms courts juste avant lui,
 *  les noms qu'il y a ajoutés, et le nom court de chaque propriété `_mjs_*` qu'il cite */
interface MangleStep { before: string; delta: Record<string, string | false>; uses: Record<string, string | false> }

// propriétés `_mjs_*` du code à une place de propriété : après un point (`a._mjs_x`, `a?._mjs_x`), clé d'objet ou de déstructuration
// (`{ _mjs_x: … }`, `{ _mjs_x }`, `{ a, _mjs_x, b }`), membre de classe ou d'objet (`get _mjs_x()`, `_mjs_x = …`, `_mjs_x() {`, champ
// nu), en début de ligne après une valeur quand le point-virgule manque (`a = 1` puis `_mjs_x = 2`) ; un nom lié dans le code (`const`,
// `let`, `var`, `function`, `catch`, paramètre de `=>`) n'est pas relevé à une place de variable, ni dans une liste entre parenthèses
// ou crochets. Dans le doute, relevé : une unité dont un nom relevé manque au cache des noms garde son tour ; un nom que le relevé ne
// voit pas (séquence d'échappement…) ne coûte qu'un rejeu de sa minification (cf. flushPendingMinifyTasks)
const PROPERTY_NAME = /(?<![\p{ID_Continue}$\u200c\u200d#\\])_mjs_[\p{ID_Continue}$\u200c\u200d]*/gu
const BOUND_NAME    = /(?:(?<![\p{ID_Continue}$])(?:const|let|var|function)\s+|(?<![\p{ID_Continue}$])catch\s*\(\s*)(_mjs_[\p{ID_Continue}$\u200c\u200d]*)|(_mjs_[\p{ID_Continue}$\u200c\u200d]*)\s*=>/gu
const LAST_WORD     = /[\p{ID_Continue}$]+$/u
const LINE_BREAK    = /[\n\r\u2028\u2029]/
const VALUE_END     = /[\p{ID_Continue}$)\]'"`]/u
// forme abrégée d'un nom lié au milieu d'une liste (`, _mjs_x,`) : relevée, sauf dans une liste entre parenthèses ou crochets (accolade
// ouvrante la plus proche, hors `import { … }` et `export { … }`) ; liste trop longue pour être remontée : relevée
const inBraces = (code: string, from: number): boolean => {
  const stop = Math.max(-1, from - 10_000)
  let depth  = 0
  for (let k = from; k > stop; k--) {
    const c = code.charAt(k)
    if (c === ')' || c === ']' || c === '}') depth++
    else if (c === '(' || c === '[' || c === '{') {
      if (depth > 0) depth--
      else return c === '{' && !/(?<![\p{ID_Continue}$])(?:import|export)\s*$/u.test(code.slice(Math.max(0, k - 8), k))
    }
  }
  return stop >= 0
}
const propertyNames = (code: string): string[] => {
  const bound = new Set<string>()
  for (const m of code.matchAll(BOUND_NAME)) {
    const name = m[1] ?? m[2]
    if (name !== undefined) bound.add(name)
  }
  const found = new Set<string>()
  for (const m of code.matchAll(PROPERTY_NAME)) {
    const name = m[0]
    if (found.has(name)) continue
    let i = (m.index ?? 0) - 1
    let j = (m.index ?? 0) + name.length
    while (i >= 0 && /\s/.test(code.charAt(i))) i--
    while (j < code.length && /\s/.test(code.charAt(j))) j++
    const before = code.charAt(i)
    const after  = code.charAt(j)
    const word   = LAST_WORD.exec(code.slice(Math.max(0, i - 7), i + 1))?.[0] ?? ''
    const start  = before === '' || before === '{' || before === '}' || before === ';'
    // début de ligne après une valeur, point-virgule absent : membre de classe ou instruction neuve ; fin de ligne ou de bloc juste
    // après le nom : champ sans valeur
    const fresh  = VALUE_END.test(before) && LINE_BREAK.test(code.slice(i + 1, m.index ?? 0))
    const ends   = after === ';' || after === '}' || after === '' || LINE_BREAK.test(code.slice((m.index ?? 0) + name.length, j))
    const list   = before === '{' || before === ','
    const assign = after === '=' && code.charAt(j + 1) !== '=' && code.charAt(j + 1) !== '>'
    const member = word === 'get' || word === 'set' || word === 'static' || word === 'async' || before === '*'
    const field  = !bound.has(name) && (((after === '(' || assign) && (start || fresh || before === ',')) || (ends && (start || fresh)))
    const short  = list && (after === '}' || after === ',') && (!bound.has(name) || before === '{' || after === '}' || inBraces(code, i - 1))
    if ((before === '.' && code.charAt(i - 1) !== '.') || (list && after === ':') || short || member || field) found.add(name)
  }
  return [...found]
}

// propriétés `_mjs_*` qu'un code non minifié peut citer ; relevé large (chaînes et commentaires compris) : un nom de trop ne fait que
// refuser une reprise
const mangledProps = (code: string): string[] => [...new Set(code.match(/_mjs_[\p{ID_Continue}$\u200c\u200d]*/gu) ?? [])]

// empreinte du cache des noms courts, indépendante de l'ordre de ses clés
const mangleDigest = (cache: Record<string, string | false>): string => createHash('sha256').update(JSON.stringify(Object.keys(cache).sort().map(k => [k, cache[k]]))).digest('hex')

// empreinte courte d'un fichier que le cache sur disque reprend sans le relire : module côté serveur d'une classe globale, carte d'une
// unité (cf. CacheEntry.nodeClass, CacheEntry.mapDigest)
const contentDigest = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex').slice(0, 16)

// registre des sorties de la construction servie contre celui de la construction complète faite à part : sur place, il cite encore
// ce que la purge va retirer (le fichier d'un composant retiré des sources, un ancien fragment de traduction) ; il est juste s'il cite
// tout ce que cite la construction complète, et en plus seulement ce que citait le registre d'avant (cf. verifyDiskCache)
function registryCovers(served: string, full: string, start: string | null): boolean {
  let a: any, b: any, s: any
  try { a = JSON.parse(served); b = JSON.parse(full); s = start === null ? {} : JSON.parse(start) } catch { return served === full }
  const lists = (o: any): Map<string, unknown[]> => {
    const found = new Map<string, unknown[]>()
    for (const [k, v] of Object.entries(o ?? {})) {
      if (Array.isArray(v)) found.set(k, v)
      else if (v !== null && typeof v === 'object') for (const [l, w] of Object.entries(v)) found.set(`${k}/${l}`, Array.isArray(w) ? w : [w])
      else found.set(k, [v])
    }
    return found
  }
  const [la, lb, ls] = [lists(a), lists(b), lists(s)]
  for (const key of new Set([...la.keys(), ...lb.keys()])) {
    const mine   = new Set(la.get(key) ?? [])
    const theirs = new Set(lb.get(key) ?? [])
    const before = new Set(ls.get(key) ?? [])
    for (const x of theirs) if (!mine.has(x)) return false
    for (const x of mine) if (!theirs.has(x) && !before.has(x)) return false
  }
  return true
}

// index des images de la construction servie contre celui de la construction complète faite à part : sur place, il garde aussi les
// images des constructions d'avant dont les variantes sont encore là, et il ne cite pas celles d'un composant repris du cache quand
// aucune construction d'avant ne les y a mises ; il est juste si chaque image qu'ils citent tous deux y a les mêmes variantes (ces
// fichiers-là sont comparés à l'octet, comme les autres)
function imageIndexAgrees(served: string, full: string): boolean {
  const mine = parseImageIndex(served)
  for (const [key, list] of parseImageIndex(full)) if (mine.has(key) && JSON.stringify(mine.get(key)) !== JSON.stringify(list)) return false
  return true
}

// version d'un paquet installé, '?' s'il est introuvable (la clé change alors avec lui)
function packageVersion(req: ReturnType<typeof createRequire>, name: string): string {
  try { return String(req(`${name}/package.json`).version) }
  catch { /* champ `exports` qui ne l'ouvre pas : remontée depuis son entrée */ }
  try {
    for (let dir = dirname(req.resolve(name)); dir !== dirname(dir); dir = dirname(dir)) {
      const file = join(dir, 'package.json')
      if (!existsSync(file)) continue
      const pkg = JSON.parse(readFileSync(file, 'utf-8'))
      if (pkg.name === name) return String(pkg.version)
    }
  }
  catch { /* paquet absent */ }
  return '?'
}

// empreinte du framework pour la clé du cache sur disque : node, les compilateurs tiers, et chaque fichier des dossiers donnés (son code,
// son cœur, ses modules cœur) ; calculée une fois par processus
const frameworkPrints = new Map<string, string>()
function frameworkPrint(dirs: string[]): string {
  const memo = frameworkPrints.get(dirs.join('\0'))
  if (memo !== undefined) return memo
  const hash = createHash('sha256').update(`node@${process.versions.node}\0`)
  const req  = createRequire(import.meta.url)
  const seen = new Set<string>()
  for (const name of ['esbuild', '@danielx/civet', 'coffeescript', 'sass', 'acorn']) hash.update(`${name}@${packageVersion(req, name)}\0`)
  for (const dir of dirs) {
    if (dir === '' || !existsSync(dir)) continue
    for (const rel of (readdirSync(dir, { recursive: true }) as string[]).sort()) {
      const file = join(dir, rel)
      if (seen.has(file)) continue
      seen.add(file)
      try {
        if (statSync(file).isFile()) hash.update(`${rel}\0`).update(readFileSync(file))
      }
      catch { /* lien cassé : sans contenu */ }
    }
  }
  const print = hash.digest('hex')
  frameworkPrints.set(dirs.join('\0'), print)
  return print
}

export interface CacheEntry {
  hash: string
  /** Génération du compile() qui a écrit cette entrée (cf. `Bundler.compileGeneration`
   * et `cacheHitsThisCompile`) — distingue un cache-hit INTRA-compile (entrée posée PENDANT ce même
   * compile(), assets annexes déjà émis ce tour-ci, inoffensif) d'un hit INTER-compile (entrée d'un
   * compile() antérieur, assets annexes hors de `emittedThisCompile`). */
  gen: number
  // (champ `output` supprimé : jamais relu — il retenait en RAM le bundle
  // minifié de CHAQUE fichier pendant toute la vie d'un process watch.)
  hashedPath: string
  usedAnimations?: string[]
  /** @internal cf. TranspileDataLike.unnamedSettingAnimations : relevé pour la seule construction */
  unnamedSettingAnimations?: string[]
  // ceux de usedAnimations que l'appli définissait (un `*.effects.mjs`) quand le composant s'est compilé : le cache les compare aux noms définis d'un tour
  // ultérieur, un nom qui change de statut (défini ou non) recompile le composant
  appAnimations?: string[]
  definedAnimations?: string[]
  /** Jumeau CSS de usedAnimations (cf. TranspileDataLike.sharedCssNames) —
   * réinjecté dans `this.requestedSharedSheets` sur un cache-hit, sinon un
   * composant inchangé disparaîtrait de la validation au rebuild incrémental. */
  sharedCssNames?: string[]
  /** tailles du texte rendues adaptables par CE composant — réinjectées sur un cache-hit : le bloc :root de la feuille racine
   *  se refait à chaque compile() depuis tous les composants (cf. transpiler/font-size) */
  fontSizes?: string[]
  includedPartials?: string[]
  /** Modules `.civet` / `.coffee` importés via `@import name 'path'`. Tracked
   * pour que le watcher invalide les .mjs parents quand un module change. Avec eux, les fichiers que l'unité cite par
   * `µasset(…)` (un .js cité entraîne ses voisins) : ils entrent dans le hash, et le cache qui resert l'unité sait
   * quels fichiers publiés garder au précache (cf. keepCachedAssets). */
  importedModules?: string[]
  /** fichiers `*.types.mjs` dont dépend CE composant (il cite une règle nommée) — entrent dans le
   *  hash : une règle changée le recompile */
  typesDeps?: string[]
  /** fichiers `*.effects.mjs` dont dépend CE composant (il pose un effet de l'appli) — même rôle */
  effectsDeps?: string[]
  /** règles de ses stores (`$$x` dans son <vars>) — réinjectées sur un cache-hit, cf. pendingStoreTypes */
  storeTypes?: Record<string, string>
  /** avertissements de section de CE fichier (2e <script> jeté, composant sans HTML…) — redits sur un
   *  cache-hit : sans eux, `lint.emptyComponent: "error"` cessait d'échouer au tour suivant de `mjs dev` */
  sectionWarnings?: string[]
  /** Variables de thème $$ (registre du build) — jumeau de sharedCssNames
   * ci-dessus : réinjectés dans `this.pendingVarData` sur un cache-hit, sinon
   * un composant inchangé disparaîtrait du registre au rebuild incrémental. */
  baseCss?: string
  layoutCss?: Record<string, string>
  themeVars?: { name: string; variant: string; line: number; doc: string }[]
  varsRead?: string[]
  /** relevé des contrôles de construction — réinjecté sur un cache-hit, cf. pendingChecks */
  checks?: BuildChecks
  /** Références de tags `<@nom>` du fichier — jumeau de sharedCssNames/themeVars
   * ci-dessus, même raison, mais la conséquence est plus grave : sans réinjection
   * dans `this.pendingTagRefs` sur un cache-hit, les MODULES CŒUR réclamés par un
   * composant inchangé ne sont plus recompilés au rebuild incrémental et
   * DISPARAISSENT de `µ.paths` (resolveTagShortcuts ne voit plus la demande) — leur
   * balise 404 en silence jusqu'au prochain redémarrage. Invisible en `mjs build`
   * (cache froid à chaque process), fatal en `mjs dev` (Bundler.watch() garde la
   * MÊME instance toute la session). */
  tagRefs?: { name: string; kind: TagRefKind; layoutLiteral?: string; attrs?: TagRef['attrs'] }[]
  /** Jumeau de tagRefs ci-dessus, même raison : dépendances directes de balises
   * (cf. collectDirectComponentDeps, generator/compile.ts) — sans réinjection dans
   * `this.pendingComponentDeps` sur un cache-hit, un composant inchangé disparaît de
   * la table de préchargement au rebuild incrémental (writeManifest, µ_DEPS). */
  componentDeps?: string[]
  /** chemins RÉELS embarqués par CE fichier à sa dernière émission (cœur, feuilles split et
   * fichiers d'effets qu'il cite, unités qu'il importe, triés) : un cache-hit n'est valide EN PHASE C
   * que si chacun de ces chemins est encore embarquable ce tour-ci ou est l'adresse d'une unité
   * elle-même reprise, et que le cœur courant y figure (sinon périmé, recompilé au chemin froid, cf.
   * emitPendingUnits()) : son empreinte ne suit que les sources de ses dépendances, pas leur adresse.
   * Remplace le sel de hash (cssSalt/coreHashedPath dans le hash lui-même, retiré). */
  embeds?: string[]
  /** signaux compilés (scanCompiledFeatures) de CE fichier, hydratés dans
   * `this.pendingFeatures` sur un cache-hit — jumeau de usedAnimations : sans réinjection, un
   * composant inchangé disparaîtrait de `collectUsedFeatures()` au rebuild incrémental. */
  features?: string[]
  /** symboles du CONTRAT appelés par CE fichier (collectCoreCalls, core-contract.ts), hydratés
   * dans `this.pendingCoreCalls` sur un cache-hit — jumeau exact de features ci-dessus. Sans
   * réinjection, un composant inchangé cesserait de réclamer ce qu'il appelle : la garde de
   * bundleRuntime() ne verrait plus son besoin, et laisserait passer le cœur amputé qui le tue. */
  coreCalls?: string[]
  /** mode 'bundle' SEULEMENT (jamais rempli en mode 'split', où l'unité vit sur disque et
   * `hashedPath` suffit à la relire) : code JS minifié final de CE fichier (repères déjà
   * résolus en spécificateurs virtuels 'mjs:...') et sa carte de source, gardés en RAM —
   * aucune unité n'étant écrite sur disque en mode bundle, un cache-hit ne peut rien relire
   * du filesystem. `embeds` reste `[]` pour ces entrées (cf. emitSingleFile()) : la validité
   * d'un cache-hit ne dépend plus du cœur/des styles, seulement de `hash` (contenu+deps). */
  code?: string
  map?: string
  /** noms courts que CE fichier peut porter par nom sur une instance (cf. collectInstanceNames,
   * minify.ts), relevés à sa dernière compilation froide — réinjectés dans la réservation du tour
   * sur un cache-hit, jumeau de usedAnimations. Vide hors minification. */
  reservedNames?: string[]
  /** génération du cache de raccourcissement (`Bundler.mangleGeneration`) au moment où CE code a
   * été minifié : un cache-hit n'est confirmé en phase C que si elle est encore la génération
   * courante — sinon une correspondance qu'il utilise a été retirée entre-temps, il est
   * recompilé au chemin froid comme une entrée périmée. */
  mangleGen?: number
  /** classe globale SEULEMENT : empreinte du contenu de son module côté serveur (`node/<Classe>.js`) à sa dernière compilation ; le
   * cache sur disque le garde sous `files/` à un nom qui la porte (cf. keptNodeClassName), d'où une reprise le remet en place */
  nodeClass?: string
  /** cache sur disque : empreinte du contenu de la carte (`.map`) de CE fichier, gardée sous `files/` ; la carte porte le nom de son
   * .js, pas de son contenu : une reprise compare la carte en place à cette empreinte, sans relire `files/` (cf. restoreWanted) */
  mapDigest?: string
}

// Fin (exclue) de la parenthèse/du crochet/de l'accolade ouvert en `s[openIdx]` — profondeur
// consciente de `(`/`[`/`{` mêlés (un appel dans une valeur par défaut compte), guillemets et
// gabarits traversés sans s'y arrêter. -1 si jamais refermé (motif abandonné proprement plutôt
// que de boucler dans le vide).
function matchingBracket(s: string, openIdx: number): number {
  const close = s[openIdx] === '{' ? '}' : ']'
  let depth = 0
  for (let i = openIdx; i < s.length; i++) {
    const c = s[i]
    if (c === '\'' || c === '"' || c === '`') { const e = skipQuotedOrTemplate(s, i, c); if (e < 0) return -1; i = e - 1; continue }
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') { depth--; if (depth === 0 && c === close) return i }
  }
  return -1
}

/** Fin (exclue) d'une chaîne/d'un gabarit ouvert en `start` avec le délimiteur `quote`, -1 s'il ne se
 *  ferme pas — une chaîne par le balayeur commun (quoteClose), un gabarit ici : il ne se ferme qu'hors
 *  de ses accolades, sans être traversé caractère à caractère pour ses `${…}` (inutile ici : seule la
 *  position de la fermeture compte, jamais son contenu). */
function skipQuotedOrTemplate(s: string, start: number, quote: string): number {
  if (quote !== '`') {
    const end = quoteClose(s, start)
    return end < s.length ? end + 1 : -1
  }
  let i = start + 1
  let braceDepth = 0   // à l'intérieur d'un ${…} de gabarit
  while (i < s.length) {
    const c = s[i]
    if (c === '\\') { i += 2; continue }
    if (braceDepth === 0 && c === '`') return i + 1
    if (c === '{') braceDepth++
    else if (c === '}' && braceDepth > 0) braceDepth--
    i++
  }
  return -1
}

/** Position du premier `ch` de `s` à PROFONDEUR ZÉRO (jamais dans une chaîne/un gabarit, ni
 *  dans une paire `()`/`[]`/`{}` imbriquée) — -1 si absent. */
function topLevelIndexOf(s: string, ch: string): number {
  let depth = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\'' || c === '"' || c === '`') { const e = skipQuotedOrTemplate(s, i, c); if (e < 0) return -1; i = e - 1; continue }
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (depth === 0 && c === ch) return i
  }
  return -1
}

/** Éléments de `s` séparés par une virgule à PROFONDEUR ZÉRO. */
function splitTopLevelComma(s: string): string[] {
  const parts: string[] = []
  let depth = 0, start = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '\'' || c === '"' || c === '`') { const e = skipQuotedOrTemplate(s, i, c); if (e < 0) { i = s.length; break }; i = e - 1; continue }
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (depth === 0 && c === ',') { parts.push(s.slice(start, i)); start = i + 1 }
  }
  parts.push(s.slice(start))
  return parts
}

/** Retire les espaces de tête/fin de `masked`/`raw` (même longueur, même intervalle appliqué
 *  aux deux) — décision prise sur `raw` : un espace introduit par le masquage (guillemet blanchi
 *  en tête d'élément, ex. `'a-b': x`) n'est pas un espace RÉEL, seul `raw` sait faire la
 *  différence ; trimmer sur `masked` mangerait ce guillemet sans retour possible. */
function trimAligned(masked: string, raw: string): [string, string] {
  let start = 0
  let end = raw.length
  while (start < end && /\s/.test(raw[start])) start++
  while (end > start && /\s/.test(raw[end - 1])) end--
  return [masked.slice(start, end), raw.slice(start, end)]
}

/**
 * Identifiants LIÉS par un motif de déstructuration (`pattern` commence par `{` ou `[`, ou est
 * un identifiant nu avec valeur par défaut facultative) — récursif pour l'imbrication. N'est
 * PAS un vrai parseur JS (une valeur par défaut avec ternaire imbriquant un `:` peut abuser la
 * détection de la clé d'un objet, cf. le garde-fou `validKey` ci-dessous) : suffisant pour
 * reconnaître ce que Civet compile réellement pour `{...} := expr`/`[...] := expr`.
 * `pattern` (masqué, chaînes/gabarits/commentaires blanchis, même longueur) porte tout le
 * découpage structurel (accolades, virgules, `:` de tête) — un commentaire de fin de ligne avec
 * un `{`/`,`/`:` littéral ne doit pas fausser le comptage. `patternRaw` (texte réel, toujours
 * même longueur que `pattern`) ne sert qu'à relire un caractère que le masquage efface : une clé
 * littérale ENTRE GUILLEMETS, cf. `validKey` ci-dessous.
 */
function bindingIdentifiers(pattern: string, patternRaw: string): string[] {
  const [trimmed, trimmedRaw] = trimAligned(pattern, patternRaw)
  if (trimmed === '') return []                                 // trou d'un tableau : [a, , b]
  if (trimmed.startsWith('...')) return bindingIdentifiers(trimmed.slice(3), trimmedRaw.slice(3))
  if (trimmed[0] === '{' || trimmed[0] === '[') {
    const close = matchingBracket(trimmed, 0)
    if (close < 0) return []
    const inner            = trimmed.slice(1, close)
    const innerRaw         = trimmedRaw.slice(1, close)
    const isObject         = trimmed[0] === '{'
    const idents: string[] = []
    let offset             = 0
    for (const element of splitTopLevelComma(inner)) {
      // même intervalle que `element` reporté sur `innerRaw` (longueurs alignées) ; +1 pour la
      // virgule consommée par splitTopLevelComma entre deux éléments
      const elementRaw = innerRaw.slice(offset, offset + element.length)
      offset += element.length + 1
      const [el, elRaw] = trimAligned(element, elementRaw)
      if (el === '') continue
      if (!isObject) { idents.push(...bindingIdentifiers(el, elRaw)); continue }
      // objet : `clé: cible` (renommage/nid) ou raccourci `clé` (+ défaut) — un `:` trouvé
      // n'est un vrai séparateur clé/cible QUE si ce qui le précède ressemble à une clé
      // (identifiant, chaîne, nombre, `[calculée]`) ; sinon (ex. un `?:` ternaire dans une
      // valeur par défaut) l'élément entier reste un raccourci. `cle` se lit sur `elRaw` (texte
      // réel) : sur la vue masquée, une clé entre guillemets (`'a-b'`) est blanchie guillemets
      // compris et ne matche plus jamais `(['"]).*\1`.
      const colon = topLevelIndexOf(el, ':')
      const key = colon >= 0 ? elRaw.slice(0, colon).trim() : ''
      const validKey = /^(?:[A-Za-z_$][\w$]*|(['"]).*\1|\d+|\[[\s\S]*\])$/.test(key)
      idents.push(...bindingIdentifiers(
        colon >= 0 && validKey ? el.slice(colon + 1) : el,
        colon >= 0 && validKey ? elRaw.slice(colon + 1) : elRaw
      ))
    }
    return idents
  }
  // IDENT ou IDENT = défaut — seule la partie AVANT le `=` top-level est une cible de liaison,
  // le reste (valeur par défaut) n'est jamais une déclaration.
  const eq    = topLevelIndexOf(trimmed, '=')
  const ident = (eq >= 0 ? trimmed.slice(0, eq) : trimmed).trim()
  return /^[A-Za-z_$][\w$]*$/.test(ident) ? [ident] : []
}

// Civet préserve les assignations top-level bares (`foo = 1`) telles quelles.
// En module ESM (strict mode), c'est illégal — CoffeeScript en mode `bare`
// les déclare automatiquement avec `var`. On reproduit ce comportement.
//
// Heuristique : repère les lignes `^<indent?>IDENT = ...` au top-level du
// fichier (pas dans une fonction), où IDENT n'est pas déjà précédé d'un
// `var`/`let`/`const`/`export`/`function`/etc. Préfixe `var ` au premier
// usage de chaque identifier ; les ré-assignations restent intactes.
//
// Exportée (pas seulement pour usage interne) pour permettre un test direct
// de cette fonction pure sans dépendre du compilateur Civet réel — cf. son
// test de régression pour le pourquoi (reproduire empiriquement, via du VRAI
// code Civet, le scénario précis ci-dessous s'est avéré peu fiable : le
// compilateur Civet infère très bien la portée dans la plupart des cas
// simples, le bug ne se manifeste que sur un agencement précis de son
// SORTIE déjà compilée).
export function autoDeclareTopLevelBareAssignments(js: string, fileName = 'inline.civet'): string {
  const lines = js.split('\n')
  // décision sur une vue MASQUÉE (chaînes/gabarits/commentaires blanchis, même longueur,
  // `\n` gardés) : une ligne DE TEXTE (doc exportée en gabarit) qui ressemble à une
  // déclaration ou une affectation bare ne doit jamais en être une — sans ce masquage, un
  // `total = 0` cité en exemple DANS un template literal recevait un `var` en plein milieu de
  // la chaîne (texte affiché corrompu, aucune erreur de build). Le TEXTE réécrit reste
  // toujours celui de `lines` (jamais la vue masquée) : seul le CHOIX de réécrire se décide dessus.
  const masked      = maskInertSameLength(js)
  const maskedLines = masked.split('\n')
  const declared = new Set<string>()
  // Patterns prouvant qu'un identifiant a déjà une déclaration côté Civet :
  // `var x`, `let x`, `const x`, `export var x`, `export let x`, `export const x`,
  // `export function x`, `function x()`, `for (let|var|const x ...`, etc.
  // `class Foo`, `function* gen` (avec ou sans espace autour de `*`) lient aussi leur nom : sans eux, leur réaffectation
  // recevait un `var` en double, module invalide
  const declRe = /\b(?:(?:var|let|const|class)\s+|function(?:\s*\*\s*|\s+))([a-zA-Z_$µ][\w$]*)/g
  // `var|let|const` suivi directement d'un `{`/`[` : déclaration par DÉSTRUCTURATION —
  // invisible à `declRe` ci-dessus, qui n'admet qu'un identifiant nu juste après le mot-clé.
  // Sans elle, chaque identifiant LIÉ (ex. `width` de `const {width, height} = getSize()`)
  // restait absent de `declared` : sa réaffectation plus bas recevait un `var` EN TROP — double
  // déclaration du même identifiant, `SyntaxError`, build en échec.
  const destructureRe = /\b(?:var|let|const)\s*(?=[{[])/g
  // ce scan portait sur TOUTES les
  // lignes, y compris celles INDENTÉES (corps de fonction/bloc). Une
  // déclaration LOCALE à une fonction imbriquée (`let count = 5` dans
  // `tick`) peuplait `declared` au même titre qu'une déclaration RÉELLEMENT
  // top-level — si le fichier contient PAR AILLEURS une assignation bare
  // top-level HOMONYME (`count = 0` en tête de fichier, sur une ligne que
  // Civet a laissée sans déclaration), `declared.has('count')` répondait à
  // tort `true` : aucun `var` n'était préfixé, l'assignation top-level
  // restait bare → `ReferenceError: count is not defined` en strict mode
  // ESM au chargement, alors que le build ne signalait RIEN (silencieux,
  // vert). Fix : n'alimente `declared` qu'à partir des lignes NON indentées
  // — même heuristique que celle déjà utilisée juste en dessous pour repérer
  // les assignations bare elles-mêmes ; une déclaration DANS une fonction ne
  // peut de toute façon jamais satisfaire le besoin d'un `var` top-level
  // (portées distinctes).
  for (let li = 0; li < maskedLines.length; li++) {
    const line = maskedLines[li]
    if (/^\s/.test(line)) continue
    const rawLine = lines[li]
    let m: RegExpExecArray | null
    while ((m = declRe.exec(line)) !== null) declared.add(m[1])
    while ((m = destructureRe.exec(line)) !== null) {
      const start = m.index + m[0].length
      for (const ident of bindingIdentifiers(line.slice(start), rawLine.slice(start))) declared.add(ident)
    }
  }
  // noms liés par un `import` de premier niveau (défaut, `* as ns`, `{ a, b as c }`, sur une ou plusieurs lignes) : lus
  // sur la vue masquée entière, une liste entre accolades pouvant s'étaler sur des lignes indentées
  for (const m of masked.matchAll(/^import\s+([^;]*?)\s+from\b/gm)) {
    let clause = m[1]
    const braces = clause.match(/\{([^}]*)\}/)
    if (braces) {
      for (const spec of braces[1].split(',')) {
        const name = spec.trim().split(/\s+as\s+/).pop()!.trim()
        if (/^[a-zA-Z_$µ][\w$]*$/.test(name)) declared.add(name)
      }
      clause = clause.replace(braces[0], '')
    }
    for (const part of clause.split(',')) {
      const name = part.trim().replace(/^\*\s*as\s+/, '')
      if (/^[a-zA-Z_$µ][\w$]*$/.test(name)) declared.add(name)
    }
  }
  // Heuristique simple : on ne préfixe que les lignes top-level (indentation 0).
  // Une ligne `IDENT = expr` (sans var/let/const/return/throw/await/etc devant)
  // est une assignation bare → ajout de `var `.
  const bareAssignRe = /^([a-zA-Z_$µ][\w$]*)\s*=(?!=|>)/
  const result = lines.map((line, i) => {
    const maskedLine = maskedLines[i]
    // Ignore les lignes indentées (intérieur de fonction/bloc) : elles ne
    // posent pas le problème ESM strict (la fonction englobante crée son
    // scope ; bare assignment dedans est `implicit global` mais ne crashe
    // pas tant que le module ne tourne pas en strict — en pratique, Civet
    // émet des `var` automatiquement à l'intérieur des fonctions).
    if (/^\s/.test(maskedLine)) return line
    const m = maskedLine.match(bareAssignRe)
    if (!m) return line
    const ident = m[1]
    if (declared.has(ident)) return line
    declared.add(ident)
    return 'var ' + line
  }).join('\n')
  // réaffectation d'un identifiant lié par `:=` (const, simple ou déstructuré, réaffectation
  // simple/composée/++/--, depuis n'importe quelle portée) : contrôle UNIQUE par résolution de
  // portée exacte sur le JS ci-dessus, une fois tous les `var` top-level posés — cf.
  // const-reassign.ts pour ce qu'une détection ligne à ligne comme celle au-dessus ne peut pas
  // voir (réaffectation dans un bloc indenté, depuis une fonction imbriquée sans homonyme local).
  const violation = findConstReassignment(result)
  if (violation) throw new Error(t('bundler.index.civet-reassignment-constant', { file: fileName, name: violation.name, line: violation.line }))
  return result
}


// µimport('chemin.js')/mjsimport('chemin.js') LITTÉRAL, forme NUE (appel
// direct, sans passer par un `@import name 'chemin'` nommé) : regex SŒUR de
// IMPORT_CALL_RE (preResolveAssets), extraite ICI en constante de module pour être
// réutilisée par `collectTransitiveImportClosure` — sinon un module .civet/.coffee
// @import-é qui appelle lui-même µimport() sur un asset voit ce dernier absent de la
// fermeture transitive (hash + reverse-map watch), staleness silencieuse en mjs dev.
const MU_IMPORT_CALL_RE = new RegExp(`${MU_IMPORT_BODY}\\s*\\(\\s*['"]([^'"]+)['"]\\s*\\)`, 'g')

// µimport 'chemin.js' / mjsimport 'chemin.js' LITTÉRAL, forme NUE SANS
// PARENTHÈSES (appel Civet/CoffeeScript sans parenthèses, légal côté compilation,
// cf. sigils.ts) : invisible à MU_IMPORT_CALL_RE ci-dessus, qui exige la
// parenthèse ouvrante — même staleness silencieuse que la forme avec parenthèses ci-dessus, côté forme nue.
// Garde de tête `(?<![\w.µ])` (cf. sigils.ts ~131) : évite un faux positif sur un
// identifiant plus long se terminant par le motif (ex. `xmjsimport 'a'`).
const MU_IMPORT_BARE_RE = new RegExp(`(?<![\\w.µ])${MU_IMPORT_BODY}[ \\t]+['"]([^'"]+)['"]`, 'g')

// une erreur du langage qui cite une ligne réécrite par la forme appelable de µajax (`µ._mjs_ajax`, `µ._mjs_tajax`) : la ligne écrite
// par l'auteur à sa place ; sa colonne et sa flèche suivent quand la fin de la ligne n'a pas été réécrite, sinon la flèche se retire
function authorLine(e: unknown, read: string, written: string): unknown {
  if (!(e instanceof Error)) return e
  const a = read.split('\n')
  const b = written.split('\n')
  if (a.length !== b.length) return e
  const l = e.message.split('\n')
  for (let k = 0; k < l.length; k++) {
    const i = a.indexOf(l[k])
    if (i === -1 || a[i] === b[i] || !/_mjs_t?ajax\b/.test(l[k])) continue
    const arrow = /^\s*\^+\s*$/.test(l[k + 1] ?? '') ? l[k + 1].indexOf('^') : -1
    const rest  = arrow === -1 ? null : a[i].slice(arrow)
    const col   = rest !== null && b[i].endsWith(rest) ? b[i].length - rest.length : -1
    l[k]        = b[i]
    if (arrow !== -1) l[k + 1] = col === -1 ? '' : ' '.repeat(col) + l[k + 1].trim()
    if (col !== -1) l[0] = l[0].replace(`:${i + 1}:${arrow + 1}:`, `:${i + 1}:${col + 1}:`)
  }
  e.message = l.filter((x, j) => x !== '' || j === 0).join('\n')
  return e
}

// un fichier cité par µimport/µasset dont la fermeture est suivie : bibliothèque (.js copié tel quel, .civet / .coffee compilé par son
// seul langage) ou module MJS compilé
const MODULE_OR_JS_RE = /\.(?:js|civet|coffee)(?:\.mjs)?$/i
// un module MJS : `outil.civet.mjs`, `outil.coffee.mjs` (µ fourni, `@import`, `type:`, recompilé quand un *.types.mjs change) ou
// `outil.js.mjs`, écrit en JavaScript — jamais un composant (cf. class-files.ts) ; une bibliothèque `.civet` / `.coffee`, compilée par
// son seul langage (cf. compileScriptModuleCold)
const JS_MODULE_EXT = '.js.mjs'
type ModuleExt = typeof MJS_MODULE_EXTS[number] | '.civet' | '.coffee'
const moduleExtOf     = (file: string): ModuleExt | null => MJS_MODULE_EXTS.find(e => file.endsWith(e)) ?? (file.endsWith('.civet') ? '.civet' : file.endsWith('.coffee') ? '.coffee' : null)
const moduleLang      = (ext: ModuleExt): 'civet' | 'coffee' | 'js' => ext.startsWith('.civet') ? 'civet' : ext.startsWith('.coffee') ? 'coffee' : 'js'
const moduleLangOf    = (file: string): string => moduleExtOf(file) === null ? '' : moduleLang(moduleExtOf(file)!)
const isLibraryExt    = (ext: ModuleExt): boolean => ext === '.civet' || ext === '.coffee'
// le nom d'un module ou d'une bibliothèque sans son extension : `outil.civet.mjs` et `outil.civet` donnent `outil`, `outil.js.mjs` garde `outil.js`
const moduleBaseName  = (file: string): string => basename(file).replace(/\.(?:civet|coffee)\.mjs$|\.[^.]*$/, '')

// une bibliothèque `.civet` / `.coffee` se lit sans la pré-passe de MJS : une écriture de MJS (directive, µ, nom de rune, ligne du
// dialecte) arrête la construction, et le refus nomme TOUS ses motifs, chacun à sa ligne du fichier quand elle est sûre, dans l'ordre
// du fichier : les MOTIFS_MAX premiers, la suite annoncée sans compte ; le message dit de nommer le fichier `nom.civet.mjs`
const PATTERNS_MAX = 10
export type LibraryPattern = { kind: 'directive' | 'mu' | 'rune' | 'hash' | 'isnt' | 'interpolation' | 'for-in' | 'assignment' | 'dialect', line: number | null, detail?: string }

// les noms globaux connus du navigateur, qu'une bibliothèque peut affecter sans les déclarer (`location = '/'`, `onresize = …`) : ceux
// de JavaScript, les propriétés et les méthodes de `window`, ses gestionnaires `on…` (cf. libraryAssignmentMotifs)
const BROWSER_GLOBALS = new Set([
  ...'globalThis Infinity NaN undefined eval isFinite isNaN parseFloat parseInt decodeURI decodeURIComponent encodeURI encodeURIComponent escape unescape AggregateError Array ArrayBuffer Atomics BigInt BigInt64Array BigUint64Array Boolean DataView Date Error EvalError FinalizationRegistry Float32Array Float64Array Function Int8Array Int16Array Int32Array Intl Iterator JSON Map Math Number Object Promise Proxy RangeError ReferenceError Reflect RegExp Set SharedArrayBuffer String Symbol SyntaxError TypeError Uint8Array Uint8ClampedArray Uint16Array Uint32Array URIError WeakMap WeakRef WeakSet'.split(' '),
  ...'window self document name location history navigation customElements locationbar menubar personalbar scrollbars statusbar toolbar status closed frames length top opener parent frameElement navigator clientInformation origin external screen visualViewport innerWidth innerHeight scrollX pageXOffset scrollY pageYOffset screenX screenLeft screenY screenTop outerWidth outerHeight devicePixelRatio event localStorage sessionStorage indexedDB caches crypto performance console isSecureContext crossOriginIsolated trustedTypes speechSynthesis scheduler cookieStore'.split(' '),
  ...'close stop focus blur open alert confirm prompt print postMessage requestAnimationFrame cancelAnimationFrame requestIdleCallback cancelIdleCallback getComputedStyle getSelection matchMedia moveTo moveBy resizeTo resizeBy scroll scrollTo scrollBy find captureEvents releaseEvents setTimeout setInterval clearTimeout clearInterval queueMicrotask structuredClone atob btoa fetch createImageBitmap reportError addEventListener removeEventListener dispatchEvent'.split(' '),
])
const isBrowserGlobal = (name: string): boolean => BROWSER_GLOBALS.has(name) || /^on[a-z]+$/.test(name)

// les directives d'une bibliothèque (`@import`, `@css`…, que son langage lirait autrement : `this.import(…)`) : chaque ligne que leur
// lecture blanchit (`cleaned`, cf. extractDirectives), et chaque ligne de code qui commence sans retrait par une directive que cette
// lecture laisse au code (`@css './s.css'`, que Civet lirait `this.css(…)`, qui casse au chargement : DIRECTIVE_LINE_RE, hors des
// textes) ; citée telle qu'écrite. Une ligne en retrait (`@display 'x'` dans une méthode) est du code. Une lecture qui change le
// nombre de lignes ne dit pas lesquelles : la première, sans ligne
export function libraryDirectives(src: string, cleaned: string, lang: string): LibraryPattern[] {
  const readLines = cleaned.split('\n')
  const lines     = src.split('\n')
  if (readLines.length !== lines.length) return [{ kind: 'directive', line: null, detail: (lines.find((l, i) => l !== readLines[i]) ?? '').trim() }]
  const view = importActiveView(src, lang).split('\n')
  return lines.flatMap((l, i) => l !== readLines[i] || (view[i].startsWith('@') && DIRECTIVE_LINE_RE.test(view[i])) ? [{ kind: 'directive' as const, line: i + 1, detail: l.trim() }] : [])
}

// ce que la passe du dialecte a réécrit dans une ligne (`avant` → `after`, cf. applyCivetDialectSugar) : un `#` de commentaire, `isnt`,
// une interpolation `#{…}`, une boucle `for … in`, une affectation déclarée (`.=`) ; rien de reconnu : une écriture du dialecte
function dialectKinds(before: string, after: string): LibraryPattern['kind'][] {
  const count = (text: string, re: RegExp) => text.match(re)?.length ?? 0
  const kinds = [] as LibraryPattern['kind'][]
  if (count(before, /#(?!\{)/g) > count(after, /#(?!\{)/g)) kinds.push('hash')
  if (count(before, /\bisnt\b/g) > count(after, /\bisnt\b/g)) kinds.push('isnt')
  if (count(before, /#\{/g) > count(after, /#\{/g)) kinds.push('interpolation')
  if (count(before, /\bin\b/g) > count(after, /\bin\b/g)) kinds.push('for-in')
  if (count(after, /\.=/g) > count(before, /\.=/g)) kinds.push('assignment')
  return kinds.length > 0 ? kinds : ['dialect']
}

// le refus d'une bibliothèque qui se sert de MJS : ses motifs dans l'ordre du fichier (ceux sans ligne à la fin), les MOTIFS_MAX
// premiers nommés ; `more` : d'autres motifs suivent
export function libraryRefusal(file: string, patterns: LibraryPattern[], more: boolean, lang: string): Error {
  const tries = [...patterns].sort((a, b) => (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER))
  const list  = tries.slice(0, PATTERNS_MAX).map(m => '\n  - ' + t('bundler.index.library-pattern', { kind: m.kind, line: m.line ?? undefined, detail: m.kind === 'dialect' ? (lang === 'coffee' ? 'CoffeeScript' : 'Civet') : m.detail })).join('')
  return new Error(t('bundler.index.library-uses-mjs', { file: basename(file), name: basename(file) + '.mjs', patterns: list, max: PATTERNS_MAX, more: more || tries.length > PATTERNS_MAX }))
}

// du code : ses voisins, ses imports et ses noms de module se résolvent sous sourceDir, jamais dans un dossier de assetDirs
const ASSET_CODE_RE = /\.(?:mjs|civet|coffee|js)$/i

function maskCodeBlocks(html: string): string {
  const blank = (m: string) => m.replace(/[^\n]/g, ' ')
  return html
    .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, blank)
    .replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, blank)
}

/** Directives `@import` d'un composant ou d'un module, `[texte, chemin]` : lecture PARTAGÉE avec le compilateur et les
 * entrées serveur (readImportDirectives, transpiler/directives.ts) — mêmes formes, mêmes endroits (jamais un `<pre>`,
 * un `<code>`, un `<style>`, un commentaire, une chaîne de `<script>` ni le texte d'un élément du gabarit). Une
 * directive écrite sur plusieurs lignes n'est pas suivie : le compilateur la refuse. Un module (`moduleLang` : 'civet',
 * 'coffee') se lit dans sa langue, ses chaînes et commentaires masqués. Exportée pour un test direct. */
export function extractImportMatches(content: string, moduleLang = ''): Array<[string, string]> {
  return readImportDirectives(content, moduleLang ? importActiveView(content, moduleLang) : undefined).filter(d => !d.multiligne).map(d => [d.text, d.target])
}

// ----------------------------------------------------------------------------
// VIEW_TAG_RE/VIEW_CSS_ATTR_RE : reconnaît `css="a b"` / `css='a b'`
// LITTÉRAL sur un `<@view …>`, dans le contenu BRUT d'un composant (avant transpile).
// Même forme que le groupe css du preprocess (generator/compile.ts, `<@view name
// [css="..."]…> → <metamjs-view id="name" css="..."…>`) — dupliquée à dessein plutôt que
// partagée entre les deux fichiers (même raison que emitSplitStyles()/bundleSharedStyles()
// plus bas : ce contrat est figé, un refactor inter-fichiers ferait courir un risque de
// régression pour un gain de factorisation mineur).
//
// Sert le filet de sécurité du mode css='split' (cf. Bundler.viewRequestedSheets,
// finalizeSplitStyles) : une feuille réclamée par cette voie SEULEMENT (jamais par `@css`)
// doit rester chargée d'office, exactement comme le runtime la charge (mjs_element.ts,
// `_mjs_applyLayout`, héritage `<metamjs-view css="…">`).
// ----------------------------------------------------------------------------
const VIEW_TAG_RE = /<@view\s+[\w-]+((?:\s+(?:css|data-mjs-vt|data-mjs-vt-p)=["'][^"']*["'])*)\s*\/?>/gi
const VIEW_CSS_ATTR_RE = /\bcss=(["'])([^"']*)\1/i

/** Noms de feuilles nommés par un `css="a b"` LITTÉRAL d'un `<@view>`, dans le contenu brut
 * d'un composant — masque `<pre>`/`<code>` (même garde qu'extractImportMatches ci-dessus :
 * une leçon de tuto qui AFFICHE `<@view x css="y">` en exemple ne doit rien réclamer).
 *
 * LIMITES ASSUMÉES (cf. finalizeSplitStyles, pas résolues ici) :
 *   - un `css={expression}` calculé (jamais entre guillemets) est invisible ICI par
 *     construction — seule la forme littérale se voit au build. Ce cas garde le
 *     comportement runtime actuel (avertissement à l'exécution si la feuille manque,
 *     cf. mjs_element.ts « Orphelin CSS hérité »), jamais forcé eager.
 *   - un `<@view>` posé dans un `<@include>` (partial, pas le composant lui-même) est
 *     également invisible ICI : cette fonction ne voit que le fichier .mjs tel qu'écrit,
 *     AVANT résolution des partials (même contenu que `_compileMjsInner` reçoit de
 *     `readFileSync`) — cas jugé marginal (`<@view>` cible un point de montage propre à
 *     UN composant, rarement partagé via partial).
 *
 * Exportée pour un test direct (fonction pure, sans dépendance à `this`), même esprit
 * qu'extractImportMatches. */
export function extractViewCssNames(content: string): string[] {
  const names: string[] = []
  for (const tagMatch of maskCodeBlocks(content).matchAll(VIEW_TAG_RE)) {
    const cssMatch = VIEW_CSS_ATTR_RE.exec(tagMatch[1])
    if (cssMatch) names.push(...cssMatch[2].split(/\s+/).filter(Boolean))
  }
  return names
}

// routeTargetsWithoutView — les routes dont la cible n'a aucune <@view> dans l'appli, sur le relevé de la compilation de chaque
// composant (BuildChecks : les vues de son gabarit tel que le compilateur le lit — partiels inclus, `{if}` compris, commentaires
// écartés, le script n'en fait pas partie —, ses blocs `<routes target>` avec leur ligne, les vues que sa table `@routes` nomme en
// toutes lettres) : la page de ces routes ne paraîtrait nulle part, refus de construction avec la forme, la ligne et la vue à écrire.
// Une vue au nom calculé ne se lit pas : pas de refus. Le contrôle porte sur toute l'appli : une cible dont la vue est écrite
// ailleurs passe, même quand son composant ne la porte pas. Un relevé qui n'a pas les vues (relevé d'une version d'avant) suspend le
// contrôle, comme un composant en échec (compile() ne le joue alors pas) : jamais de refus sur une lecture incomplète
export function routeTargetsWithoutView(scans: Array<{ file: string, checks?: any }>): Array<[string, Error]> {
  if (scans.some(r => !r.checks || !Array.isArray(r.checks.views))) return []
  const views = new Set(scans.flatMap(r => r.checks.views as string[]))
  const reject: Array<[string, Error]> = []
  for (const { file, checks } of scans) {
    for (const c of (checks.routeTargets ?? []) as Array<{ name: string, line: number }>) if (!views.has(c.name)) reject.push([file, new Error(t('bundler.route-no-view', { shape: `<routes target="${c.name}">`, target: c.name, line: c.line }))])
    for (const c of new Set((checks.scriptRouteTargets ?? []) as string[])) if (!views.has(c)) reject.push([file, new Error(t('bundler.route-no-view', { shape: `@routes['${c}']`, target: c, line: checks.scriptRoutesLine ?? 1 }))])
  }
  return reject
}

// ----------------------------------------------------------------------------
// ASSET_RE — reconnaît `µasset(...)` / `µ.asset(...)` / `mjsasset(...)` /
// `mjs.asset(...)` dans un texte déjà compilé (composant, module, mjs_core).
// Utilisée par `resolveMagicAssets` (méthode d'instance, cf. plus bas) ;
// exportée à plat (constante pure, aucune dépendance à `this`) pour un test
// direct — verrou µasset-dans-<@head> (cf. son test dédié).
//
// `buildHeadInjection`
// (transpiler/macros.ts) émet le contenu d'un <@head> en chaîne Civet
// SIMPLE-QUOTE avec échappement `\'` : un `<@head><style>@font-face {
// src: url(µasset('fonts/x.woff2')) }</style></@head>` compile donc en
// `µasset(\'fonts/x.woff2\')` (guillemets ÉCHAPPÉS), pas `µasset('…')`.
// Une version antérieure de cette regex exigeait un guillemet NU juste après
// `(`/avant `)` — le `\` intercalé faisait échouer tout le match : substitution
// ratée SILENCIEUSEMENT, l'appel `µasset(...)` littéral partait tel quel dans
// le fichier écrit, la police jamais chargée.
// Fix : tolère un backslash optionnel de chaque côté du guillemet interne —
// CAPTURÉ (groupes 2 et 3, pas juste consommé) pour être RÉINJECTÉ à
// l'identique côté remplacement (sinon le remplacement, ignorant l'échappement
// d'origine, referme PRÉMATURÉMENT la chaîne Civet/JS ENGLOBANTE sur le
// premier guillemet nu injecté — cf. le replacer de `resolveMagicAssets`).
// Backreference `\2\3` en fermeture (même présence de backslash + même
// guillemet) : apparie symétriquement ouverture/fermeture, le groupe
// paresseux `(.+?)` s'arrête pile au bon endroit (un chemin d'asset ne
// contient lui-même ni guillemet ni backslash). Groupe 1 (guillemet
// EXTÉRIEUR, cf. `"µasset('…')"` généré par la directive @import) inchangé.
// ----------------------------------------------------------------------------
export const ASSET_RE = /(['"]?)(?:µasset|µ\.asset|mjsasset|mjs\.asset)\((\\?)(['"])(.+?)\2\3\)\1/g

// ASSET_NAME_RE — le nom d'asset resté dans le code COMPILÉ après la passe des chemins écrits (cf. resolveAssetPatterns), sous ses quatre
// graphies (un alias, `mjsasset "…#{x}…"`, `mjs.asset(…)`, y arrive tel quel), appelé (`(` ou `?.(` : groupe 2) ou non ; ASSET_INDEX_RE,
// le nom lu par crochets (`µ['asset']`) ; ASSET_COMPUTED_HINT_RE, l'indice qui épargne la passe à un texte qui n'en porte aucun
const ASSET_NAME_RE          = /(µ\.asset|µasset|mjs\.asset|mjsasset)(?![\w$])(\s*(?:\?\.)?\(\s*)?/g
const ASSET_INDEX_RE         = /(?:µ|mjs)\s*\[\s*(['"`])asset\1\s*\]/g
const ASSET_COMPUTED_HINT_RE = /(?:µ|mjs)\.?asset(?![\w$])|(?:µ|mjs)\s*\[\s*['"`]asset['"`]\s*\]/

// les formes ÉCRITES d'un appel refusé, d'où authoredLine retrouve sa ligne : le nom de la rune, puis ce qui le suit
const ASSET_SHAPE_NAME   = '(?:µ|mjs)\\.?asset(?![\\w$])'
const ASSET_VALUE_SHAPE  = new RegExp(ASSET_SHAPE_NAME + '(?!\\s*\\??\\.?\\s*\\(|\\s+["\'`\\w$@])')
const ASSET_MEMBER_SHAPE = new RegExp('\\.' + ASSET_SHAPE_NAME)
const ASSET_INDEX_SHAPE  = /(?:µ|mjs)\s*\[\s*["'`]asset/

function escapeRegExp(x: string): string {
  return x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// readQuoted() : la position qui suit le guillemet fermant de la chaîne ouverte à `at`, -1 si elle ne se referme pas sur sa ligne
function readQuoted(src: string, at: number): number {
  for (let i = at + 1; i < src.length && src[i] !== '\n'; i++) {
    if (src[i] === '\\') i++
    else if (src[i] === src[at]) return i + 1
  }
  return -1
}

type AssetArgument = { end: number, texts: string[], key: string, concat: boolean, expression?: string }

// readAssetArgument() : l'argument d'un appel d'asset, de `at` (après la parenthèse ouvrante) à la parenthèse fermante : des morceaux
// joints par `+` à la profondeur 0 (chaînes, gabarits, expressions) ; null s'il ne se lit pas (second argument, `+` sans morceau)
function readAssetArgument(src: string, at: number): AssetArgument | null {
  const parts: string[] = []
  let depth = 0
  let from  = at
  let i     = at
  while (i < src.length) {
    const c = src[i]
    if (c === '\'' || c === '"') {
      i = readQuoted(src, i)
      if (i < 0) return null
      continue
    }
    if (c === '`') {
      const tpl = readAssetTemplate(src, i)
      if (!tpl) return null
      i = tpl.end
      continue
    }
    if (c === '(' || c === '[' || c === '{') depth++
    if ((c === ')' || c === ']' || c === '}') && depth > 0) {
      depth--
      i++
      continue
    }
    if (depth === 0 && c === ',') return null
    if (depth === 0 && (c === ')' || c === '+')) {
      parts.push(src.slice(from, i).trim())
      if (c === ')') return assetArgument(parts, i + 1)
      from = i + 1
    }
    i++
  }
  return null
}

// assetArgument() : les morceaux d'un argument, en motif — un gabarit seul garde ses morceaux écrits et sa clé (le gabarit sans son début
// ni sa fin écrits) ; des morceaux joints par `+` : les chaînes collées font les morceaux écrits, chaque suite d'expressions une partie
// calculée, et la clé recolle les morceaux du milieu derrière `''` (le `+` reste une concaténation de chaînes) ; une expression seule :
// `expression` (un nom passé tel quel)
function assetArgument(parts: string[], end: number): AssetArgument | null {
  if (parts.some(x => x === '')) return null
  const literal = (x: string) => (x[0] === '\'' || x[0] === '"') && readQuoted(x, 0) === x.length
  const cook    = (x: string) => x.replace(/\\(.)/g, '$1')
  if (parts.length === 1 && parts[0][0] === '`') {
    const tpl = readAssetTemplate(parts[0], 0)
    if (tpl && tpl.end === parts[0].length) {
      const raw = tpl.texts
      return { end, texts: raw.map(cook), key: '`' + parts[0].slice(1 + raw[0].length, tpl.end - 1 - raw[raw.length - 1].length) + '`', concat: false }
    }
  }
  if (parts.length === 1 && !literal(parts[0])) return { end, texts: [], key: '', concat: false, expression: parts[0] }
  const texts: string[] = ['']
  let computed = false
  for (const x of parts) {
    if (literal(x)) texts[texts.length - 1] += cook(x.slice(1, -1))
    else if (!computed) texts.push('')
    computed = !literal(x)
  }
  let first = 0
  while (first < parts.length && literal(parts[first])) first++
  let last = parts.length
  while (last > first && literal(parts[last - 1])) last--
  return { end, texts, key: `(''+${parts.slice(first, last).join('+')})`, concat: parts.length > 1 }
}

// assetShape() / patternShape() : la forme écrite d'un appel au nom passé tel quel, et d'un appel en motif (ses morceaux écrits, dans
// l'ordre, joints par une interpolation ou par `+`)
function assetShape(expression?: string): RegExp {
  return new RegExp(ASSET_SHAPE_NAME + '[\\s(?.]*' + (expression ? escapeRegExp(expression.replace(/^\$\./, '$')) + '(?![\\w$])' : ''))
}

function patternShape(texts: string[], concat: boolean): RegExp {
  const joint = concat ? '["\'`]\\s*\\+' : '(?:#\\{|\\$\\{)'
  const start = texts[0] !== '' ? '["\'`]' + escapeRegExp(texts[0]) + joint : (concat ? '[^"\'`\\s(]' : '["\'`](?:#\\{|\\$\\{)')
  return new RegExp(ASSET_SHAPE_NAME + '[\\s(?.]*' + start + texts.slice(1).filter(x => x !== '').map(x => '.*' + escapeRegExp(x)).join(''))
}

// authoredLine() : la ligne écrite par l'auteur qui porte l'appel refusé — la première, hors commentaire, qui répond à la forme exacte
// de l'appel (cf. ci-dessus), jamais une ligne d'avant qui cite seulement `asset` ; undefined sans texte ou sans ligne qui réponde
function authoredLine(authored: string | undefined, shape: RegExp): string | undefined {
  return authored?.split('\n').find(l => !/^\s*(?:#|\/\/)/.test(l) && shape.test(l))?.trim().slice(0, 160)
}

// readAssetTemplate() : lit le gabarit dont l'accent grave ouvrant est à `at` — ses morceaux écrits, bruts (un de plus que les parties
// calculées), et la position qui suit l'accent grave fermant ; null s'il ne se referme pas
function readAssetTemplate(src: string, at: number): { texts: string[], end: number } | null {
  const texts: string[] = []
  let text              = ''
  let i                 = at + 1
  while (i < src.length) {
    const c = src[i]
    if (c === '\\') {
      text += src.slice(i, i + 2)
      i    += 2
      continue
    }
    if (c === '`') {
      texts.push(text)
      return { texts, end: i + 1 }
    }
    if (c === '$' && src[i + 1] === '{') {
      texts.push(text)
      text = ''
      i    = skipTemplateExpression(src, i + 2)
      if (i < 0) return null
      continue
    }
    text += c
    i++
  }
  return null
}

// skipTemplateExpression() : la position qui suit l'accolade fermant la partie calculée ouverte juste avant `from` (accolades, chaînes
// et gabarits imbriqués sautés), -1 si elle ne se referme pas
function skipTemplateExpression(src: string, from: number): number {
  let depth = 1
  let i     = from
  while (i < src.length) {
    const c = src[i]
    if (c === '\'' || c === '"') {
      i++
      while (i < src.length && src[i] !== c) i += src[i] === '\\' ? 2 : 1
      i++
      continue
    }
    if (c === '`') {
      const inner = readAssetTemplate(src, i)
      if (!inner) return -1
      i = inner.end
      continue
    }
    if (c === '{') depth++
    if (c === '}' && --depth === 0) return i + 1
    i++
  }
  return -1
}
/** `µimage('chemin')` ou `µimage('chemin', 480, 960)` : chemin littéral, largeurs entières facultatives. */
export const IMAGE_CALL_RE = /(?:µimage|µ\.image|mjsimage|mjs\.image)\s*\(\s*['"]([^'"]+)['"]((?:\s*,\s*\d+)*)\s*\)/g
// --------------------------------------------------------------------------
// deriveUrlPrefix : convertit un outputDir système en path URL public.
//
// Convention : la majorité des hébergements servent leur doc-root depuis un
// dossier `public/` (Rails, Express, Vite, plain nginx avec root=public/...).
// Donc :
//   outputDir='public/modularjs'   → urlPrefix='/modularjs'
//   outputDir='public/assets/X'    → urlPrefix='/assets/X'
//   outputDir='dist'               → urlPrefix='/dist' (avec warning implicite)
//   outputDir='public'             → urlPrefix='' (la racine servie elle-même)
//
// Override possible via `BundlerOpts.urlPrefix` quand la convention ne tient
// pas (ex : path mounted ailleurs, basePath custom).
//
// EXPORTÉE : le rendu serveur compile dans un dossier de travail À LUI quand le projet émet un
// fichier unique (cf. server/render-compile-dir.ts) et doit alors imposer au Bundler interne le
// préfixe public du VRAI build — mêmes URLs d'assets dans le HTML rendu que celles que sert le
// back. Une seconde copie de cette convention dériverait de celle-ci sans prévenir.
// --------------------------------------------------------------------------
export function deriveUrlPrefix(outputDirRel: string): string {
  // Normalise les séparateurs, retire le slash final et le `./` de tête (`./dist` est `dist` : préfixe `/dist`, jamais `/./dist`)
  const normalized = outputDirRel.replace(/\\/g, '/').replace(/\/$/, '').replace(/^(?:\.\/)+/, '')
  // Convention 0 : le dossier de sortie EST la racine servie (`public`, `/var/www/app/public`) → aucun préfixe
  if (normalized === 'public' || normalized.endsWith('/public')) return ''
  // Convention 1 : si le path contient `/public/`, prendre ce qui suit.
  // Couvre les paths absolus `/var/www/myapp/public/modularjs` → `/modularjs`.
  const publicIdx = normalized.lastIndexOf('/public/')
  if (publicIdx >= 0) {
    return normalized.slice(publicIdx + '/public'.length)
  }
  // Convention 2 : path absolu sans `public/` (typique des tmpdir de tests,
  // hébergement custom) → prendre le basename seulement.
  if (normalized.startsWith('/')) {
    return '/' + basename(normalized)
  }
  // Convention 3 : path relatif. Strip `public/` du début s'il y est.
  const stripped = normalized.replace(/^public\//, '')
  return '/' + stripped
}

// les modules optionnels qu'une page servie hors construction peut appeler sans laisser de trace dans les sources (cf. detectOptionalModules)
const SERVER_PAGE_MODULES = ['ujs', 'router', 'ajax', 'modal', 'vault', 'journal']
// les dossiers de vues d'un serveur, cherchés à la racine du projet (cf. hasServerPages)
const SERVER_VIEW_DIRS = ['app/views', 'resources/views', 'templates', 'views']
// les effets en direct branchés sur une connexion (un réglage de règle `socket` au catalogue : *follow, *cursors, *react, *heatmap), en
// signaux du relevé : leurs aides vivent dans mjs_socket.ts, et `server:` ouvre la connexion sans laisser de `µsocket` dans les sources
const SOCKET_EFFECTS = Object.keys(EFFECTS).filter(k => Object.values(EFFECTS[k].settings).some(s => s.rule === 'socket')).map(k => 'fx_' + k.replace(/-/g, '_'))
// les effets à courbe hors transitions (un réglage de règle `curve` : *travel, *path, *flipcard), en signaux du relevé : une courbe nommée
// (`easing: bounce-out`, ou une variable qui en tient une) se lit dans µ.easing, faute de quoi l'effet revient en silence à une courbe simple
const CURVE_EFFECTS = Object.keys(EFFECTS).filter(k => !EFFECTS[k].transition && Object.values(EFFECTS[k].settings).some(s => s.rule === 'curve')).map(k => 'fx_' + k.replace(/-/g, '_'))

// dossier de `mjs.config.json` au-dessus de `start` (lui compris), cherché comme le fait findConfig() ; sans fichier de
// config sur le chemin, `start` lui-même
function projectDir(start: string): string {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'mjs.config.json'))) return dir
    if (dirname(dir) === dir) return start
  }
}

// --------------------------------------------------------------------------
// convention `.page.mjs` — même principe que
// `.theme.mjs` (cf. bundler/themes.ts, isThemeFile/themeNameOf) : le marqueur est un
// SUFFIXE du nom de fichier, retiré AVANT toute dérivation d'identité (tag, classe,
// alias court, clé de manifeste, sortie hachée). Un `.page.mjs` reste un composant
// ORDINAIRE par ailleurs (pas de liste à part comme les thèmes) — seule sa capacité à
// porter un bloc <routes>/une directive @routes/une balise <@view> en dépend, cf. la
// garde TranspileOpts.isPageModule (transpiler/index.ts).
// `isPageFile` sert cette garde ; `pageAwareBaseName` centralise le retrait du
// marqueur pour CE fichier (grep `basename(` : shortModuleName, registerLayoutNames,
// _compileMjsInner ×2, recoverFailedComponentManifest, la boucle de collision du
// manifeste, compileSingle) — un fichier sans le marqueur traverse inchangé.
// --------------------------------------------------------------------------
export function isPageFile(filePath: string): boolean {
  return basename(filePath, '.mjs').endsWith('.page')
}

// Pour PROPOSER un nom de
// fichier, jamais pour DÉCIDER si un fichier en est un (cf. isPageFile, strictement sensible à la
// casse et à un seul marqueur, INCHANGÉ) : replie tout suffixe `.page` traînant, n'importe quelle
// casse, un ou plusieurs à la suite (`x.PAGE` → `x`, `x.page.PAGE` → `x`). Sert la suggestion de
// renommage ICI (marqueur en double) et dans transpiler/index.ts (marqueur manquant/mal casé) —
// dupliqué à l'identique là-bas plutôt qu'importé : bundler/index.ts importe déjà transpiler/
// index.ts (transpile()), un import dans l'autre sens bouclerait le cycle.
function canonicalPageBaseName(name: string): string {
  let base = name
  while (/\.page$/i.test(base)) base = base.replace(/\.page$/i, '')
  return base
}

// Même contrainte que .theme.mjs (THEME_FILE_NAME_RE, bundler/themes.ts) :
// un nom de composant hors kebab-case compile aujourd'hui SANS UN MOT (majuscule : clé de
// manifeste en casse d'origine, autoloader toujours en minuscules → composant injoignable à vie ;
// espace/caractère invalide : customElements.define() lève seulement au CHARGEMENT). Aligné sur
// docs/02-composant.md (lettres minuscules/chiffres/tirets).
const COMPONENT_FILE_NAME_RE = /^[a-z][a-z0-9-]*$/

// les noms à tiret que HTML réserve (éléments SVG et MathML, jamais des éléments personnalisés) : une balise nue de ce nom
// n'est pas un composant écrit sans préfixe, même si le projet a un composant du même nom (cf. resolveTagShortcuts)
const HTML_RESERVED_NAMES = new Set(['annotation-xml', 'color-profile', 'font-face', 'font-face-src', 'font-face-uri', 'font-face-format', 'font-face-name', 'missing-glyph'])

// un modèle dans son propre fichier : `carte.compacte.mjs`, à côté de `carte.mjs` — son composant
// s'appelle `carte--compacte` (balise `mjs-carte--compacte` : un point casserait les sélecteurs)
const MODEL_FILE_NAME_RE = /^([a-z][a-z0-9-]*)\.([a-z][a-z0-9-]*)$/
function modelNameOf(base: string): string {
  const m = MODEL_FILE_NAME_RE.exec(base)
  // `x.page` restant (marqueur en double) : laissé tel quel, pageAwareBaseName le refuse
  return m && m[2] !== 'page' ? `${m[1]}--${m[2]}` : base
}

// les modèles en fichier d'une liste de composants : `{ carte: ['compacte'] }`, et les fautes (un
// modèle sans son composant, un modèle nommé « default »)
function collectFileModels(files: string[]): { models: Record<string, string[]>, problems: string[] } {
  const bases    = new Set(files.map(f => basename(f, '.mjs').replace(/\.page$/, '')))
  // table sans prototype : un composant `constructor` ou `valueOf` (noms de fichier permis) n'y trouve jamais une méthode d'Object
  const models: Record<string, string[]> = Object.create(null)
  const problems: string[] = []
  for (const f of files) {
    // le marqueur de page retiré d'abord, comme pour le nom du composant (pageAwareBaseName) :
    // `carte.compacte.page.mjs` est le modèle « compacte » de carte, qui a aussi droit à <routes>
    const m = MODEL_FILE_NAME_RE.exec(basename(f, '.mjs').replace(/\.page$/, ''))
    if (!m || m[2] === 'page') continue
    if (m[2] === 'default') { problems.push(t('bundler.layout-default', { file: basename(f) })); continue }
    if (!bases.has(m[1])) { problems.push(t('bundler.layout-no-component', { file: basename(f), base: m[1] })); continue }
    ;(models[m[1]] ??= []).push(m[2])
  }
  for (const k of Object.keys(models)) models[k].sort()
  return { models, problems }
}

// les stores typés d'une source, ceux que son bloc <vars> déclare (`$$volume int 0..100`) : un champ lié
// à l'un d'eux reçoit *guard d'office, même dans un autre composant — lecture rapide, les fautes de ces
// blocs sont dites par la compilation de leur composant (cf. Bundler.collectTypedStores)
function typedStoresOf(src: string): string[] {
  const m = /^[ \t]*<vars\b[^>]*>([\s\S]*?)<\/vars>/m.exec(src.replace(/<!--(?:-?>|[\s\S]*?--!?>)/g, ''))
  return m ? [...m[1].matchAll(/^[ \t]*\$\$([A-Za-z_]\w*)\b/gm)].map(l => l[1]) : []
}

// une balise qui demande la silhouette de son composant (`<@carte *skeleton>`) ; un module cœur
// (`<@@switch>`, `<mjs-core-switch>`) garde son préfixe : sa clé est `core-switch`, comme au manifeste
const SKELETON_TARGET_RE = /<(@@|@|mjs-core-|mjs-)([A-Za-z][\w-]*)\b[^>]*?\*skeleton\b/g
function skeletonTargetsOf(src: string): string[] {
  if (!src.includes('*skeleton')) return []
  return [...src.matchAll(SKELETON_TARGET_RE)].map(m => (m[1] === '@@' || m[1] === 'mjs-core-' ? 'core-' : '') + m[2].toLowerCase())
}

// suggestKebabCase() : 'MonComp' → 'mon-comp', 'mon comp' → 'mon-comp', 'café' → 'cafe' — sert
// UNIQUEMENT à proposer un nom dans le message d'erreur, jamais à corriger en silence.
function suggestKebabCase(name: string): string {
  return name
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')  // café -> cafe
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')             // MonComp -> Mon-Comp
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')                        // espaces/points/etc -> tiret
    .replace(/^-+|-+$/g, '')                            // tirets de bord retirés
}

function pageAwareBaseName(filePath: string): string {
  const base = modelNameOf(basename(filePath, '.mjs').replace(/\.page$/, ''))
  if (isPageFile(filePath)) {
    // Un fichier nommé JUSTE `.page.mjs`
    // (rien avant le marqueur) rendait une chaîne VIDE : `customElements.define("mjs-", …)` et une
    // clé de manifeste vide, sans un mot. Même garde que `bundler.theme-name-file`
    // (bundler/themes.ts) pour `.theme.mjs` seul : refusé par une erreur de build qui nomme le
    // fichier, plutôt qu'un silence. Le `isPageFile(filePath)` ci-dessus (pas `base === ''` tout
    // court) borne la garde aux SEULS fichiers reconnus `.page.mjs` — un composant ordinaire, jamais
    // concerné par ce marqueur, garde son comportement inchangé quel que soit son nom.
    if (base === '') throw new Error(t('bundler.page-name-file-empty', { file: basename(filePath) }))
    // Marqueur en DOUBLE (`x.page.page.mjs`, voire mélangé `x.PAGE.page.mjs`) :
    // un seul `.page` est retiré ci-dessus (le marqueur ACTUEL, sensible à la casse, cf. isPageFile) ;
    // si le reste finit ENCORE par `.page` (n'importe quelle casse), c'est un second marqueur oublié,
    // pas un nom voulu. DÉCISION : refusé plutôt que de retirer tous les marqueurs en boucle — un
    // point résiduel dans `base` n'est JAMAIS un nom de fichier légitime (kebab-case obligatoire,
    // docs/02-composant.md : lettres minuscules/chiffres/tirets, jamais de point), exactement la
    // même raison qui fait déjà échouer ce cas côté thèmes (THEME_FILE_NAME_RE, bundler/themes.ts,
    // n'accepte aucun point). Un retrait silencieux en boucle ferait en outre courir DEUX fichiers
    // distincts (`x.page.mjs` et `x.page.page.mjs`) vers la MÊME clé de manifeste 'x' sans que
    // l'auteur l'ait demandé — un doublon de plus à détecter, pas un problème en moins.
    if (/\.page$/i.test(base)) throw new Error(t('bundler.page-marker-duplicate', { file: basename(filePath), rest: base, suggestion: `${canonicalPageBaseName(base)}.page.mjs` }))
  }
  // Un marqueur `.page` résiduel MINUSCULE reste du ressort de la garde ci-dessus
  // (isPageFile, même casse exacte) / du transpiler (opts.isPageModule) : jamais doublement
  // refusé ici, sous peine d'un message générique à la place du message précis (suggestion
  // x.page.mjs, cf. transpiler/index.ts:3957). Un PARTIAL (préfixe `_`, jamais un composant :
  // exclu du scan top-level par convention, cf. `mjsFiles`) n'est pas non plus concerné — atteint
  // SEULEMENT via µasset()/@import, jamais par un tag <mjs-…> à trouver (régression débusquée par
  // bundler-compile-dedup-cycle.test.ts : `_helper.mjs` cyclique).
  // L'exemption ci-dessous DOIT rester à la MÊME casse qu'isPageFile
  // (`.page` minuscule) : avec `/i`, un marqueur mal casé (`Truc.PAGE.mjs`) échappait aux DEUX
  // gardes (isPageFile refusait la casse, celle-ci l'exemptait quand même) — 0 erreur, clé de
  // manifeste 'Truc.PAGE' publiée, introuvable par l'autoloader (toujours en minuscules).
  if (!/\.page$/.test(base) && !base.startsWith('_') && !COMPONENT_FILE_NAME_RE.test(base)) {
    // le marqueur .page (reconnu ci-dessus, ou résiduel mal casé) est RÉINTÉGRÉ à la suggestion —
    // sinon elle proposait 'truc.mjs' pour 'Truc.page.mjs' et faisait perdre la capacité
    // <routes>/@routes du fichier d'origine (bogue annexe, même cause).
    const cleanBase = canonicalPageBaseName(base)
    const hadMarker = isPageFile(filePath) || cleanBase !== base
    throw new Error(t('bundler.component-name-file', { name: base, file: basename(filePath), suggestion: `${suggestKebabCase(cleanBase)}${hadMarker ? '.page' : ''}.mjs` }))
  }
  return base
}

// assertSafeSvg() teste des motifs LITTÉRAUX
// (<script>/on*=/javascript:) : une entité HTML (`&#106;` = 'j') reconstitue `javascript:` sans
// jamais écrire le mot en clair. Décode AVANT de tester — décimal, hexadécimal, une poignée de
// nommées usuelles (assez pour reconstituer un schéma d'URL/nom d'attribut). UNE seule passe (pas
// de décodage récursif/imbriqué — hors périmètre de ce correctif).
const SVG_NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'',
  colon: ':', sol: '/', semi: ';', comma: ',', lpar: '(', rpar: ')', Tab: '\t', NewLine: '\n',
}
// entité numérique hors de la plage Unicode (`&#x110000;`) : refus nommant le fichier, jamais un RangeError brut
function decodeSvgEntities(s: string, filename: string): string {
  const point = (m: string, cp: number) => {
    if (cp > 0x10FFFF) throw new Error(t('bundler.index.svg-entity-out-of-range', { file: filename, entity: m.length > 24 ? m.slice(0, 24) + '…' : m }))
    return String.fromCodePoint(cp)
  }
  return s
    .replace(/&#x([0-9a-f]+);/gi, (m: string, hex: string) => point(m, parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (m: string, dec: string) => point(m, parseInt(dec, 10)))
    .replace(/&([a-zA-Z]+);/g, (m: string, name: string) => SVG_NAMED_ENTITIES[name] ?? m)
}

/** Nom d'un fragment de traduction en prod : préfixe de 12 hex (48 bits) de l'md5 du contenu
 *  sérialisé. Le nom est aussi le nom du fichier servi : `pris` (nom → contenu, partagé par
 *  tout le build) détecte un préfixe déjà porté par un AUTRE contenu et allonge le nom jusqu'à
 *  ce qu'il soit libre ; même contenu = même nom. `hash` est injectable pour les tests. */
export function nameI18nFragment(serialized: string, taken: Map<string, string>, hash: (s: string) => string = s => createHash('md5').update(s).digest('hex')): string {
  const full = hash(serialized)
  for (let length = 12; length <= full.length; length++) {
    const name = full.slice(0, length)
    const carries = taken.get(name)
    if (carries === undefined) {
      taken.set(name, serialized)
      return name
    }
    if (carries === serialized) return name
  }
  throw new Error(t('bundler.index.i18n-fragment-collision', { hash: full }))
}

// ligne du fichier d'une ligne du texte compilé d'un manifeste : les directives `#= require…` en sont retirées, puis ses
// lignes vides de tête (`trim`)
export function manifestLine(content: string, line: number): number {
  const lines = content.split('\n').map((text, k) => ({ text, k })).filter(({ text }) => !/^\s*#=\s*require(?:_dir|_tree)?\s+.+?\s*$/.test(text))
  const head  = Math.max(0, lines.findIndex(({ text }) => text.trim() !== ''))
  return (lines[head + line - 1]?.k ?? line - 1) + 1
}

// les deux textes d'un fichier du runtime : avec l'option `derived: "precise"` (mjs.config.json), les blocs `<precision>` restent, leurs marques
// ôtées, et les blocs `<clock>` partent ; sans elle, l'inverse — les lignes d'un bloc `<clock>`, écrites en commentaire (le fichier
// se lit avec la précision), reprennent leur texte : le cœur sans l'option est, à l'octet, celui de la règle de l'horloge
// `<redraw>` / `<no-redraw>` : le chemin qui redessine sans relancer les effets ni prévenir le parent lié (`rw` :
// `µrefresh`), gardé quand `redraw` (une unité l'écrit, ou un build de développement) ; sinon le texte de l'horloge
export function projectPrecision(text: string, precise: boolean, redraw = false): string {
  if (text.includes('// <redraw>')) {
    text = redraw
      ? text.replace(/^[ \t]*\/\/ <no-redraw>\n[\s\S]*?^[ \t]*\/\/ <\/no-redraw>\n/gm, '').replace(/^[ \t]*\/\/ <\/?redraw>\n/gm, '')
      : text.replace(/^[ \t]*\/\/ <redraw>\n[\s\S]*?^[ \t]*\/\/ <\/redraw>\n/gm, '').replace(/^[ \t]*\/\/ <no-redraw>\n([\s\S]*?)^[ \t]*\/\/ <\/no-redraw>\n/gm, (_, body: string) => body.replace(/^([ \t]*)\/\/ ?/gm, '$1'))
  }
  if (!text.includes('// <precision>') && !text.includes('// <clock>')) return text
  if (precise) return text.replace(/^[ \t]*\/\/ <clock>\n[\s\S]*?^[ \t]*\/\/ <\/clock>\n/gm, '').replace(/^[ \t]*\/\/ <\/?precision>\n/gm, '')
  return text.replace(/^[ \t]*\/\/ <precision>\n[\s\S]*?^[ \t]*\/\/ <\/precision>\n/gm, '').replace(/^[ \t]*\/\/ <clock>\n([\s\S]*?)^[ \t]*\/\/ <\/clock>\n/gm, (_, body: string) => body.replace(/^([ \t]*)\/\/ ?/gm, '$1'))
}

// les blocs d'un fichier du runtime que le build ne garde que pour l'appli qui s'en sert (`garder[nom]`) : `// <nom>` … `// </nom>`, gardé
// (ses marques ôtées) ou retiré ; `// <no-nom>` … `// </no-nom>`, l'autre forme de ces lignes, écrite en commentaire (le fichier se lit
// avec tous ses blocs), reprend son texte quand le bloc part. Tel quel, le fichier porte tout (tests, éditeur)
export function projectBlocks(text: string, keep: Record<string, boolean>): string {
  for (const name of Object.keys(keep)) {
    if (!text.includes(`// <${name}>`) && !text.includes(`// <no-${name}>`)) continue
    const block = (n: string): RegExp => new RegExp(`^[ \\t]*// <${n}>\\n([\\s\\S]*?)^[ \\t]*// </${n}>\\n`, 'gm')
    text = keep[name]
      ? text.replace(block(name), '$1').replace(block('no-' + name), '')
      : text.replace(block(name), '').replace(block('no-' + name), (_, body: string) => body.replace(/^([ \t]*)\/\/ ?/gm, '$1'))
  }
  return text
}

/** le chargeur des messages de la console tel qu'il part dans son propre fichier en production (`mjs_msg-<empreinte>.js`) : le bloc
 *  `<msg-loader>` de mjs_init.ts, sans le chargement d'avance (l'amorce du cœur porte le sien), dans la fonction que l'amorce appelle
 *  à son arrivée avec µ et ce qu'elle a noté avant lui (cf. `_mjsMsgTake`) ; `''` pour un runtime qui n'a pas ce bloc (le chargeur reste
 *  alors au cœur, aucun fichier). La fonction porte un nom : un outil qui colle les `.js` du dossier de sortie en un script, l'export
 *  ôté (stripEsm), lit alors une déclaration valide au lieu d'une fonction sans nom refusée */
export function msgLoaderSource(init: string): string {
  const block = /^\/\/ <msg-loader>\n([\s\S]*?)^\/\/ <\/msg-loader>\n/m.exec(init)
  if (!block) return ''
  return `export default function _mjsMsgLoader(µ, q) {\n${block[1].replace(/^\/\/ <msg-idle>\n[\s\S]*?^\/\/ <\/msg-idle>\n/m, '')}return _mjsMsgTake(q);\n}\n`
}

/** le programme qui montre les noms du code de <@@code> dans la langue de la page, tel qu'il part dans son propre fichier en production
 *  (`mjs_code-<empreinte>.js`) : le bloc `<code-names>` de mjs_i18n.ts sans la ligne qui pose `µ._codeNames`, dans la fonction que le module
 *  appelle à son arrivée et qui lui rend le programme (le module le range lui-même : µ passé à ce fichier ferait garder tout le cœur au
 *  relevé du build) ; `''` pour un runtime qui n'a pas ce bloc (aucun fichier). La fonction porte un nom, comme celle du chargeur des
 *  messages (cf. msgLoaderSource) */
export function codeProgramSource(i18n: string): string {
  const block = /^\/\/ <code-names>\n([\s\S]*?)^\/\/ <\/code-names>\n/m.exec(i18n)
  return block ? `export default function _mjsCodeProgram() {\n${block[1].replace(/^µ\._codeNames = _mjsCodeNames;\n/m, '')}return _mjsCodeNames;\n}\n` : ''
}

/** une erreur citée par une construction : le message publié, et les fichiers qu'elle empêche de construire */
interface CitedError {
  error:     Error
  importers: string[]
}

/** une construction (un appel de compile()) : ses compilations de modules de script, par fichier — un module importé par un
 *  composant, puis repris avec les autres modules, ne s'y compile qu'une fois — et ses erreurs citées, par fichier d'origine et
 *  texte (cf. pushCompileError). Deux compile() simultanés sur le même Bundler ont chacun la sienne */
/** la partie pure de la compilation d'un module de script ou d'une classe (cf. Bundler.scriptModuleWork) : tout ce qu'elle lit de
 *  l'état du Bundler ; `moduleName` nomme la tâche dans les lignes de la réserve d'ouvriers (nouvel essai, repli) */
export interface ScriptModuleMsg {
  type:       'script-module'
  id:         number
  moduleName: string
  filePath:   string
  ext:        ModuleExt
  /** son texte, tel que readScriptModule le rend (une classe : relu par l'arbre de Civet, cf. classLayout) */
  src:        string
  sourceDir:  string
  sigil:      BundlerOpts['sigil']
  classes:    Record<string, string>
  typeDefs:   Record<string, RuleAst>
  typesText:  boolean | 'names'
  /** classe globale : ses membres (cf. classLayout) */
  members:    string[] | undefined
  lint:       BundlerOpts['lint']
  reffetsAll: boolean
  lang:       'fr' | 'en'
}

/** les deux effets de la partie pure (cf. scriptModuleWork) : une ligne d'avertissement, la sortie pour Node d'une classe */
interface ScriptModuleEffects {
  print:     (line: string) => void
  nodeClass: (text: string) => void
}

/** ce que la partie pure rend à la suite de la compilation, dans le fil principal (cf. compileScriptModuleCold) */
interface ScriptModuleWork {
  js:               string
  ajaxInText:       string[]
  ajaxUsed:         boolean
  nodeClass:        string | null
  fileAnims:        string[]
  fileDefinedAnims: string[]
}

/** la partie pure faite hors de son Bundler (cf. scriptModuleFromMsg) : ses effets gardés dans l'ordre, puis son résultat ou son refus —
 *  une erreur passe par son message et sa pile, une autre valeur levée telle quelle */
export interface ScriptModuleDone {
  printed:   string[]
  nodeClass: string | null
  work?:     ScriptModuleWork
  error?:    { message: string, stack?: string } | { value: unknown }
}

interface BuildRun {
  moduleCompiles: Map<string, Promise<string>>
  /** sortie de chaque composant compilé, par fichier et nom imposé (cf. compileMjs) : jamais compilé deux fois dans une construction */
  doneComponents: Map<string, string>
  citedErrors:    Map<string, CitedError>
  /** dossiers parcourus, par chemin (cf. Bundler.findFiles) */
  walks:          Map<string, DirWalk>
  /** textes des sources lus, par chemin (cf. Bundler.sourceText) */
  texts:          Map<string, SourceText>
  /** étape des modules, par les ouvriers : les lignes gardées de chaque module, par chemin (cf. inFileOrder) */
  moduleLines?:   Map<string, string[]>
  /** avant cette étape, par les ouvriers (un module demandé par un composant) : ses lignes gardées, par chemin (cf. printHeldLines) */
  heldLines:      Map<string, string[]>
}

/** un dossier parcouru une fois par construction (cf. Bundler.findFiles) : sa racine réelle, ses fichiers dans l'ordre du parcours, la
 *  cible réelle de chacun (lue à la première liste qui le garde, null si elle a disparu) et le lien de dossier sorti de la racine qui a
 *  arrêté le parcours */
interface DirWalk { root: string; files: string[]; real: Map<string, string | null>; escape: { link: string, target: string } | null }
/** texte d'une source lu une fois par construction (cf. Bundler.sourceText), avec la date et la taille relevées par la lecture rapide qui l'a lu */
interface SourceText { text: string; mtimeNs?: bigint; size?: bigint }

export class Bundler {
  /** registre des variables de thème — racine du projet, capturée UNE FOIS à la construction (le
   * dossier de `mjs.config.json` en usage CLI normal : `--root` fait un `process.chdir` AVANT
   * cette construction, cf. cli.ts) : sert à PUBLIER des chemins relatifs dans `.mjs-theme-vars.json`,
   * jamais l'arborescence absolue de la machine de build. */
  private root: string
  /** dossier du projet : celui de `mjs.config.json`, cherché en remontant depuis le dossier courant comme le fait la CLI (lancée
   * d'un sous-dossier du projet, elle y trouve sa config), sinon le dossier courant — racine des fichiers que le manifeste externe
   * peut réunir (cf. projectRoots) */
  private projectDir: string
  sourceDir: string
  runtimeDir: string
  /** Catalogue de modules cœur (`<@mjs-nom>`), cf. BundlerOpts.coreModulesDir.
   *  @internal */
  coreModulesDir: string
  /** Les images des motifs de *hologram, livrées par le paquet (`src/assets/hologram/`). */
  hologramImagesDir: string
  outputDir: string
  manifestPath: string
  manifestExternal: string
  stylesheetsDir: string
  /** dossiers d'images en plus de `sourceDir`, chemins absolus sans doublon ni `sourceDir` : cherchés dans cet ordre, après `sourceDir` */
  assetDirs: string[]
  varPrefix: string
  defaultTheme: string
  /** CSS agrégé des fichiers `*.theme.mjs` — écrit dans le manifeste, adopté au boot. */
  themeCss: string
  /** Noms des thèmes déclarés — la rune `µtheme` n'accepte qu'eux (plus light/dark). */
  themeNames: string[]
  urlPrefix: string
  preload: PreloadConfig | undefined
  viewTransition: VtValue | undefined
  /** Clé `logLevel` brute (mjs.config.json) — résolue par environnement via
   *  `currentLogLevel()`/`prodLogLevel()`, jamais lue directement ailleurs. */
  logLevel: LogLevelConfig | undefined
  /** clé `messages` (cf. BundlerOpts.messages) */
  messagesMode: 'demand' | 'idle'
  /** clé `types` (cf. BundlerOpts.types) */
  typesMode: 'warn' | 'error' | 'throw' | undefined
  /** en production, l'adresse où part chaque valeur refusée (clé `typesReport`) */
  typesReport: string | undefined
  effectsConf: EffectsConfig | undefined
  /** clé `bundles` (cf. BundlerOpts.bundles) */
  bundlesConf: Record<string, BundleGroupConfig> | undefined
  /** les modèles en fichier (`carte.compacte.mjs` → `{ carte: ['compacte'] }`), du projet et du cœur :
   *  relevés au début de chaque compile(), transmis à chaque transpilation (cf. ParseDiag.models) */
  componentModels: { dev: Record<string, string[]>, core: Record<string, string[]> } = { dev: {}, core: {} }
  /** les clés de `componentModels.dev` qui sont l'alias court d'un composant (cf. modelsWithShortAliases) */
  private modelAliasKeys = new Set<string>()
  /** les stores typés du projet (cf. collectTypedStores) — relevés même avec `effects.guard: false` : un
   *  champ lié à l'un d'eux reçoit alors le garde muet (sans effet ni bulle) */
  typedStores: string[] = []
  /** règles nommées des fichiers `*.types.mjs` — recalculées à chaque compile() par
   *  compileTypesFiles(), transmises à chaque transpilation (TranspileOpts.typeDefs) */
  typeDefs: Record<string, RuleAst> = {}
  /** classes globales (`Nom.class.mjs`) : nom → chemin depuis sourceDir, et leurs fichiers ; posés par compileClassFiles() */
  classes: Record<string, string> = {}
  classFiles: string[]            = []
  private classesSig              = ''
  // classes globales : leur lecture (cf. classLayout), gardée de readScriptModule à leur compilation
  private classLayouts            = new Map<string, ClassLayout>()
  /** les fichiers `*.types.mjs` du projet : dépendances de tout composant qui cite une règle nommée */
  typesFiles: string[] = []
  /** les effets des fichiers `*.effects.mjs` — recalculés à chaque compile() par
   *  compileEffectsFiles(), transmis à chaque transpilation (TranspileOpts.effectDefs). Au départ, les seuls alias que ModularJS
   *  livre : ils ne dépendent pas des fichiers de l'appli, une faute de ces fichiers ne les fait pas oublier */
  effectDefs: Record<string, ProjectEffect> = collectEffectDefs([], () => '')
  /** les alias d'effets écrits dans la table du cœur (cf. tableAliases), dans l'ordre de leur rang */
  aliasTable: string[] = []
  /** les fichiers `*.effects.mjs` du projet : dépendances de tout composant qui pose un de leurs effets */
  effectsFiles: string[] = []
  /** les fichiers image que ces effets fixent (`*fond = *behind('photo.jpg')`) : le composant qui pose l'effet en dépend */
  effectImageSources: string[] = []
  i18n: I18nConfig | undefined
  /** Bloc `render` du projet (cf. BundlerOpts.render) — lu SEULEMENT par `resolveRuntimeFiles`,
   *  pour les modes d'hydratation. */
  render: RenderConfig | undefined
  /** construction d'un moteur de rendu serveur (cf. BundlerOpts.serverRender) */
  serverRender: boolean
  /** Bloc `µ._i18nData` calculé par `scanI18n()` (appelé dans `compile()`,
   *  AVANT `writeManifest()`) — `undefined` si `sourceDir/i18n/` est absent
   *  (aucune clé i18n émise dans le manifeste, zéro octet pour les apps sans i18n). */
  i18nManifestData: I18nManifestData | undefined
  /** Cache du parseur YAML chargé paresseusement (paquet `yaml`, optionnel —
   *  cf. peerDependencies) — tenté une SEULE fois, au premier fichier
   *  `.yml`/`.yaml` rencontré. Un projet 100% `.json` ne le charge jamais. */
  private _yamlParser: ((raw: string) => any) | undefined
  defaultScriptLang: BundlerOpts['defaultScriptLang']
  templateLang: BundlerOpts['templateLang']
  sigil: BundlerOpts['sigil']
  contextAlias: BundlerOpts['contextAlias']
  csp: boolean
  anchorHistory: boolean
  sourceMapMode: NonNullable<BundlerOpts['sourceMap']>
  maxStateVars: BundlerOpts['maxStateVars']
  a11y: BundlerOpts['a11y']
  ujsForm: BundlerOpts['ujsForm']
  derived: boolean
  /** cf. BundlerOpts.derivedMode */
  derivedPrecise: boolean
  /** un composant redessiné par un état partagé fait passer TOUS ses reffets, comme avant le choix des reffets (bloc `<reffets-state>` du
   *  cœur) : avec le réglage `reffets: "all"`, et sous `proxy: false`, où rien ne dit ce qu'un composant tient d'un état — le cœur prend alors
   *  le texte d'avant, et le relevé ne pose aucune marque de doute */
  reffetsAll: boolean
  /** cf. BundlerOpts.routesPreload */
  routesPreload: BundlerOpts['routesPreload']
  /** cf. BundlerOpts.routesPreloadExcept */
  routesPreloadExcept: BundlerOpts['routesPreloadExcept']
  /** cf. BundlerOpts.blocksPreload, défaut appliqué : 'idle' */
  blocksPreload: NonNullable<BundlerOpts['blocksPreload']>
  /** cf. BundlerOpts.proxy : `proxy: false`, objets de l'état rangés tels quels */
  withoutProxy: boolean
  /** cf. BundlerOpts.collections */
  collections: boolean
  /** cf. BundlerOpts.happyDom */
  happyDom: boolean
  lint: BundlerOpts['lint']
  /** résolu UNE fois au constructeur (opts.colorsEnabled ou recalculé) — jamais redéterminé
   *  ailleurs, cf. resolveColorsEnabled (src/diagnostics.ts). */
  colorsEnabled: boolean
  keepFailedComponents: boolean
  /** cf. BundlerOpts.prune */
  prune: boolean
  /** Environnement RÉSOLU du build — cf. isProd() */
  envMode: NonNullable<BundlerOpts['env']>
  /** Politique de minification RÉSOLUE — cf. shouldMinify() */
  minifyMode: NonNullable<BundlerOpts['minify']>
  minimalRuntime: boolean
  runtime: RuntimeConfig | undefined
  /** Mode d'émission des styles partagés (cf. BundlerOpts.css). `'bundle'` (défaut) =
   *  comportement historique, jamais retouché ci-dessous. `'split'`/`'lazy'` : cf.
   *  emitSplitStyles()/finalizeSplitStyles() et le garde-fou dans compile(). */
  cssMode: CssConfig
  /** Mode d'émission JS (cf. BundlerOpts.js). `'split'` (défaut) : comportement historique,
   *  intact plus bas (writeManifest()/emitPendingUnits(), jamais retouchés). `'bundle'` :
   *  cf. emitSingleFile() — remplace ces deux méthodes en phase C de compile(). */
  jsMode: JsConfig
  /** Mode split — chemin haché PAR feuille partagée nommée (hors mjs_root), connu
   *  AVANT la compilation des composants (cf. emitSplitStyles(), step précédent —
   *  même principe que coreHashedPath pour mjs_core) : c'est ce qui permet à
   *  _compileMjsInner d'injecter `import '<chemin>';` en tête du JS d'un module
   *  PENDANT sa propre compilation. Jamais lu hors mode split. */
  splitStyleHashedPaths: Record<string, string> = {}
  /** Mode split — chemin haché de mjs_root (adopté sur le document, jamais déclaré
   *  par un module) : toujours eager, importé par le manifeste. */
  splitRootHashedPath: string | undefined
  /** Mode split — chemins hachés des feuilles forcées eager, POUR DEUX RAISONS distinctes
   *  (cf. finalizeSplitStyles()) : (1) qu'AUCUN module ne déclare (`@css`) — le filet
   *  historique ; (2) qu'un `<@view css="nom">` LITTÉRAL réclame quelque part,
   *  MÊME si un module la déclare déjà ailleurs — une page qui charge la vue sans charger ce
   *  module en hériterait sinon vide (cf. runtime/mjs_element.ts, `_mjs_applyLayout`). Restent
   *  importées par le manifeste, comme en mode bundle. Calculé par finalizeSplitStyles(), APRÈS
   *  les composants (le seul point où `requestedSharedSheets`/`viewRequestedSheets` sont complets). */
  splitEagerHashedPaths: string[] = []
  /** nom de feuille partagée → URL publique de son `.css` haché (mode
   *  'lazy' SEULEMENT ; vide partout ailleurs). Écrite au manifeste sous `µ._cssLazy` :
   *  le runtime y résout un nom au montage du premier composant qui le déclare, va
   *  chercher le fichier une fois, et le garde en cache par URL. */
  lazyStyleUrls: Record<string, string> = {}
  /** politique de traitement des images (clé `image` de mjs.config.json), défauts résolus ICI. */
  imageConfig: { widths: number[]; formats: string[]; quality: number }
  /** L'avertissement « sharp absent » ne se dit qu'UNE fois par build, pas une fois par image. */
  private sharpWarned = false
  private animatedWarned = new Set<string>()
  // variantes d'image déjà encodées, par fichier source et réglages (cf. variantsOf) : une image citée par plusieurs composants,
  // ou recompilée en `mjs dev`, n'est encodée qu'une fois tant que son contenu (empreinte des octets) ne change pas
  private variantsMemo = new Map<string, { digest: string; variants: Promise<GeneratedVariant[] | null> }>()
  // index des images (`.mjs-images.json` du dossier de sortie, cf. encodeOrReuse) : les variantes que des constructions d'avant ont
  // encodées, lu une fois par instance au premier besoin ; `imageIndexUsed` : il a servi (sharp présent, versions lisibles), il est
  // réécrit à la publication (cf. saveImageIndex)
  private imageIndex: Map<string, IndexedVariant[]> | null = null
  private imageIndexUsed = false
  /** assetDirs : les avertissements « même image dans deux dossiers » de CE compile (versés à `stats.warnings` en fin de tour) */
  private pendingAssetWarnings: string[] = []
  /** … et les couples (retenue, écartée) déjà dits ce tour-ci : une image citée par vingt composants n'avertit qu'une fois */
  private assetShadowsSeen = new Set<string>()
  dedupWaitTimeoutMs: number
  /** Seuil de bascule vers la transpilation en direct (cf. INLINE_LIMIT). */
  private inlineTranspileLimit: number
  /** Le compte de fichiers de CE compile tient-il sous le seuil ? Décidé à chaque
   *  `compile()` (phase A), watch compris : un projet qui grandit au-delà du seuil
   *  repasse aux threads au tour suivant. */
  private inlineTranspile = false
  /** modules de script, classes et bibliothèques compilés ici même au-dessus du seuil aussi : `mjs build`, `mjs check` (cf. compileScriptModuleCold) */
  private inlineScriptModules = false
  cache: Map<string, CacheEntry>
  manifest: Record<string, string>
  /** Pour chaque clé du manifest, le chemin du source qui l'a écrite. Sert à
   * détecter les collisions de basename (deux .mjs au même nom). */
  manifestSources: Map<string, string> = new Map()
  // Kind par clé de manifest ('basename' autoritaire /
  // 'shortName' alias de confort / 'poisoned' alias court ambigu retiré).
  // Compagnon de manifestSources : distingue une VRAIE collision (basename vs
  // basename → warning) d'un simple recouvrement d'alias court (silencieux, sûr).
  manifestKinds: Map<string, 'basename' | 'shortName' | 'poisoned'> = new Map()
  /** Composants qui se disputent un alias court EMPOISONNÉ (clé → basenames, ordre de
   * compilation, sans doublon). La clé n'est publiée par personne et la balise courte n'est
   * jamais enregistrée : un gabarit qui l'écrit quand même doit s'entendre dire QUI se la
   * dispute (cf. resolveTagShortcuts, kind 'literal-dev'). Réinitialisé à chaque compile(). */
  poisonedAliasSources: Map<string, string[]> = new Map()
  /** 2e <script>/<style>
   * silencieusement jeté (composant OU partial inclus). `_compileMjsInner`
   * n'a pas accès direct à `stats.warnings` (retourne juste le hashedPath,
   * consommé via parallelMap) — accumulé ici, fusionné dans `stats.warnings`
   * en fin de `compile()`. Réinitialisé à chaque compile() (comme manifest). */
  pendingSectionWarnings: string[] = []
  /** avertissements des modules de script (un voisin .js absent d'un fichier qu'ils citent), par fichier : les modules se
   *  compilent après la mise en commun des avertissements des composants, ils sont versés aux avertissements du build une fois
   *  compilés, dans l'ordre des fichiers. Remis à vide à chaque compile(). */
  private pendingModuleWarnings: Map<string, string[]> = new Map()
  /** la construction en cours, propre à chaque compile() (cf. BuildRun) ; aucune hors d'une construction : un appel direct de
   *  compileScriptModule compile alors toujours */
  private buildRunStorage = new AsyncLocalStorage<BuildRun>()
  /** fichier où est née une erreur de compilation (le plus profond : le module importé, pas le composant qui l'importe ; cf.
   *  pushCompileError) */
  private compileErrorFiles = new WeakMap<object, string>()
  /** erreur de construction → composant dont elle est la première faute (une faute du composant lui-même, pas d'un fichier qu'il
   *  importe) : `mjs check` y cherche les suivantes (cf. nextFaults) */
  private componentFailures = new WeakMap<Error, string>()
  /** cf. CompileStats.lintPrinted — additionné à chaque résultat de transpilation. */
  lintPrintedByTranspiles = 0
  /** classement des valeurs dérivées par fichier compilé (cf. BundlerOpts.derived), dans l'ordre d'arrivée des
   *  transpilations — remis à vide à chaque compile(). */
  derivedClasses: Map<string, ClassifiedDerived[]> = new Map()
  /** Références de balises accumulées PAR FICHIER pendant le
   * parallelMap de compile() (dev ET modules cœur, ces derniers compilés
   * après coup par resolveTagShortcuts) — consommées puis remises à zéro par
   * resolveTagShortcuts() à chaque compile(). */
  pendingTagRefs: { file: string; name: string; kind: TagRefKind; layoutLiteral?: string; attrs?: TagRef['attrs'] }[] = []
  /** relevés des contrôles de construction de chaque composant du tour, cache-hits compris (jumeau de pendingTagRefs), et les fichiers
   *  qu'il importe à toute profondeur (`deps`, ceux de son empreinte) — croisés par runBuildChecks() en fin de compile() */
  private pendingChecks: { file: string; moduleName: string; checks: BuildChecks; deps: string[] }[] = []
  /** un composant du tour est venu sans relevé (relevé impossible, entrée de cache plus ancienne) : la table de routes du projet ne se
   *  connaît pas, le contrôle des liens se tait (cf. runBuildChecks) */
  private checksIncomplete = false
  /** noms (minuscules : nom de fichier et alias court) des composants en échec CE tour — leur erreur est dite, une balise qui les
   *  cite n'est pas « inconnue » pour autant (cf. resolveTagShortcuts) */
  private failedComponentNames = new Set<string>()
  // composants en échec ce tour, un par fichier : le bilan de la construction les compte, comme ses lignes « compilation en échec »
  private failedComponentFiles = new Set<string>()
  /** unités (stem) dont la minification a échoué CE tour : leur erreur est dite, le repère resté au manifeste ne l'est pas une seconde fois */
  private minifyFailedStems = new Set<string>()
  // sorties dont l'écriture a échoué ce tour (droits, disque plein) : leur erreur est déjà dite, leur repère resté n'est pas un bogue
  private writeFailedStems = new Set<string>()
  /** le dictionnaire de la langue par défaut (racine et sections), posé par scanI18n() pour le contrôle i18nKeyUnknown */
  private i18nDefault: ProjectDictionary | null = null
  /** Les références des fichiers du PROJET sont toutes lues (fin de leur phase, juste avant resolveTagShortcuts) : avant, coreAttrWritten ne sait rien et
   * répond 'unknown'. Remis à faux au début de chaque compile(). */
  private tagRefsComplete = false
  /** Une page du PROJET écrit-elle une transition (`@in`, `@out`, `@transition`) ? Relevé avec tagRefsComplete, sur les signaux compilés des seuls
   * composants du projet, avant qu'aucun module cœur ne soit compilé (cf. coreTransitionWritten). Lu seulement une fois tagRefsComplete vrai. */
  private pageTransition = false
  /** Les outils que les barres des pages du projet nomment (`toolbar` de <@@editor>, `tools` de <@@toolbar>) ; `null` quand le build ne peut pas dire lesquels (une barre sans
   * liste, une liste calculée, un étalement, aucune barre). Relevé avec tagRefsComplete, sur les seules références du projet, avant qu'aucun module cœur ne soit compilé
   * (cf. coreToolShown) : la barre que l'éditeur écrit dans son propre gabarit ne compte pas. */
  private pageTools: ReadonlySet<string> | null = null
  /** Les parties des modules cœur que mjsSource a ôtées ce tour (`dropped`) et celles qu'un module emporté garde (`kept` : un modèle en fichier, un module
   * cité par le catalogue), nommées `<module>.<attribut>` (`chart.toolbar`, cf. STRICT_ATTRS) ou `<module>.tool-<outil>` (`toolbar.tool-color`, cf. coreToolShown) :
   * les libellés propres à une partie (CORE_LABEL_PARTS) ne partent pas quand elle est ôtée et qu'aucun module emporté ne la garde. Remises à zéro au début de
   * chaque compile(). */
  private coreParts = { dropped: new Set<string>(), kept: new Set<string>() }
  /** Dépendances DIRECTES brutes accumulées PAR COMPOSANT (balises du gabarit +
   * modules `@import`-és), jumeau de pendingTagRefs ci-dessus — consommée par
   * buildManifestDeps() APRÈS resolveTagShortcuts() (seul point où l'union des
   * composants ET des modules cœur transitifs est connue), remise à zéro à
   * chaque compile(). Noms bruts, PAS encore résolus contre le manifeste. */
  pendingComponentDeps: { moduleName: string; deps: string[] }[] = []
  /** Les fichiers d'effets que chaque composant importe (`mjs_fx_<nom>`, cf. fxChunked), frais ET
   * cache-hit — ajoutés à ses dépendances directes par buildManifestDeps() (préchargés avec lui).
   * Remis à zéro à chaque compile(). */
  private pendingFxDeps: Map<string, string[]> = new Map()
  /** Le fichier de chaque effet écrit dans le projet (`mjs_fx_<nom>` → chemin public haché), écrit
   * par compileFxChunks() juste après le cœur — publié dans µ.paths, résolu dans le code des
   * composants en phase C. Vide en fichier unique (`js: 'bundle'`) : les effets restent au cœur. */
  fxChunkPaths: Map<string, string> = new Map()
  /** Les outils des effets (`fx_tool<nom>`) que le cœur du dernier bundleRuntime() embarque : les effets écrits à part (compileFxChunks) s'y mesurent. */
  private fxToolsEmbarked: ReadonlySet<string> | null = null
  /** Le cœur du dernier bundleRuntime() embarque le journal des erreurs (mjs_journal.ts, qui lit chaque µ.error) : les effets écrits à part et les
   *  animations, minifiés après lui, s'y mesurent (au niveau 'silent', leurs µ.error restent alors en place, cf. minifyJs). */
  private journalInCore: boolean | undefined = undefined
  /** Le fichier de groupe de chaque composant groupé (clé du manifeste → chemin public haché) : publié
   * dans µ.paths à la place du fichier séparé, qui reste écrit (rendu serveur, `prune`). Rempli par
   * compile() en production seulement, remis à zéro à chaque compile(). */
  groupPaths: Map<string, string> = new Map()
  /** Les groupes assemblés par le dernier compile() (nom, fichier, racines, composants). */
  groupReport: GroupReport[] = []
  /** Fragments de traduction écrits par CE compile(), par langue (noms avec `.json`) : le registre `.mjs-outputs.json` les retient pour que la purge ne retire que des fichiers du build. */
  i18nWritten: Map<string, Set<string>> = new Map()
  /** Lignes d'information sur les groupes (pas d'assemblage hors production), pour le journal du build. */
  groupInfo: string[] = []
  /** Un composant ou un module du projet appelle `µ.Autoloader.preload(…)` (signal du dernier compile()) :
   * le manifeste porte alors la fonction. Faux par défaut, jamais payé sans l'appel. */
  private preloadCalled = false
  // les pages d'une table de routes partent au repos (signal ROUTES_IDLE) : le manifeste publie µ.deps quand une page peut importer un module ou porter un effet (cf. writeManifest)
  private routesIdle = false
  /** Le fichier des messages de la console de chaque langue (langue → nom du fichier haché), écrit
   * en production seulement par compileMessageFiles() — jamais dans le précache. Remis à zéro à
   * chaque compile(). */
  private msgFileNames: Map<string, string> = new Map()
  /** Le fichier du chargeur des messages (nom haché, cf. msgLoaderSource), écrit en production seulement par compileMessageFiles(),
   * comme eux hors du précache ; vide sinon. Remis à zéro à chaque compile(). */
  private msgLoaderName = ''
  /** Le fichier du programme qui traduit les noms du code de <@@code> (nom haché, cf. codeProgramSource), écrit en production seulement par
   * compileCodeProgram(), quand une unité emploie <@@code>, hors du précache ; vide sinon. Remis à zéro à chaque compile(). */
  private codeProgramName = ''
  /** Table des dépendances DIRECTES du manifeste (clé de manifest → clés de
   * manifest dont elle dépend), écrite par buildManifestDeps() en fin de
   * compile() — consommée par writeManifest() (µ_DEPS, préchargement). */
  manifestDeps: Record<string, string[]> = {}
  /** Les dépendances que chaque composant n'écrit que sous une branche fermable (un {if} et ses {else}) : le
   * préchargement du démarrage ne les suit pas (cf. writeManifest), elles partent à l'ouverture de la branche */
  manifestBranchDeps: Record<string, string[]> = {}
  /** Variants de style — nom de module (basename ET alias court, même clé que manifestNames
   * plus bas) → noms de variants `<style name="…">` connus, alimentée par les DEUX
   * chemins de _compileMjsInner (froid ET cache-hit, même hygiène que pendingVarData
   * ci-dessous) — un module SANS variant n'y figure pas (repli historique du fichier CSS
   * déposé à la main). Consommée par resolveTagShortcuts() pour le croisement `layout="x"`
   * littéral, remise à zéro à chaque compile(), à l'image de pendingTagRefs. */
  private pendingLayoutNames: Map<string, Set<string>> = new Map()
  /** Registre des variables de thème — variables $$ par composant (fresh ET cache-hit,
   * même hygiène que pendingTagRefs ci-dessus), consommés par computeVarRegistry() en fin
   * de compile(). Réinitialisé à chaque compile(). */
  private pendingVarData: { file: string; moduleName: string; baseCss: string; layoutCss: Record<string, string>; themeVars: { name: string; variant: string; line: number; doc: string }[]; varsRead: string[]; posed: string[] }[] = []
  /** règles des stores déclarées par chaque composant (fresh ET cache-hit, même hygiène que
   * pendingTagRefs) — deux règles différentes pour le même store font échouer le build
   * (checkStoreTypes, fin de compile()). Réinitialisé à chaque compile(). */
  private pendingStoreTypes: { store: string; text: string; file: string }[] = []
  /** Variables de thème $$ des fichiers `*.theme.mjs` — recalculé À CHAQUE compile()
   * par compileThemeFiles() (pas de cache : ces fichiers sont peu nombreux et minuscules). */
  private themeVarData: { file: string; name: string; css: string; vars: { name: string; variant: string; line: number; doc: string }[]; read: string[] }[] = []
  /** Variables de thème $$ déclarées par le RUNTIME lui-même (`--mjs-surface:`, etc.) —
   * recalculé à chaque bundleRuntime() : rend `$$surface`/`$$fg`/… légitimes sans qu'aucun
   * thème projet n'ait besoin de les redéclarer. */
  private frameworkVarData: { file: string; line: number; name: string; value: string; doc: string }[] = []
  /** groupes de libellés du framework dont un lecteur part dans ce build (cf. runtimeLabelGroups) —
   *  `undefined` tant que le cœur n'a pas été choisi : le manifeste garde alors tous les groupes */
  private labelGroups: Set<string> | undefined = undefined
  /** modules cœur dont le manifeste pose les libellés par défaut (cf. coreLabelModules) — `undefined` tant que le cœur n'a pas
   *  été choisi, ou quand un fichier du projet lit lui-même le groupe `core` : il part alors entier */
  private labelCoreModules: Set<string> | undefined = undefined
  /** fichiers d'effet que le build emporte (noms sans `mjs_fx_`), dont le manifeste pose les libellés par défaut (groupe `fx`, cf.
   *  FX_LABEL_EFFECTS) — `undefined` tant que le cœur n'a pas été choisi : le groupe part alors entier */
  private labelFxEffects: Set<string> | undefined = undefined
  /** parties de modules cœur ôtées de ce build (cf. coreParts) : le manifeste ne pose pas leurs libellés (CORE_LABEL_PARTS) — vide tant que le cœur n'a pas été choisi */
  private labelCoreDropped: Set<string> = new Set()
  /** fichiers du runtime que ce build emporte : les messages de ceux qui en ont à part (RUNTIME_FILE_MESSAGES) rejoignent le groupe `err` —
   *  `undefined` tant que le cœur n'a pas été choisi : ceux de tous les fichiers */
  private labelRuntimeFiles: Set<string> | undefined = undefined
  /** clés des textes de traces que le cœur du dernier bundleRuntime() nomme (cf. manifestLabels) — `undefined` tant que le cœur n'a pas été choisi */
  private traceKeys: string[] | undefined = undefined
  coreHashedPath: string
  /** unités compilées en mémoire en phase A (composant .mjs, module .civet/.coffee,
   * manifeste externe), en attente d'émission topologique en phase C (une fois le cœur
   * connu). Clé = stem (nom de module/basename/'mjs_external'). Remis à zéro à chaque
   * compile() — jamais lu pendant la phase A elle-même (cf. compile()). */
  private pendingUnits: Map<string, PendingUnit> = new Map()
  /** mode 'bundle' seulement : nom virtuel ('mjs_core', 'mjs_styles', 'mjs_anims', un stem
   * d'unité, 'mjs_setup', 'mjs_entry') → code JS déjà résolu (repères remplacés par des
   * spécificateurs 'mjs:...', jamais un chemin réel) — consommé par le plugin esbuild
   * d'emitSingleFile() (onLoad, jamais le disque). Remis à zéro à chaque compile(), au même
   * rythme que pendingUnits ; jamais peuplé en mode 'split'. */
  private bundleVirtualSources: Map<string, string> = new Map()
  /** mode 'bundle' : les unités (modules) que le code d'une autre unité charge par un import dynamique — emitSingleFile() les relève
   *  dans le code final de chaque unité. Non vide : le fichier unique est assemblé avec des points de coupure (cf. runBundleEsbuild()) et
   *  ces modules sortent dans leur propre fichier. Remis à zéro avec bundleVirtualSources, à chaque compile(). */
  private bundleLazyStems: Set<string> = new Set()
  /** union des signaux compilés (scanCompiledFeatures) de toutes les unités de CE
   * tour, fraîches ET cache-hit (jumeau de usedAnimations) — alimente collectUsedFeatures().
   * Remis à zéro à chaque compile(). */
  private pendingFeatures: Set<string> = new Set()
  // composants de CE tour qui appellent µinspect, en production seulement : un avertissement les nomme (l'outil est embarqué)
  private prodInspectFiles: Set<string> = new Set()
  /** les balises du tour qui demandent la silhouette de leur composant (`<@carte *skeleton>` → `carte`,
   *  `<@@switch *skeleton>` → `core-switch`), relevées dans la source que _compileMjsInner vient de lire
   *  — plus aucune relecture des sources pour les trouver (cf. componentSkeletons) */
  private pendingSkeletonTargets: Set<string> = new Set()
  /** union des symboles du CONTRAT (collectCoreCalls, core-contract.ts) appelés par toutes les
   * unités de CE tour, fraîches ET cache-hit — jumeau EXACT de pendingFeatures ci-dessus, même
   * rythme de remise à zéro, mêmes points d'alimentation. Consommé par bundleRuntime(), qui
   * REFUSE de finir un cœur auquel il manque un de ces symboles (cf. son bandeau). */
  private pendingCoreCalls: Set<string> = new Set()
  /** Minifications DIFFÉRÉES : `compileMjsCold`/`compileScriptModuleCold`/
   * `prepareExternalManifest` transpilent et résolvent en PARALLÈLE (workers), mais
   * n'appellent PAS `minifyJs` tout de suite — ils pousseraient sinon plusieurs
   * minifications CONCURRENTES sur `this.mangleCache` (état PARTAGÉ), dont l'ordre
   * d'achèvement réel (parallélisme, non déterministe) déciderait quelle unité réserve en
   * premier le nom court d'une propriété `_mjs_*` — deux builds identiques en source
   * produiraient alors des composants (et un cœur minifié après eux) byte-DIFFÉRENTS.
   * Chaque tâche ici garde tout ce qu'il faut pour minifier (`minify`, avec une copie figée du cache ou le cache
   * lui-même) et compléter l'unité (`finish`) ; vidée et exécutée par `flushPendingMinifyTasks()`, dans un ORDRE
   * TRIÉ stable : les noms courts y sont créés dans cet ordre, une unité à la fois, les autres minifiées ensemble.
   * `file` : la source de l'unité, sa place dans la suite des minifications (cf. noteMangleStep).
   * `names` : noms courts que l'unité peut porter par nom sur une instance, relevés sur son code
   * NON minifié (vide hors minification) — réservés AVANT la première minification du tour
   * (cf. reserveInstanceNames()). */
  private pendingMinifyTasks: { stem: string; file?: string; names: string[]; uses?: string[]; props?: string[]; minify: (names?: Record<string, string | false>) => Promise<MinifyResult>; finish: (minified: MinifyResult) => void }[] = []
  usedAnimations: Set<string>
  /** transitions hors bibliothèque écrites avec un réglage sans nom, fraîches ET cache-hit, avec les fichiers où leur directive peut s'écrire (le
   * composant et ses partiels) : compile() juge leur nom en fin de tour et ne cherche la directive fautive que dans ces fichiers */
  private unnamedSettingAnimations: Map<string, Set<string>>
  /** réglages de la taille du texte adaptée à l'écran (cf. transpiler/font-size) ; undefined = coupée */
  private fontSizeSettings: FontSizeSettings | undefined
  /** tailles du texte rendues adaptables par les composants et les feuilles de CE compile() : le bloc :root de la feuille racine */
  private pendingFontSizes: Set<string>
  /** tailles du texte des fichiers de thème publiés, gardées avec leur CSS (cf. compileThemeFiles) */
  private themeFontSizes: string[] = []
  // jumeau de usedAnimations : noms d'anim DÉFINIS
  // dynamiquement par le script user (µanim.create/crossfade, nom en
  // littéral). compileUsedAnimations() les exclut de `missing` — aucun
  // fichier runtime statique ne les décrit, c'est un faux positif sinon.
  definedAnimations: Set<string>
  /** (crash-si-feuille-absente) — noms de feuilles partagées
   * `@css` référencées par TOUS les composants compilés ce tour-ci (fresh ET
   * cache-hit, même hygiène que usedAnimations) ; validé en fin de compile()
   * par validateSharedSheets(), qui THROW (pas un warning) si l'une d'elles n'a
   * aucun fichier .sass/.scss/.css correspondant dans stylesheetsDir. */
  requestedSharedSheets: Set<string>
  /** jumeau de `requestedSharedSheets` ci-dessus, mais pour l'AUTRE voie
   * de réclamation d'une feuille : l'attribut `css="nom"` LITTÉRAL d'un `<@view>` (lu par le
   * runtime au montage, cf. runtime/mjs_element.ts `_mjs_applyLayout`), plutôt que la directive
   * `@css` d'un module. Alimenté en scannant le contenu BRUT de chaque composant (mode split
   * SEULEMENT, cf. extractViewCssNames) — jamais consultée hors split, coût nul en mode
   * 'bundle'. Consommée par finalizeSplitStyles() pour forcer eager une feuille réclamée
   * ainsi, MÊME si un module la déclare déjà par ailleurs (cf. splitEagerHashedPaths). */
  viewRequestedSheets: Set<string>
  /** Reverse-map "chemin absolu d'un partial" → "set de chemins absolus
   * des fichiers .mjs qui l'incluent via <@include>". Mis à jour à chaque
   * compileMjs pour permettre au watcher d'invalider les parents quand un
   * partial change. */
  partialDependents: Map<string, Set<string>>
  /** Chemins absolus de TOUS les
   * fichiers visités par `bundleExternalManifest` (le manifest externe
   * lui-même + chaque fichier `#= require`/`require_dir`/`require_tree`,
   * récursivement). `watch()` les ajoute au watcher : avant, ces fichiers
   * (souvent HORS sourceDir) n'étaient jamais surveillés — les éditer ne
   * déclenchait AUCUNE recompilation. */
  externalManifestDeps: Set<string>
  /** Mangle cache partagé entre tous les minifyJs() d'un compile, pour
   * mangler `_mjs_*` de manière cohérente inter-fichiers (cf. minify.ts). */
  mangleCache: Record<string, string | false>
  /** génération du cache de raccourcissement : avancée chaque fois qu'une réservation de noms
   * d'instance RETIRE une correspondance `_mjs_x → nom` (cf. reserveInstanceNames()). Une unité
   * en cache minifiée à une génération antérieure porte des noms désaccordés du cœur à venir :
   * elle est re-minifiée au même tour (cf. `CacheEntry.mangleGen`, emitPendingUnits()/
   * emitSingleFile()). Vit le temps de l'instance, comme `this.cache`. */
  private mangleGeneration = 0

  // ----------------------------------------------------------------------------
  // rechargement CSS à chaud (mode watch seulement). `watch()` arme
  // `cssOnlyTracking` ; `compile()`/`_compileMjsInner`/`bundleSharedStyles` y lisent
  // et écrivent. Jamais consulté par `build`/`check`/`serve` (compile() one-shot,
  // aucune continuité entre deux appels → resterait toujours "full" de toute façon).
  // ----------------------------------------------------------------------------
  private cssOnlyTracking = false
  /** Dernier TranspileData COMPLET par fichier .mjs (recompilé ce tour-ci, cache
   * miss) — sert à comparer "hors-baseCss identique ?" au recompile SUIVANT. */
  private lastComponentData: Map<string, TranspileDataLike> = new Map()
  /** Dernier CSS compilé par feuille partagée nommée (stylesheetsDir, hors mjs_root). */
  private lastSharedCss: Map<string, string> = new Map()
  /** Dernier CSS de mjs_root.{sass,scss} (adopté globalement), undefined si absent. */
  private lastRootCss: string | undefined = undefined
  /** Filet CENTRAL : hashedPath par nom logique de TOUT fichier émis via writeHashed
   * au compile PRÉCÉDENT — tout hash qui change sans être une émission ATTENDUE d'un
   * lot css-only (composant qualifié, mjs_styles) disqualifie : couvre mjs_core
   * (runtime édité), modules .civet/.coffee, mjs_anims, mjs_external, assets copiés. */
  private lastWrittenHashes: Map<string, string> = new Map()
  /** (protocole de navigation) — id de build GLOBAL du dernier manifest
   * écrit par writeManifest() (dérivé du CONTENU assemblé, jamais d'une horloge :
   * même build → même id, un seul asset qui change → id différent). Version de
   * build exposée au client (µ.version) ET au protocole de navigation — un
   * décalage entre l'id en mémoire du client et celui du serveur signale une
   * nouvelle version disponible. `null` avant le premier writeManifest(). */
  lastBuildId: string | null = null
  // Accumulateurs RÉINITIALISÉS en tête de chaque compile() (comme manifestSources) :
  private cssOnlyComponents: Record<string, string> = {}
  private cssOnlySheets: Record<string, string> = {}
  private cssOnlyRoot: string | undefined = undefined
  /** true dès qu'UN fichier recompilé ce tour-ci n'est pas qualifiable "css-only"
   * (script/template changé, fichier nouveau, fichier/feuille supprimé…). */
  private cssOnlyDisqualified = false
  /** Émissions writeHashed de CE compile (nom logique → hashedPath). */
  private cssOnlyWrites: Map<string, string> = new Map()
  /** nom de fichier haché (empreinte courte) → md5 COMPLET du contenu qui l'a reçu : deux contenus différents
   *  sous le même nom sont une collision de l'empreinte courte, refusée (cf. writeHashed). Gardé d'un compile()
   *  à l'autre : le même nom ne désigne jamais deux contenus. */
  private fingerprintOwners: Map<string, string> = new Map()
  /** Noms logiques dont un CHANGEMENT de hash est attendu dans un lot css-only. */
  private cssOnlyAllowedWrites: Set<string> = new Set()
  /** rechargement à chaud des composants, réinitialisés avec ceux du css-only : balise → nom du module recompilé ce tour-ci ; `true`
   *  dès qu'un changement l'interdit (composant nouveau ou retiré, nature changée, autre fichier changé) ; écritures attendues */
  private hotComponents: Record<string, string> = {}
  private hotDisqualified = false
  private hotAllowedWrites: Set<string> = new Set()
  /** fichier de chaque langue écrit ce tour (`mjs_i18n-<langue>`, cf. scanI18n) : langue → adresse, repris par HotPayload.i18n */
  private hotI18nFiles: Record<string, string> = {}
  /** tours en échec depuis la dernière notification : la page a gardé sa version, ce qui y a changé part avec le tour réussi suivant
   *  (composants à échanger, ou rechargement complet si l'un de ces tours l'exigeait) */
  private hotCarry: { components: Record<string, string>, disqualified: boolean } | null = null
  /** sortie que la page a reçue (dernier tour réussi notifié, cf. snapshotOf) et celle d'avant, rendue par un tour reporté : un tour
   *  qui revient exactement à la première après une erreur ne change rien pour la page */
  private pageSnapshot: string | null = null
  private pageSnapshotBefore: string | null = null

  // sortie telle que la page la voit : adresses du manifeste, empreintes des fichiers écrits, feuilles partagées
  private snapshotOf(): string {
    return JSON.stringify([Object.entries(this.manifest).sort(), [...this.lastWrittenHashes].sort(), [...this.lastSharedCss].sort()])
  }

  // `mjs dev` : chaque module ou classe réécrit ce tour (`<nom>.js`) est-il importé par un des composants échangés, directement ou par un
  // autre module réécrit ? Lu dans les fichiers écrits : l'adresse d'un module porte son empreinte, son importeur change avec lui. Un
  // fichier illisible, un module que rien ne relit (chargé par `µimport` à l'exécution, par le manifeste) ou qui touche au magasin ou pose
  // un reffet (rejoué, il le déclarerait une seconde fois) : false, rechargement complet
  private hotModulesReached(entries: string[], modules: string[]): boolean {
    const rest      = new Map(modules.map(m => [m, new RegExp('(?:^|[/\'"])(' + m.slice(0, -3).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-[a-z0-9]+\\.js)(?![\\w.-])')] as const))
    const toRead    = entries.map(u => u.replace(/^.*\//, ''))
    const readFiles = new Set<string>()
    const seen      = new Set<string>()
    while (toRead.length > 0 && rest.size > 0) {
      const file = toRead.pop()!
      if (readFiles.has(file)) continue
      readFiles.add(file)
      let code: string
      try { code = readFileSync(join(this.outputDir, file), 'utf8') }
      catch { return false }
      if (seen.has(file) && /µ\.(?:_mjs_|_)?(?:store|effect)|\$\$/.test(code)) return false
      for (const [m, pattern] of rest) {
        const match = pattern.exec(code)
        if (!match) continue
        rest.delete(m)
        toRead.push(match[1])
        seen.add(match[1])
      }
    }
    // les derniers modules atteints n'ont pas encore été lus : chacun l'est pour la même garde
    for (const file of seen) {
      if (readFiles.has(file)) continue
      try { if (/µ\.(?:_mjs_|_)?(?:store|effect)|\$\$/.test(readFileSync(join(this.outputDir, file), 'utf8'))) return false }
      catch { return false }
    }
    return rest.size === 0
  }

  // composant du lot « à chaud » : sa balise (et son alias) → son module, dont la réémission est attendue
  private noteHotComponent(data: TranspileDataLike, moduleName: string): void {
    this.hotComponents[data.tagName] = moduleName
    if (data.aliasTag && data.aliasTag !== data.tagName) this.hotComponents[data.aliasTag] = moduleName
    this.hotAllowedWrites.add(`${moduleName}.js`)
  }
  /** Noms de fichiers (avec hash, ex. 'comp-a1b2c3d4.js') faisant partie
   * de la sortie VALIDE de CE compile() : soit fraîchement écrits par
   * writeHashed()/resolveOneAsset() (copie raw), soit réutilisés tels quels sur
   * un cache hit de `this.cache` (_compileMjsInner/_compileScriptModuleInner —
   * contenu inchangé, écriture disque légitimement sautée). Réinitialisé en
   * tête de compile() (comme manifest) : filtre collectSizes() pour qu'un résidu
   * d'un tour précédent (composant en échec ce tour, jamais recompilé NI en
   * cache hit) ne soit plus jamais réaffiché comme s'il venait d'être produit. */
  private emittedThisCompile: Set<string> = new Set()
  /** Chemins ABSOLUS des anciens fichiers hachés mis en attente par
   *  cleanupOldHashes() : purgés pour de bon SEULEMENT après que writeManifest() ait réussi (cf.
   *  flushPendingHashCleanup), jamais avant — sinon le manifeste ENCORE PUBLIÉ sur disque peut
   *  nommer un fichier déjà supprimé, le temps du reste du build. */
  private pendingHashCleanup: string[] = []
  /** fichiers copiés tels quels (image, son, .js et ses voisins), par chemin ABSOLU de leur source : le
   *  nom publié sous outputDir, et les variantes d'image. Tenu d'un compile() à l'autre sur toute la vie
   *  de l'instance, comme `cache` : un composant resté en cache ne republie rien, et le ménage des
   *  anciennes empreintes (cleanupOldHashes balaie par nom de base) ne doit jamais retirer le fichier
   *  d'un homonyme d'un autre dossier (a/logo.png, b/logo.png) — seul l'ancien nom du MÊME chemin part. */
  private publishedAssets: Map<string, { name: string, variants: Set<string> }> = new Map()
  /** noms publiés des fichiers annexes (images, sons, .js voisins) des unités (composants, modules de script) que le
   *  cache a resservies CE tour-ci : avec `emittedThisCompile`, ils forment la liste du précache, et ce que le ménage
   *  des anciennes empreintes garde. Remis à vide à chaque compile(). */
  private cachedAssetNames: Set<string> = new Set()
  /** fichiers du paquet (et non de l'appli) copiés dans la sortie par CE compile() (cf. publishFrameworkAsset), par nom publié : leur taille en octets.
   *  Ils entrent dans le résumé des tailles (cf. collectSizes). Remis à vide à chaque compile(), comme `emittedThisCompile`. */
  private frameworkAssets: Map<string, number> = new Map()
  /** ce que le build apprend d'un .js copié tel quel (sa validité, ses imports relatifs), par chemin ABSOLU et
   *  empreinte de son contenu : une bibliothèque minifiée citée par vingt composants n'est analysée qu'une
   *  fois, un fichier modifié l'est de nouveau (jamais un mémo par le chemin seul). Tenu sur toute la vie de
   *  l'instance, comme `cache`. */
  private jsMemo: Map<string, { digest: string, parsable: boolean, specs: JsImportSpecifier[] | null, signals?: string[] }> = new Map()
  /** liste courante de `outputDir`, mémoïsée le temps d'UN compile() — `cleanupOldHashes()` y
   *  puise plutôt que de relister le dossier en entier à CHAQUE fichier écrit (des centaines
   *  d'appels sur un gros projet). Tenue à jour par `writeFileAtomic()` (ajoute le nouveau nom
   *  dès l'écriture) ; `null` = pas encore lue ce tour (lecture paresseuse, un compile() qui
   *  n'écrit rien ne relit jamais). Reset à `null` en tête de chaque compile() : un changement
   *  externe au dossier entre deux compiles doit être revu. */
  private outputDirListingCache: string[] | null = null
  /** les fichiers que des builds ont écrits (registre `.mjs-outputs.json`, clé `files`), lus une fois par compile() au premier
   *  besoin (cf. registeredOutputs) ; `null` = pas encore lus ce tour */
  private registryFilesCache: Set<string> | null = null
  /** composants en échec repris ce tour depuis l'ancien manifeste (clé → fichier de l'ancienne version), vérifiés avant la
   *  publication (cf. confirmRecoveries) */
  private recoveredFiles: Map<string, string> = new Map()
  /** pruneOrphans() — nombre d'erreurs du DERNIER compile(), `-1`
   * tant qu'aucun n'a encore tourné. Sert de garde : un build qui n'a jamais tourné, ou qui a
   * échoué (build partiel, cf. `recoverFailedComponentManifest`), ne doit jamais purger — sur un
   * ensemble d'émissions incomplet, la purge effacerait des fichiers ENCORE valides. */
  private lastCompileErrors = -1
  /** pruneOrphans() — numéro de génération du compile() EN COURS, incrémenté en
   * tête de chaque compile() (cf. son incrément ~1358) et JAMAIS remis à 0 (contrairement aux
   * accumulateurs voisins) : il doit rester distinct d'un compile() au suivant, sur toute la vie de
   * l'instance (watcher, API). Tague chaque entrée fraîche de `this.cache` (cf. les 2
   * `this.cache.set`) — cf. `cacheHitsThisCompile` pour l'usage. */
  private compileGeneration = 0
  /** pruneOrphans() — nombre de CACHE HITS INTER-compile
   * composant de CE compile() (cf. les 2 sites `_compileMjsInner`/`_compileScriptModuleInner`, qui
   * l'incrémentent à côté de leur `emittedThisCompile.add`, SEULEMENT quand `cached.gen !==
   * this.compileGeneration`) : un composant resservi depuis `this.cache` réinjecte son `.js` dans
   * `emittedThisCompile`, jamais ses assets annexes (`µasset`, variantes d'image — `resolveOneAsset`
   * non rappelé) — l'ensemble d'émissions de ce tour est donc PARTIEL, MAIS SEULEMENT si l'entrée
   * resservie vient d'un compile() ANTÉRIEUR : un hit sur une entrée posée PENDANT ce même compile()
   * (composant redemandé 2 fois dans le même tour — resolveTagShortcuts, une inclusion…) a déjà vu
   * ses assets annexes émis ce tour-ci, hit inoffensif. Sans ce filtre, un build FROID
   * d'un vrai projet (685 fichiers) comptait déjà 11 hits INTRA-compile de ce genre et bloquait la
   * garde en permanence (`skipped: 'cache'` systématique) : la purge ne tournait donc JAMAIS sur un
   * vrai projet. Sert de garde dans pruneOrphans() (cf. son commentaire). Remis à 0 en tête de
   * chaque compile(), comme `emittedThisCompile`. */
  private cacheHitsThisCompile = 0
  /** cache sur disque (`cache: true`, cf. loadDiskCache) : son dossier, vide tant qu'il n'est pas lu ou s'il est écarté */
  private diskCacheDir     = ''
  private diskCacheWanted  = false
  private diskCacheLoaded  = false
  /** `cache: 'rebuild'` : le cache n'est pas lu, le tour le réécrit (cf. loadDiskCache) */
  private diskCacheRebuild = false
  /** fichiers compilés à froid et unités reprises du cache ce tour-ci (ligne de bilan) */
  private diskCounts      = { cold: 0, served: 0 }
  /** raison d'un cache écarté (construction complète), null quand il a été lu */
  private diskCacheSkip: DiskCacheSkip | null = null
  /** ligne de bilan du dernier compile() sous `cache: true` (cf. cli.ts), null sans le cache */
  diskCacheLine: string | null = null
  /** options du constructeur, hors chemins de sortie et du manifeste (un dossier de sortie neuf reprend le même cache) : dans la clé */
  private diskCacheOptions = ''
  /** options de la construction, pour la construction complète de `mjs build --cache=verify` (cf. verifyDiskCache) */
  private diskCacheOpts: BundlerOpts = {}
  /** production : la suite des minifications lue au cache (celle de la construction qui l'a écrit) et celle de ce tour */
  private diskTrail   = new Map<string, MangleStep>()
  private mangleTrail = new Map<string, MangleStep>()
  /** fichier de la clé du cache sur disque tel qu'il a été lu ou écrit en dernier (nom et texte) : réécrit seulement s'il change (cf.
   * saveDiskCache) */
  private diskCacheRead: { key: string, text: string } | null = null
  /** `.mangle-cache.json` du dossier de sortie au départ de la construction, null s'il n'y en avait pas (cf. verifyDiskCache) */
  private diskMangleStart: Buffer | null = null
  /** registre `.mjs-outputs.json` au départ de la construction, null s'il n'y en avait pas (cf. verifyDiskCache) */
  private diskRegistryStart: string | null = null
  /** feuilles de mise en page et fragments de traduction à nom clair en attente de publication (cf. writeLayoutCss,
   *  writeI18nFragment) — vidée en tête de chaque compile() ; `layout` : une feuille `<module>.<nom>.css` d'un `<style name>` */
  private pendingLayoutWrites: { target: string; content: string; layout?: boolean }[] = []
  // les images d'une construction (copies et variantes), écrites seulement quand elle publie (cf. compile(), étape 4) : un build
  // refusé, même plus tard que leur relevé, n'en laisse aucune dans la sortie. Elles attendent la publication suivante, jamais
  // jetées : une unité que le cache resert ne réécrit pas les siennes (cf. keepCachedAssets)
  private pendingImageWrites: Map<string, Buffer> = new Map()
  /** feuilles `<module>.<nom>.css` que CE compile() a écrites pour un `<style name>` (cf. writeLayoutCss) : notées au registre des
   *  sorties, la purge retire les feuilles notées qui n'y sont pas — vidée en tête de chaque compile() */
  private layoutStylesWritten = new Map<string, string>() // nom → empreinte du contenu écrit (cf. outputs.sheetDigest)
  /** sorties pour Node des classes (`node/<Classe>.js`, par leur nom `<Classe>.js`) que CE compile() a écrites, remises du cache ou
   *  gardées telles quelles (cf. noteNodeClass) : notées au registre des sorties — vidée en tête de chaque compile() */
  private nodeClassesWritten = new Set<string>()
  /** sorties à nom fixe refusées par CE compile() (fichier de l'auteur, cf. authorFileReject) : chemin → erreur */
  private authorRefusals = new Map<string, Error>()

  constructor(opts: BundlerOpts = {}) {
    // Defaults universels — marche sur n'importe quel hébergement (Rails,
    // Express, nginx, Caddy, hébergement statique). Aucune dépendance à
    // l'asset pipeline d'un framework spécifique. Override via mjs.config.json.
    this.root = resolve('.')
    this.projectDir = projectDir(this.root)
    // un chemin non donné prend son défaut depuis le dossier de mjs.config.json (celui que lit la ligne de commande), jamais
    // depuis le sous-dossier d'où l'on construit — sans config, le dossier courant ; un chemin donné relatif part du dossier courant
    const fromProject = (path: string): string => resolve(this.projectDir, path)
    this.sourceDir = resolve(opts.sourceDir ?? fromProject('app/modularjs'))
    this.runtimeDir = resolve(opts.runtimeDir ?? this.locateRuntimeDir())
    this.coreModulesDir = resolve(opts.coreModulesDir ?? this.locateCoreModulesDir())
    this.hologramImagesDir = this.locateHologramImagesDir()
    this.outputDir = resolve(opts.outputDir ?? fromProject('public/modularjs'))
    this.manifestPath = resolve(opts.manifestPath ?? fromProject('public/modularjs/bundle.js'))
    this.manifestExternal = resolve(opts.manifestExternal ?? fromProject(this.resolveDefaultManifestExternal()))
    this.stylesheetsDir = resolve(opts.stylesheetsDir ?? fromProject('app/modularjs/styles'))
    // un dossier écrit deux fois, ou sourceDir lui-même, ne compte qu'une fois : il n'apporterait que de faux doublons
    this.assetDirs      = [...new Set((opts.assetDirs ?? []).map(d => resolve(d)))].filter(d => d !== this.sourceDir)
    this.varPrefix      = opts.varPrefix ?? 'mjs'
    this.defaultTheme   = opts.defaultTheme ?? 'light'
    this.themeCss       = ''
    this.themeNames     = []
    this.urlPrefix         = Bundler.urlPrefixFor(opts)
    this.defaultScriptLang = opts.defaultScriptLang ?? 'civet'
    this.templateLang      = opts.templateLang  // défaut 'civet' appliqué dans transpile() — source unique
    this.sigil             = opts.sigil ?? 'µ'
    this.contextAlias      = opts.contextAlias ?? false
    this.csp               = opts.csp ?? false           // mode strict OPT-IN : rien ne change tant qu'il n'est pas demandé
    this.anchorHistory     = opts.anchorHistory ?? false  // une vraie page tant qu'il n'est pas demandé
    this.sourceMapMode     = opts.sourceMap ?? 'dev'    // défaut : la carte sert au développement, pas en prod où elle publie le source
    this.maxStateVars      = opts.maxStateVars  // défaut (40) appliqué dans transpile() — source unique
    this.a11y              = opts.a11y  // défaut (true) appliqué dans transpile() — source unique
    this.ujsForm           = opts.ujsForm  // défaut (true) appliqué dans transpile() — source unique
    this.derived           = opts.derived === true
    this.derivedPrecise    = opts.derivedMode !== 'clock'
    this.routesPreload     = opts.routesPreload
    this.routesPreloadExcept = opts.routesPreloadExcept
    this.blocksPreload     = opts.blocksPreload ?? 'idle'
    this.withoutProxy      = opts.proxy === false
    this.reffetsAll        = this.withoutProxy || opts.reffetsMode === 'all'
    this.collections       = opts.collections === true
    this.happyDom          = opts.happyDom === true
    this.lint              = opts.lint
    // pas de fallback conditionnel : un appelant direct du Bundler (hors CLI, ex. un test) garde
    // un résultat cohérent avec son PROPRE terminal plutôt qu'une couleur jamais désactivable
    this.colorsEnabled = opts.colorsEnabled ?? resolveColorsEnabled()
    this.keepFailedComponents = opts.keepFailedComponents ?? true
    this.prune = opts.prune ?? true
    this.diskCacheWanted  = opts.cache === true || opts.cache === 'rebuild'
    this.diskCacheRebuild = opts.cache === 'rebuild'
    if (this.diskCacheWanted) {
      this.diskCacheOpts = opts
      try { this.diskCacheOptions = JSON.stringify({ ...opts, outputDir: undefined, manifestPath: undefined, cache: undefined }) }
      catch { this.diskCacheOptions = `\0${Date.now()}` } // options illisibles : une clé qui ne resert jamais
    }
    this.preload = opts.preload
    this.viewTransition = opts.viewTransition
    this.logLevel = opts.logLevel
    this.messagesMode = opts.messages ?? 'demand'
    this.typesMode = opts.types
    this.typesReport = opts.typesReport
    this.effectsConf = opts.effects
    this.bundlesConf = opts.bundles
    this.i18n = opts.i18n
    // les durées de la config ont leur plafond par l'API comme par mjs.config.json (i18n.timeout : celui d'une minuterie ; effects.guard.delay : 24 h)
    const guard = opts.effects?.guard
    checkDurationCap('i18n.timeout', opts.i18n?.timeout)
    checkDurationCap('effects.guard.delay', typeof guard === 'object' && guard ? guard.delay : undefined)
    this.render = opts.render
    this.serverRender = opts.serverRender === true
    this.i18nManifestData = undefined
    // Deux axes désormais SÉPARÉS : `env` dit dev ou prod, `minify` dit
    // si on compacte. `forceMinify` (legacy, interne) reste le raccourci « les deux »,
    // et cède devant un `env`/`minify` explicite.
    this.envMode    = opts.env    ?? (opts.forceMinify ? 'prod' : 'dev')
    this.minifyMode = opts.minify ?? (opts.forceMinify ? true   : 'auto')
    this.minimalRuntime = opts.minimalRuntime ?? false
    this.runtime = opts.runtime
    this.cssMode = opts.css ?? 'bundle'
    this.fontSizeSettings = fontSizeSettings(opts.responsiveFontSize)
    this.jsMode = opts.js ?? 'split'
    // défauts résolus ICI, au point de consommation, comme le reste des politiques
    this.imageConfig = {
      widths:  opts.image?.widths  ?? [480, 960, 1920],
      formats: opts.image?.formats ?? ['webp'],
      quality: opts.image?.quality ?? 78,
    }
    // la compilation attendue peut patienter au pool, puis y passer deux essais (attente du début, puis tâche : un délai
    // de 60 s chacun) avant le repli dans ce processus — le filet ne parle que pour un vrai blocage, jamais pour une
    // construction seulement lente (machine chargée). Les boucles d'imports, elles, sont dites tout de suite.
    this.dedupWaitTimeoutMs = opts.dedupWaitTimeoutMs ?? 600_000
    this.inlineTranspileLimit = opts.inlineTranspileLimit ?? INLINE_LIMIT
    this.cache = new Map()
    this.manifest = {}
    this.coreHashedPath = ''
    this.usedAnimations = new Set()
    this.unnamedSettingAnimations = new Map()
    this.pendingFontSizes = new Set()
    this.definedAnimations = new Set()
    this.requestedSharedSheets = new Set()
    this.viewRequestedSheets = new Set()
    this.partialDependents = new Map()
    this.externalManifestDeps = new Set()
    this.mangleCache = this.loadMangleCache()
    // marqueurs lus sur une donnée (cf. minify.ts) : réservés dès l'existence du cache — qu'il
    // vienne d'être créé ou d'être relu du disque. Une correspondance héritée d'un cache plus
    // ancien est retirée, et la génération avance comme pour les noms d'instance : tout code
    // minifié avec elle est désaccordé et sera recompilé. Sans minification, le cache reste vide
    // comme avant (rien n'est raccourci, et un build de dév n'écrit aucun `.mangle-cache.json`).
    const withdrawnMarkers = this.shouldMinify() ? reserveDataMarkers(this.mangleCache) : []
    // aides du cœur posées sur µ (`µ._p`, `µ._tm`, cf. minify.ts) : leur nom ne doit jamais
    // devenir le nom court d'une propriété interne, sans quoi le raccourcisseur écrase l'aide
    // elle-même. Le relevé des noms d'instance ne les couvre que si un gabarit les cite.
    const withdrawnHelpers = this.shouldMinify() ? reserveMangleNames(this.mangleCache, CORE_HELPER_NAMES) : []
    // noms que le navigateur porte déjà sur ses objets (`x` d'une image, `id` d'une balise, cf.
    // minify.ts) : une propriété interne posée sur un nœud sous un de ces noms écrirait dans la
    // propriété du navigateur. Une correspondance héritée d'un cache plus ancien est retirée.
    const withdrawnPlatform = this.shouldMinify() ? reserveMangleNames(this.mangleCache, PLATFORM_NAMES) : []
    // noms courts que le runtime pose lui-même sur µ (`µ.t` de la traduction, `µ.log`, `µ.nav`, cf.
    // minify.ts) : un composant minifié avant le cœur, qui n'en cite aucun, pouvait en donner un à une
    // propriété interne de µ, que le cœur gardait ensuite — l'aide et l'API s'écrasaient. Une
    // correspondance héritée d'un cache plus ancien est retirée.
    const withdrawnApi = this.shouldMinify() ? reserveMangleNames(this.mangleCache, CORE_API_NAMES) : []
    if (withdrawnMarkers.length > 0 || withdrawnHelpers.length > 0 || withdrawnPlatform.length > 0 || withdrawnApi.length > 0) this.mangleGeneration++
  }

  // --------------------------------------------------------------------------
  // resolveDefaultManifestExternal : défaut de `manifestExternal` QUAND il
  // n'est pas configuré explicitement (mjs.config.json ou BundlerOpts — un
  // chemin explicite est toujours respecté tel quel, cette résolution n'entre
  // jamais en jeu dans ce cas). Priorité 'app/modularjs/manifest.civet' s'il existe ; sinon repli
  // 'app/modularjs/manifest.coffee' (CoffeeScript, compilé sans
  // avertissement) QUE ce fichier existe ou non — si aucun des deux
  // n'existe, bundleExternalManifest() no-op déjà sur un manifest absent
  // (comportement historique inchangé).
  // --------------------------------------------------------------------------
  private resolveDefaultManifestExternal(): string {
    const civetDefault = 'app/modularjs/manifest.civet'
    return existsSync(resolve(this.projectDir, civetDefault)) ? civetDefault : 'app/modularjs/manifest.coffee'
  }


  // --------------------------------------------------------------------------
  // Worker pool — partagé global au process (refcounted).
  //
  // Le pool de workers est coûteux à initialiser (esbuild compile worker.ts en
  // dev + N spawns de threads). Le réutiliser entre Bundlers évite N×200ms
  // d'overhead — important pour les tests qui créent un Bundler par test.
  // --------------------------------------------------------------------------
  private async ensureWorkerPool(): Promise<WorkerPool> {
    // TOCTOU async : l'ancien garde-fou
    // testait `_sharedWorkerPool` (la VALEUR déjà résolue). Entre ce test et
    // l'assignation `_sharedWorkerPool = new WorkerPool(...)` se trouve un
    // `await resolveWorkerScript()` — N appels concurrents (compilation en
    // parallelMap de N fichiers .mjs) voyaient TOUS `!_sharedWorkerPool`
    // AVANT que le premier n'ait fini : jusqu'à PARALLEL_LIMIT pools créés,
    // tous sauf le DERNIER à assigner `_sharedWorkerPool` orphelins (threads
    // jamais terminate(), fuite documentée jusqu'à l'OOM), et
    // `resolveWorkerScript()` (écrit worker-<hash>.mjs sur disque) appelé en
    // concurrence sur le MÊME fichier (troncature possible).
    //
    // Fix : mémoïse la PROMESSE de création (`_sharedWorkerPoolPromise`), pas
    // juste la valeur — tout appel concurrent qui arrive AVANT la résolution
    // attend la MÊME promesse en vol plutôt que d'en lancer une nouvelle.
    // Un pool MORT (plus aucun worker, plus de remplaçant) n'est jamais recréé : il fait lui-même la suite des tâches par
    // son repli, sans relancer un fil (cf. WorkerPool.submit). Le recréer à chaque soumission relançait, avec un worker
    // cassé dès son démarrage, la taille du pool et autant de remplaçants PAR FICHIER compilé ; la borne est maintenant
    // celle d'un seul pool, jusqu'à ce que le dernier Bundler qui s'en sert le ferme (close) — le suivant en crée un neuf.
    let pool: WorkerPool
    if (_sharedWorkerPoolPromise) {
      pool = await _sharedWorkerPoolPromise
    } else {
      const creating = (async () => {
        const spec = await resolveWorkerScript()
        // Taille du pool = PARALLEL_LIMIT (dérivé de RAM disponible cf. supra).
        // Chaque worker_threads consomme ~700 MB à cause du bundle esbuild,
        // donc 8 workers = 5-6 GB de RAM → OOM-kill sur système 8 GB. On
        // dimensionne donc en fonction de la RAM (cf. PARALLEL_LIMIT).
        // repli d'une tâche perdue deux fois par ses workers (morts, ou qui ne la commencent pas) : la même transpilation,
        // dans ce processus, comme sous le seuil INLINE_LIMIT ; jamais pour un fichier qui, commencé, a dépassé le délai
        const p = new WorkerPool(PARALLEL_LIMIT, spec, { fallback: transpileFromMsg })
        _sharedWorkerPool = p
        return p
      })()
      _sharedWorkerPoolPromise = creating
      // Une création qui échoue (ex. resolveWorkerScript() jette) ne doit PAS
      // "bricker" tous les appels futurs avec la même promesse rejetée à
      // vie — on libère la mémoïsation pour permettre une nouvelle tentative.
      creating.catch(() => { if (_sharedWorkerPoolPromise === creating) _sharedWorkerPoolPromise = null })
      pool = await creating
    }
    if (!this._poolUserRegistered) {
      _sharedWorkerPoolRefCount++
      this._poolUserRegistered = true
    }
    return pool
  }

  /** Marque ce Bundler comme utilisateur du pool partagé (incr refcount au 1er ensure). */
  private _poolUserRegistered = false

  /** Arrête l'observateur lancé par watch() (null hors surveillance) — appelé par close(). */
  private stopWatching: (() => Promise<void>) | null = null

  /** Termine le pool de workers s'il n'a plus d'utilisateurs.
   *
   * À appeler quand le Bundler n'est plus utilisé (sinon Node ne sort pas
   * tant que les workers sont actifs).
   */
  async close(): Promise<void> {
    // l'observateur de watch() : sans lui, les éditions relançaient des constructions après close() et le processus ne sortait plus
    if (this.stopWatching !== null) {
      const halt = this.stopWatching
      this.stopWatching = null
      await halt()
    }
    if (this._poolUserRegistered) {
      _sharedWorkerPoolRefCount--
      this._poolUserRegistered = false
      if (_sharedWorkerPoolRefCount <= 0 && _sharedWorkerPool) {
        await _sharedWorkerPool.terminate()
        _sharedWorkerPool = null
        _sharedWorkerPoolPromise = null
        _sharedWorkerPoolRefCount = 0
      }
    }
  }

  // --------------------------------------------------------------------------
  // preResolveAssets — extrait tous les `µasset('X')` / `µ.asset('X')`
  // littéraux du contenu source et les résout via `resolveOneAsset`. Le dict
  // résultant est envoyé au worker qui n'a pas accès au disque.
  //
  // CORRECTIF DE DOC — le commentaire affirmait
  // qu'un `µasset(varExpr())` DYNAMIQUE produirait un placeholder
  // `MISSING_MJS_ASSET:xxx` rattrapé plus tard par `resolveMagicAssets` :
  // FAUX, vérifié dans `replaceMagicAssets` (transpiler/index.ts) — sa regex
  // n'accepte QU'un argument entre guillemets littéraux ; un appel dynamique
  // ne matche jamais et traverse tel quel, résolu à l'exécution par
  // l'implémentation runtime de `µ.asset`. Le placeholder n'apparaît QUE pour
  // un chemin LITTÉRAL (donc statiquement résolvable en théorie) qui a
  // échoué — fichier absent du disque, ou (bug corrigé ci-dessous) sigil
  // alternatif non reconnu par CETTE regex. `resolveMagicAssets` reste utile
  // pour les patterns `µasset(...)` GÉNÉRÉS après ce point (templates,
  // mjs_core) et sert désormais aussi de garde-fou : un placeholder qui
  // survit jusqu'à son retour devient une ERREUR de build (cf. son propre
  // commentaire), plus un warning silencieux.
  // --------------------------------------------------------------------------
  private async preResolveAssets(content: string, baseDir?: string, scriptLang = this.defaultScriptLang): Promise<{ dict: Record<string, string>; assetSources: string[]; images: Record<string, string> }> {
    // 1. `µasset('X')` / `µ.asset('X')` / `mjsasset('X')` / `mjs.asset('X')`
    // littéraux dans le code user. Cette
    // regex ne reconnaissait QUE la forme `µ` : un projet configuré en sigil
    // 'mjs' (`mjs.asset('X')`) ne voyait JAMAIS son asset pré-résolu ICI (le
    // dict envoyé au worker n'avait pas d'entrée pour ce logicalPath) — le
    // TRANSPILER (qui, lui, connaît le sigil configuré) reconnaît pourtant
    // bien `mjs.asset(...)` comme un appel d'asset valide, mais
    // `resolveAsset()` ne trouve rien dans le dict et retombe sur le
    // placeholder `/MISSING_MJS_ASSET:X` — qui SURVIT alors jusqu'au fichier
    // écrit sur disque, SANS AUCUNE erreur ni warning (build vert, asset
    // cassé en prod). Les deux formes sont reconnues INCONDITIONNELLEMENT
    // (pas seulement celle du sigil configuré) : un projet peut légitimement
    // mélanger les deux graphies (copié-collé de doc, migration en cours).
    // Masque `<pre>`/`<code>` AVANT
    // l'extraction : un `µasset('…')` AFFICHÉ en EXEMPLE de doc/tuto (pas une
    // vraie référence) n'est plus résolu ni copié comme un asset réel (même
    // masquage que `extractImportMatches` juste en dessous pour les `@import`).
    const ASSET_CALL_RE = /(?:µasset|µ\.asset|mjsasset|mjs\.asset)\s*\(\s*['"]([^'"]+)['"]\s*\)/g
    const masked = maskCodeBlocks(content)
    // un chemin qui porte `#{…}` est un nom calculé (Civet, CoffeeScript) : lu en motif après compilation (resolveAssetPatterns)
    const muMatches = [...masked.matchAll(ASSET_CALL_RE)].filter(m => !m[1].includes('#{'))
    // `µimport('X')`/`mjsimport('X')` LITTÉRAL : réécrit PLUS TARD, DANS
    // le worker, en `µ._mjs_import(µasset('X'))` (rewriteMuImport, sigils.ts) — le
    // µasset('X') qui en naît doit donc être pré-résolu ICI, côté master, comme
    // n'importe quel µasset(...) direct (sinon le worker, sans accès disque,
    // reçoit un dict sans entrée pour 'X' → MISSING_MJS_ASSET). Regex SŒUR
    // (pas fusionnée à ASSET_CALL_RE, qui reste focalisée sur µasset) sur le
    // corps PARTAGÉ sigils.ts ; même dict/même traitement en aval (m[1] = chemin).
    muMatches.push(...masked.matchAll(MU_IMPORT_CALL_RE))
    // Même chose pour la forme nue sans parenthèses
    muMatches.push(...masked.matchAll(MU_IMPORT_BARE_RE))
    // 2. Paths référencés par les directives `@import` (générés en `µasset(...)`
    //    par la directive, mais avant que le worker ne les voie). Sans cette
    //    pré-résolution, le worker écrit `/MISSING_MJS_ASSET:xxx` et le master
    //    ne rattrape plus (le pattern `µasset(...)` a déjà été substitué).
    //    Régression V2 — les tutos avec `@import` cassent silencieusement.
    //
    //    Le nom de var peut contenir `µ`, `$` et `§` (store `$$X`, var `µ$X`,
    //    singleton importé `@import µ$$X`). Sans ça, `@import µ$$count …` n'est
    //    pas reconnu et le path n'est jamais pré-résolu.
    //    Cf. `extractImportMatches` :
    //    masque `<pre>`/`<code>` (démo de tuto affichant `@import` comme
    //    exemple de code, pas une vraie directive) + la regex ne peut plus
    //    enjamber les lignes.
    const importMatches = extractImportMatches(content)

    // 3. Descend récursivement dans les `<@include>` : un `µasset(...)`/`@import`
    // qui ne vit QUE dans un partial (jamais dans le fichier top-level lui-même —
    // cas réel : le logo <img src="µasset('tuto/MModularJS.webp')"> de
    // tuto/_header.mjs et doc/_header.mjs) n'était JAMAIS vu ICI : cette
    // fonction tourne côté MASTER, AVANT l'inlining réel des partials (celui-ci
    // se fait DANS le worker, par le transpiler) — le dict transmis au worker
    // n'avait donc pas d'entrée pour ce logicalPath, et `resolveAsset()` (qui,
    // dans le worker, n'est qu'un lookup dans ce dict — aucun accès disque)
    // retombait sur `/MISSING_MJS_ASSET:X`, qui survivait jusqu'à
    // `resolveMagicAssets` (post-compile, cf. son commentaire) : ERREUR DE
    // BUILD. Le fix d'ordre des passes 4a-4d du transpiler (<@include> avant
    // µasset) règle le cas `transpile()` appelé DIRECT avec un `resolveAsset`
    // à accès disque immédiat (cf. tests/macros.test.ts) mais PAS le pipeline
    // réel de `mjs build` (worker pool) — d'où ce 2e correctif, complémentaire.
    // Réutilise `resolvePartial`/`includeTargets` du transpiler TELS QUELS (jamais
    // de logique de résolution dupliquée qui pourrait diverger) ; garde
    // anti-boucle par chemin absolu déjà visité (partial circulaire ou inclus
    // depuis plusieurs points).
    // Le même parcours relève aussi les images (µimage, `<@@img>`, réglages d'image des effets, cf. plus bas) : chaque partiel
    // est lu et masqué une seule fois par composant qui l'inclut ; ses propres `<@include>` se lisent dans l'arbre de son gabarit.
    const partialMuMatches = [...muMatches]
    const partialImportMatches = [...importMatches]
    // `µimage('chemin'[, largeur…])` : cf. la résolution des images plus bas
    const imageMatches = [...masked.matchAll(IMAGE_CALL_RE)]
    // `<@@img src="…">` littéral : MÊME file que
    // les µimage(...) ci-dessus (contenu + partials <@include>), lu dans l'arbre du fichier par scanImgTags (transpiler/img-tag.ts —
    // pas d'accès disque là-bas, tout ici), chaque section refermée où le compilateur la referme (dans la langue de script qu'il
    // reçoit, le Civet pour un partiel) : un exemple affiché dans <pre>/<code>, une section <script> ou <style>, un commentaire HTML,
    // une valeur d'attribut ou une chaîne d'expression n'est pas pris pour une balise. Un fichier dont les sections ne se lisent pas
    // (`</script>` orphelin…) n'a aucune balise à préparer : le transpileur le refuse, son refus cité à sa ligne reste l'erreur ; lu
    // comme le transpileur le lit, sans BOM, ses fins de ligne CR et CRLF changées en LF
    const sectionsRead = (text: string, lang: typeof scriptLang): boolean => {
      try {
        extractSections(text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'), { defaultScriptLang: lang })
        return true
      }
      catch {
        return false
      }
    }
    // une <@@img> d'un bloc <@head> n'est jamais préparée : le transpileur la refuse à sa ligne (l'en-tête du document ne s'affiche
    // jamais) et ce refus reste l'erreur ; préparée, son image était copiée pour rien, et un fichier absent arrêtait la construction sur
    // « fichier introuvable ». Blocs lus comme le compilateur les masque (sectionBounds), fins de ligne comme les lit le relevé ; un
    // <@head> écrit dans le repli d'un <@failed>, que le transpileur y refuse, lu dans l'arbre du repli comme il le lit (fallbackTags)
    const headsOf = (view: string, lang: typeof scriptLang): Array<[number, number]> => {
      if (!/<@(head|failed)/i.test(view)) return []
      return sectionBounds(view, lang).blocks.flatMap(([a, b]): Array<[number, number]> => /^<@head(?![\w-])/i.test(view.slice(a, a + 7)) ? [[a, b]] : tagsOf(readComponent(view.slice(a, b)).children, OUTSIDE_MARKUP).filter(t => nameOf(t) === '@head').map(t => [a + t.start, a + t.end]))
    }
    const outsideHead = (text: string, lang: typeof scriptLang): ImgTag[] => {
      const heads = headsOf(text.replace(/\r\n/g, ' \n').replace(/\r/g, '\n'), lang)
      return scanImgTags(text, lang).filter(tag => !heads.some(([a, b]) => a < tag.start && tag.start < b))
    }
    const imgTagMatches: ImgTag[] = sectionsRead(content, scriptLang) ? outsideHead(content, scriptLang) : []
    // chemins locaux écrits en clair dans un réglage d'image d'un effet (`*behind('photo.jpg')`) : résolus comme
    // `µimage('photo.jpg')`, avec les mêmes images — le transpileur récrit le littéral en cet appel (effect-images.ts) ;
    // un effet de l'appli qui règle un effet de la bibliothèque est lu avec les réglages de celui-ci ; chaque section lue, comme pour
    // les `<@@img>`, dans la langue de script que reçoit le transpileur (le Civet pour un partiel)
    const effectImages = (text: string, lang: typeof scriptLang): EffectImage[] => withProjectEffects(this.effectDefs, () => scanEffectImages(text, lang))
    const effectImageMatches: EffectImage[] = effectImages(content, scriptLang)
    if (baseDir) {
      const visited = new Set<string>()
      // les `<@include>` d'un fichier, lus dans l'arbre de son gabarit comme le transpileur les lit : jamais dans une valeur
      // d'attribut ni une chaîne d'expression ; un fichier dont les sections ne se lisent pas n'en a aucun (le transpileur le refuse) ;
      // chacun dit s'il est écrit dans un bloc <@head> (cf. outsideHead) : son partiel y est versé, et ses <@@img>, comme celles des
      // partiels qu'il inclut, y sont refusées par le transpileur, jamais préparées
      const includes = (text: string): Array<[string, boolean]> => {
        let html: string
        try {
          html = extractSections(text).html
        } catch {
          return []
        }
        const dialect = true
        const heads   = headsOf(html, 'civet')
        let body      = html
        for (const [a, b] of heads) body = body.slice(0, a) + body.slice(a, b).replace(/[^\n]/g, ' ') + body.slice(b)
        return [...includeTargets(body, dialect).map((target): [string, boolean] => [target, false]), ...heads.flatMap(([a, b]) => includeTargets(html.slice(a, b), dialect).map((target): [string, boolean] => [target, true]))]
      }
      const queue: Array<{ text: string; dir: string; head: boolean }> = [{ text: content, dir: baseDir, head: false }]
      while (queue.length > 0) {
        const { text, dir, head } = queue.shift()!
        for (const [target, inHead] of includes(text)) {
          const resolved = resolvePartial(target, dir, this.sourceDir)
          if (!resolved || visited.has(resolved.key)) continue
          visited.add(resolved.key)
          let partialContent: string
          try {
            partialContent = readFileSync(resolved.path, 'utf-8')
          } catch {
            continue
          }
          const maskedPartial = maskCodeBlocks(partialContent)
          for (const pm of maskedPartial.matchAll(ASSET_CALL_RE)) partialMuMatches.push(pm)
          // µimport('X')/mjsimport('X') LITTÉRAL DANS un partial
          // manquait ici (seul ASSET_CALL_RE était scanné) : le build à froid restait
          // vert (filet resolveMagicAssets, master, post-compile, accès disque réel),
          // mais `assetSources`/le dict restaient sans cette entrée → cache de host.mjs
          // JAMAIS invalidé quand la cible du µimport change (mjs dev/watch), staleness
          // silencieuse constatée en conditions réelles. Même regex SŒUR qu'en tête de
          // fonction (ligne ~827), appliquée ici au texte du partial.
          for (const pm of maskedPartial.matchAll(MU_IMPORT_CALL_RE)) partialMuMatches.push(pm)
          // Même chose pour la forme nue sans parenthèses
          for (const pm of maskedPartial.matchAll(MU_IMPORT_BARE_RE)) partialMuMatches.push(pm)
          for (const pm of extractImportMatches(partialContent)) partialImportMatches.push(pm)
          for (const pm of maskedPartial.matchAll(IMAGE_CALL_RE)) imageMatches.push(pm)
          if (!head && !inHead && sectionsRead(partialContent, 'civet')) imgTagMatches.push(...outsideHead(partialContent, 'civet'))
          effectImageMatches.push(...effectImages(partialContent, 'civet'))
          queue.push({ text: partialContent, dir: dirname(resolved.path), head: head || inHead })
        }
      }
    }

    // Filtre les URLs externes (https://...) qui ne sont pas des assets locaux.
    const localPaths: string[] = []
    for (const m of partialMuMatches) localPaths.push(m[1])
    for (const m of partialImportMatches) {
      const p = m[1]
      if (!/^https?:\/\//.test(p)) localPaths.push(p)
    }

    const dict: Record<string, string> = {}
    const unique = new Set(localPaths)
    await Promise.all(
      [...unique].map(async (logicalPath) => {
        dict[logicalPath] = await this.resolveOneAsset(logicalPath)
      })
    )
    // Chemins SOURCE des `µasset('…')`
    // LITTÉRAUX, remontés au parent pour être suivis comme DÉPENDANCES (hash de
    // cache + partialDependents), au même titre que les `@import` (ces derniers
    // déjà suivis séparément par _compileMjsInner). Sans ça, éditer un asset
    // (logo.png, ou un .civet référencé par µasset) en watch ne ré-invalidait
    // JAMAIS le .mjs parent → cache hit → ancien asset servi (voire un hashedPath
    // disparu après cleanupOldHashes → 404 silencieux). `resolve(sourceDir, …)`
    // pour matcher la clé du watcher (`resolve(changed)`) et des @import.
    // `partialMuMatches` (et non `muMatches` seul) : un asset référencé
    // UNIQUEMENT depuis un partial doit, lui aussi, invalider ses parents
    // quand il change (même raisonnement que le fix ci-dessus).
    const assetSources = [...new Set(partialMuMatches.map((m) => this.assetDep(m[1])))]

    // `µimage('chemin'[, largeur…])` : même mécanique de pré-résolution côté
    // MASTER (le worker n'a pas le disque, et il faut lire l'en-tête du fichier pour en
    // sortir les dimensions), mais la valeur résolue n'est pas une URL : c'est un OBJET
    // (`src`, `srcset`, `width`, `height`…). On indexe par le TEXTE EXACT de l'appel —
    // deux appels au même fichier avec des largeurs différentes sont deux entrées. Relevés (contenu + partials) par le
    // parcours des `<@include>` plus haut, avec les `<@@img>` et les réglages d'image des effets.
    const images: Record<string, string> = {}
    for (const m of imageMatches) {
      if (images[m[0]] !== undefined) continue
      const widths = (m[2] ?? '').split(',').map(s => s.trim()).filter(Boolean).map(Number)
      images[m[0]] = JSON.stringify(await this.resolveOneImage(m[1], widths))
      assetSources.push(this.assetDep(m[1]))
    }
    // … un fichier absent (ou hors du dossier source) fait échouer le build en nommant l'effet et le chemin
    for (const e of effectImageMatches) {
      // un réglage dont l'effet ne lit que l'adresse : l'image seule, sous empreinte (`µasset`), sans variante de largeur
      if (e.plain) {
        dict[e.path] ??= await this.resolveOneAsset(e.path)
        if (dict[e.path].startsWith('/MISSING_MJS_ASSET')) throw new Error(t('bundler.index.image-effect-not-found', { effect: e.effect, setting: e.setting, path: e.path, dirs: this.searchedDirs(e.path) }))
        assetSources.push(this.assetDep(e.path))
        continue
      }
      const call = imageCall(e.path)
      if (images[call] !== undefined) continue
      const resolved = await this.resolveOneImage(e.path)
      if (String(resolved.src).startsWith('/MISSING_MJS_ASSET')) throw new Error(t('bundler.index.image-effect-not-found', { effect: e.effect, setting: e.setting, path: e.path, dirs: this.searchedDirs(e.path) }))
      images[call] = JSON.stringify(resolved)
      assetSources.push(this.assetDep(e.path))
    }
    // même mécanique que la boucle µimage ci-dessus, mais la valeur résolue
    // est la BALISE RÉÉCRITE (texte), pas un objet JSON : `<@@img>` reste `<@@img>`, seuls
    // ses attributs se remplissent (cf. replaceMagicImages, transpiler/index.ts, qui fait
    // un split/join texte→texte générique — aucune modification n'y était nécessaire).
    for (const tag of imgTagMatches) {
      if (images[tag.text] !== undefined) continue
      if (!isResolvableSrc(tag.src)) continue   // dynamique/absolu/URL/absent : passe-plat
      const src     = tag.src
      const excerpt = Array.from(tag.text).slice(0, 80).join('').replace(/\n/g, ' ')
      // attribut écrit DEUX FOIS : la réécriture recopiait chaque
      // occurrence → deux `src` dans le HTML émis. Refus net, comme `accept` dupliqué
      // sur <@element> — jamais une sortie invalide en silence.
      for (const name of ['src', 'widths']) {
        if (tag.attrs.filter(a => a.name === name).length > 1) throw new Error(t('bundler.index.img-attribute-duplicate', { attribute: name, excerpt: excerpt }))
      }
      let widths: number[] = []
      if (tag.dynamicWidths !== null) throw new Error(t('bundler.index.img-widths-invalid', { value: tag.dynamicWidths, excerpt: excerpt }))
      if (tag.widthsRaw !== null) {
        const parsed = parseWidths(tag.widthsRaw)
        if (parsed === null) throw new Error(t('bundler.index.img-widths-invalid', { value: tag.widthsRaw, excerpt: excerpt }))
        widths = parsed
      }
      // confinement SOUS sourceDir (ou, à défaut, sous un dossier de assetDirs), le même que resolveOneAsset : sans
      // lui, un `../hors/x.png` qui EXISTE passait cette garde et n'était refusé qu'en
      // aval, par le filet générique dont le message ne nomme jamais la balise
      const found = this.locateAsset(src)
      if (!found) {
        throw new Error(t('bundler.index.img-src-not-found', { path: src, excerpt: excerpt, dirs: this.searchedDirs(src) }))
      }
      // Même confinement RÉEL que resolveOneAsset (le check LEXICAL
      // ci-dessus ne résout jamais un symlink) : un lien posé DANS sourceDir et pointant HORS
      // de sourceDir passait ce test (chemin textuel valide) puis sa cible réelle était copiée.
      const realAbs     = realpathSync(found.source)
      const realSrcRoot = realpathSync(found.root)
      if (realAbs !== realSrcRoot && !realAbs.startsWith(realSrcRoot + sep)) {
        throw new Error(t('bundler.index.img-src-symlink-outside-root', { path: src, target: realAbs, excerpt: excerpt, root: found.root === this.sourceDir ? undefined : 'assetDirs' }))
      }
      const resolvedRaw = await this.resolveOneImage(src, widths)
      const resolved    = {
        src:    String(resolvedRaw.src ?? ''),
        srcset: String(resolvedRaw.srcset ?? ''),
        sizes:  String(resolvedRaw.sizes ?? ''),
        width:  (resolvedRaw.width as number | null)  ?? null,
        height: (resolvedRaw.height as number | null) ?? null,
      }
      images[tag.text] = rewriteImgTag(tag, resolved)
      assetSources.push(this.assetDep(src))
    }

    return { dict, assetSources: [...new Set(assetSources)], images }
  }

  // --------------------------------------------------------------------------
  // mangleCache persistance.
  //
  // Sans persistance, chaque `new Bundler()` repart d'un cache vide → l'ordre
  // de mangle des `_mjs_*` peut différer entre 2 builds prod du même code
  // (selon l'ordre de découverte). Conséquence : 2 builds prod du MÊME source
  // produisent 2 bundles à hash MD5 différents → cache navigateur invalidé
  // gratuitement à chaque déploiement.
  //
  // Solution : sérialiser le mangleCache dans `<outputDir>/.mangle-cache.json`
  // après chaque compile et le recharger au start du suivant. Garantit des
  // builds reproductibles → bundles binairement identiques pour un code
  // identique → cache navigateur stable.
  //
  // Format simple : `{ "_mjs_intro": "a", "_mjs_outro": "b", ... }`.
  // --------------------------------------------------------------------------
  private get mangleCachePath(): string {
    return join(this.outputDir, '.mangle-cache.json')
  }

  private loadMangleCache(): Record<string, string | false> {
    try {
      if (!existsSync(this.mangleCachePath)) return {}
      const raw = readFileSync(this.mangleCachePath, 'utf-8')
      // dans le dossier des sources, un fichier de ce nom qui n'a pas la forme du cache est peut-être un fichier de l'auteur :
      // jamais lu, la construction le refuse (cf. authorOutputsReject)
      if (this.writesToSources() && !nameCache(raw)) return {}
      const parsed = JSON.parse(raw)
      // objet plat clé → texte|false ; le fichier est versionné : une fusion git peut y laisser deux propriétés vers le
      // même nom court (esbuild les confondrait en silence) ou une valeur qui n'est pas un texte (minification en échec).
      // Ces entrées sont écartées, les deux clés d'un nom partagé comprises, et seront recalculées
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const carriers = new Map<string, number>()
        for (const v of Object.values(parsed)) if (typeof v === 'string') carriers.set(v, (carriers.get(v) ?? 0) + 1)
        const kept: Record<string, string | false> = {}
        const discarded: string[] = []
        for (const [k, v] of Object.entries(parsed)) {
          if (v === false || (typeof v === 'string' && v !== '' && carriers.get(v) === 1)) kept[k] = v
          else discarded.push(k)
        }
        if (discarded.length > 0) {
          this.mangleGeneration++
          this.buildWarn(t('bundler.index.mangle-cache-discarded', { file: '.mangle-cache.json', keys: discarded.join(', ') }))
        }
        return kept
      }
    } catch {
      // Cache corrompu / mal formé → on repart à zéro (perte de stabilité
      // sur ce build, mais le suivant écrira un nouveau cache propre).
    }
    return {}
  }

  private saveMangleCache(): void {
    if (Object.keys(this.mangleCache).length === 0) return
    try {
      if (!existsSync(this.outputDir)) mkdirSync(this.outputDir, { recursive: true })
      // Trie les clés pour stabilité du fichier (diff git lisible).
      const sorted: Record<string, string | false> = {}
      for (const k of Object.keys(this.mangleCache).sort()) {
        sorted[k] = this.mangleCache[k]
      }
      // FAILLE — `writeFileSync` DIRECT
      // sur le chemin final pouvait être DÉCHIRÉ par 2 builds concurrents (build
      // pendant dev, CI parallèle) : fichier partiel → `JSON.parse` raté au
      // prochain load → cache vidé → mangle instable. Écriture ATOMIQUE
      // (temp + rename). `writeFileAtomic` ne convient PAS ici (il skippe si la
      // cible existe — or le cache CHANGE à chaque build) : writeFileAtomicAlways.
      outputs.writeFileAtomicAlways(this.mangleCachePath, JSON.stringify(sorted, null, 2))
      outputs.DeliveredFiles.note(this.outputDir, this.mangleCachePath)
    } catch {
      // Échec d'écriture (disque plein, permissions) → silencieux. Le build
      // a réussi, on perd juste la stabilité pour le prochain run.
    }
  }

  // --------------------------------------------------------------------------
  // compile() : cycle complet
  // --------------------------------------------------------------------------
  // --------------------------------------------------------------------------
  // CACHE SUR DISQUE (`mjs build --cache`) : `this.cache`, les fichiers publiés, les dépendances inverses et la signature des classes
  // survivent au processus. Clé globale = ce qu'aucune empreinte de fichier ne suit : le framework (ses fichiers), node, les
  // compilateurs tiers, mjs.config.json entier, les options de la construction (environnement, minification, modes, préfixe
  // d'adresse, cartes), le cache des noms courts quand il sert ; une clé = un fichier `<clé>.json`. Les fichiers d'une unité (son .js,
  // sa carte, ses fichiers publiés) sont gardés sous `files/`, nommés par leur contenu : un dossier de sortie neuf les reprend sans
  // rien recompiler. Une entrée reprise passe la même validation qu'en `mjs dev` (empreinte en phase A, chemins embarqués en phase C)
  // --------------------------------------------------------------------------
  private diskCacheParts(): DiskCacheParts {
    const sha    = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')
    const here   = dirname(fileURLToPath(import.meta.url))
    // depuis ses sources (`src/bundler/`), tout `src/` ; publié, `dist/`, le cœur et les modules cœur restant sous `src/`
    const code   = basename(here) === 'bundler' ? dirname(here) : here
    const config = join(this.projectDir, 'mjs.config.json')
    const names  = this.diskCacheKeyFollowsNames() && existsSync(this.mangleCachePath) ? sha(readFileSync(this.mangleCachePath)) : ''
    return {
      config:    existsSync(config) ? sha(readFileSync(config)) : '',
      framework: frameworkPrint([code, this.runtimeDir, this.coreModulesDir, this.hologramImagesDir]),
      settings:  sha(JSON.stringify({ options: this.diskCacheOptions, server: this.rendersOnServer(), env: this.envMode, minify: this.minifyMode, js: this.jsMode, css: this.cssMode, url: this.urlPrefix, src: this.sourceDir, map: this.shouldEmitSourceMap(), colors: this.colorsEnabled, names })),
    }
  }

  // la clé du cache sur disque suit `.mangle-cache.json` quand il sert, hors production ; en production, non : chaque fichier repris y
  // est vérifié à sa place (cf. flushPendingMinifyTasks)
  private diskCacheKeyFollowsNames(): boolean {
    return !this.isProd() && this.shouldMinify()
  }

  private diskCacheKey(parts: DiskCacheParts): string {
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)
  }

  // état d'une dépendance que les empreintes de contenu ne suivent pas toutes : le contenu d'un fichier (celui d'un motif de µasset n'entre
  // pas dans l'empreinte de l'unité qui l'écrit), la liste d'un dossier (motif de µasset), et lesquels de ses jumeaux existent sous les
  // dossiers d'images (cf. assetTwins) — la surveillance de `mjs dev` les suit par ses événements
  private depStatesRead = new Map<string, string>()

  // état d'une dépendance tel que la construction l'a trouvé : au chargement du cache, puis à l'inscription d'un parent (cf.
  // updatePartialDependents, notePatternDeps), et c'est lui que le cache écrit (cf. saveDiskCache) — une dépendance éditée pendant la
  // construction, après sa lecture, garde l'état lu, et la construction suivante voit qu'elle a changé et recompile ses dépendants
  private depStateRead(dep: string): string {
    let state = this.depStatesRead.get(dep)
    if (state === undefined) {
      state = this.depState(dep)
      this.depStatesRead.set(dep, state)
    }
    return state
  }

  private depState(dep: string): string {
    const hash = createHash('sha256')
    for (const twin of this.assetTwins(dep)) hash.update(existsSync(twin) ? '1' : '0')
    try {
      if (statSync(dep).isDirectory()) hash.update((readdirSync(dep, { recursive: true }) as string[]).sort().join('\0'))
      else hash.update(this.depDigest(dep))  // son empreinte, reprise du cache sur disque aux mêmes date et taille (cf. depDigest)
    }
    catch { /* absente : ses jumeaux le disent */ }
    return hash.digest('hex').slice(0, 16)
  }

  // noms que l'unité possède dans le dossier de sortie : son .js et sa carte (hors `js: 'bundle'`, où son code vit dans l'entrée), les
  // fichiers publiés de ses µasset écrits (dépendances suivies), et ceux de ses motifs : les fichiers sous le dossier d'un motif, liés à
  // l'unité par les dépendances inverses (cf. notePatternDeps)
  private ownedNames(file: string, entry: CacheEntry): string[] {
    const names: string[] = []
    if (entry.code === undefined) {
      const js = basename(entry.hashedPath)
      names.push(js)
      if (existsSync(join(this.outputDir, `${js}.map`)) || existsSync(join(this.diskCacheDir, 'files', `${js}.map`))) names.push(`${js}.map`)
    }
    const linked  = [...this.partialDependents].filter(([, parents]) => parents.has(file)).map(([dep]) => dep)
    const sources = new Set([...entry.importedModules ?? [], ...linked.filter(dep => linked.some(dir => dep.startsWith(dir + sep)))])
    for (const dep of sources) {
      const published = this.publishedAssets.get(dep)
      if (published) names.push(published.name, ...published.variants)
    }
    return names
  }

  // unité reprise du cache sur disque : chacun de ses fichiers absent du dossier de sortie (dossier neuf) y est recopié depuis `files/`,
  // et inscrit comme au chemin froid — le registre des sorties et la purge le connaissent (une carte suit son .js)
  private restoreOwned(file: string, entry: CacheEntry): void {
    if (this.diskCacheDir === '') return
    for (const name of this.ownedNames(file, entry)) {
      const target = join(this.outputDir, name)
      const kept   = join(this.diskCacheDir, 'files', name)
      if (!name.endsWith('.map')) this.emittedThisCompile.add(name)
      // repris du cache : livré, déjà en place ou recopié (cf. DeliveredFiles)
      outputs.DeliveredFiles.note(this.outputDir, target)
      if (!this.restoreWanted(name, target, kept, entry)) continue
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(kept, target)
    }
    // classe : son module côté serveur (nom fixe) remis depuis la copie gardée quand il manque ou que son contenu n'a pas l'empreinte
    // de l'entrée (construit ailleurs, d'une autre version de la classe)
    if (entry.nodeClass === undefined || !isClassFile(file)) return
    const target = this.nodeClassPath(file)
    const kept   = join(this.diskCacheDir, 'files', this.keptNodeClassName(file, entry.nodeClass))
    outputs.DeliveredFiles.note(this.outputDir, target)
    // noté au registre des sorties, remis ou déjà le bon
    this.noteNodeClass(file)
    if (!existsSync(kept) || (existsSync(target) && contentDigest(readFileSync(target)) === entry.nodeClass)) return
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(kept, target)
  }

  // fichier gardé sous `files/` à recopier dans le dossier de sortie : absent de celui-ci, ou d'une autre taille. Un nom qui porte
  // l'empreinte de son contenu n'est jamais relu : un fichier abîmé à la main sous le même nom et de même taille reste en place
  // (`--cache=verify` le voit). La carte porte le nom de son .js, pas de son contenu : à même taille, la carte en place se compare à
  // l'empreinte gardée dans l'entrée (cf. CacheEntry.mapDigest), sans relire `files/` ; une entrée sans empreinte compare les deux. Ni
  // copie gardée ni fichier en place (élagué par une autre construction après la confirmation) : une erreur, jamais une sortie qui
  // cite un fichier absent
  private restoreWanted(name: string, target: string, kept: string, entry: CacheEntry): boolean {
    const keptSize = statSync(kept, { throwIfNoEntry: false })?.size
    const size     = statSync(target, { throwIfNoEntry: false })?.size
    if (keptSize === undefined && size === undefined) throw new Error(t('bundler.index.cache-file-vanished', { file: name }))
    if (keptSize === undefined) return false
    if (size !== keptSize) return true
    if (!name.endsWith('.map')) return false
    if (entry.mapDigest === undefined) return !readFileSync(target).equals(readFileSync(kept))
    return contentDigest(readFileSync(target)) !== entry.mapDigest
  }

  // classe : son module côté serveur gardé sous `files/` au nom de son empreinte, copié du dossier de sortie s'il n'y est pas encore et
  // que le fichier en place porte bien cette empreinte ; rend son nom gardé, ou null (l'entrée n'est alors pas gardée)
  private keepNodeClass(file: string, entry: CacheEntry, filesDir: string): string | null {
    if (entry.nodeClass === undefined) return null
    const name = this.keptNodeClassName(file, entry.nodeClass)
    const kept = join(filesDir, name)
    if (existsSync(kept)) return name
    const output = this.nodeClassPath(file)
    const data   = existsSync(output) ? readFileSync(output) : null
    if (data === null || contentDigest(data) !== entry.nodeClass) return null
    mkdirSync(dirname(kept), { recursive: true })
    outputs.writeFileAtomicAlways(kept, data)
    return name
  }

  // repris une fois par instance, sous la même clé seulement : jamais sans dossier node_modules au projet (rien n'est créé), ni après un
  // retrait de nom court dans ce processus ; en production, chaque fichier repris est encore vérifié à sa place dans la suite des
  // minifications (cf. flushPendingMinifyTasks). Une dépendance que les empreintes ne
  // suivent pas (cf. depState) et qui a changé depuis l'écriture écarte les unités qui en dépendent, de proche en proche, comme la
  // surveillance de `mjs dev`
  private loadDiskCache(): void {
    this.diskCacheLoaded = true
    const modules = join(this.projectDir, 'node_modules')
    if (!existsSync(modules)) { this.diskCacheSkip = 'node-modules'; return }
    this.diskCacheDir    = join(modules, '.cache', 'mjs', 'build')
    this.diskMangleStart = existsSync(this.mangleCachePath) ? readFileSync(this.mangleCachePath) : null
    this.diskRegistryStart = existsSync(this.outputsRegistryPath()) ? readFileSync(this.outputsRegistryPath(), 'utf-8') : null
    const parts = this.diskCacheParts()
    const path  = join(this.diskCacheDir, `${this.diskCacheKey(parts)}.json`)
    // `cache: 'rebuild'` : le cache n'est pas lu, tout est recompilé, et le tour le réécrit sous cette clé (cf. saveDiskCache)
    if (this.diskCacheRebuild || !existsSync(path) || this.mangleGeneration !== 0) {
      this.diskCacheSkip = this.diskCacheRebuild ? 'rebuild' : this.diskCacheMissReason(parts)
      return
    }
    try {
      // date de l'écriture du cache, relevée avant sa lecture : ce qu'il garde d'un fichier ne sert que pour une date du fichier antérieure
      const written = statSync(path, { bigint: true }).mtimeNs
      const text    = readFileSync(path, 'utf-8')
      const saved: DiskCacheFile = decodeDiskCache(text)
      if (saved.version !== DISK_CACHE_VERSION) throw new Error(`version ${saved.version}`)
      this.diskCacheRead = { key: basename(path), text }
      this.diskTrail = new Map(saved.trail ?? [])
      // lectures rapides de la construction qui a écrit le cache (cf. scanSource)
      for (const [key, mtimeNs, size, value] of saved.scans ?? []) this.diskScans.set(key, { mtimeNs: BigInt(mtimeNs), size: BigInt(size), value, before: written })
      // empreintes des dépendances de cette construction (cf. depDigest)
      for (const [dep, mtimeNs, size, digest] of saved.digests ?? []) this.diskDigests.set(dep, { mtimeNs: BigInt(mtimeNs), size: BigInt(size), digest: Buffer.from(digest, 'hex'), before: written })
      for (const [file, entry] of saved.entries) {
        // toujours un hit d'un tour antérieur (cf. cacheHitsThisCompile) ; noms courts réalignés sur la génération de ce processus
        entry.gen       = -1
        entry.mangleGen = entry.mangleGen === saved.mangleGen ? this.mangleGeneration : -1
        this.cache.set(file, entry)
      }
      for (const [source, published] of saved.published) if (!this.publishedAssets.has(source)) this.publishedAssets.set(source, published)
      for (const [dep, , parents] of saved.dependents) {
        const set = this.partialDependents.get(dep) ?? new Set<string>()
        for (const parent of parents) set.add(parent)
        this.partialDependents.set(dep, set)
      }
      // signature des classes globales d'alors : une classe changée depuis vide le cache (cf. compileClassFiles)
      this.classesSig = saved.classesSig
      const stale = saved.dependents.filter(([dep, state]) => this.depStateRead(dep) !== state).map(([dep]) => dep)
      const seen  = new Set<string>()
      while (stale.length > 0) {
        for (const parent of this.partialDependents.get(stale.pop()!) ?? []) {
          if (seen.has(parent)) continue
          seen.add(parent)
          this.cache.delete(parent)
          stale.push(parent)
        }
      }
    }
    catch {
      // fichier illisible : rien n'en est gardé (premier compile() de l'instance, tout était vide)
      this.cache             = new Map()
      this.publishedAssets   = new Map()
      this.partialDependents = new Map()
      this.classesSig        = ''
      this.diskTrail         = new Map()
      this.diskScans         = new Map()
      this.diskDigests       = new Map()
      this.diskCacheRead     = null
      this.diskCacheSkip     = 'unreadable'
    }
  }

  // pourquoi la clé de ce tour n'a pas de fichier : rien d'écrit encore, ou ce qui a changé depuis le dernier cache écrit
  private diskCacheMissReason(parts: DiskCacheParts): DiskCacheSkip {
    try {
      const last = JSON.parse(readFileSync(join(this.diskCacheDir, this.diskCacheTrace()), 'utf-8')) as DiskCacheParts
      if (last.config !== parts.config) return 'config'
      if (last.framework !== parts.framework) return 'framework'
      return 'settings'
    }
    catch {
      return 'first'
    }
  }

  // écrit à la fin de chaque tour, en échec compris (cf. compile(), qui dit quand il ne l'est pas) : les entrées dont chaque fichier est
  // gardé sous `files/`, puis le fichier de la clé et la trace du dernier passage (raison d'un cache écarté), chacun par un fichier
  // temporaire renommé. Le fichier de la clé n'est réécrit que si son texte change depuis sa lecture ; sinon seule sa date avance, que
  // l'élagage lit (cf. pruneDiskCache)
  private saveDiskCache(failed = false): void {
    try {
      const filesDir = join(this.diskCacheDir, 'files')
      const entries: [string, CacheEntry][] = []
      mkdirSync(filesDir, { recursive: true })
      const names = new Set<string>()
      for (const [file, entry] of this.cache) {
        if (!existsSync(file)) continue
        let complete = true
        const owned  = this.ownedNames(file, entry)
        for (const name of owned) {
          const kept   = join(filesDir, name)
          const output = join(this.outputDir, name)
          // unité compilée ce tour-ci : ses fichiers remplacent la copie gardée (une carte change sous un .js identique)
          if (existsSync(kept) && (entry.gen !== this.compileGeneration || !existsSync(output))) continue
          if (!existsSync(output)) { complete = false; continue }
          mkdirSync(dirname(kept), { recursive: true })
          const data = readFileSync(output)
          // la carte suit le nom de son .js : son empreinte, gardée dans l'entrée, la compare à une reprise (cf. restoreWanted)
          if (name.endsWith('.map')) entry.mapDigest = contentDigest(data)
          outputs.writeFileAtomicAlways(kept, data)
        }
        if (!complete) continue
        // classe : sans son module côté serveur gardé, l'entrée ne l'est pas (cf. keepNodeClass)
        const nodeKept = isClassFile(file) ? this.keepNodeClass(file, entry, filesDir) : null
        if (isClassFile(file) && nodeKept === null) continue
        // le tour d'une entrée n'est pas gardé : à la lecture, toute entrée est un hit d'un tour antérieur (cf. loadDiskCache) ; une
        // entrée compilée ce tour-ci s'écrit comme la même reprise au tour suivant
        entries.push([file, entry.gen === -1 ? entry : { ...entry, gen: -1 }])
        for (const name of owned) names.add(name)
        if (nodeKept !== null) names.add(nodeKept)
      }
      const parts      = this.diskCacheParts()
      const key        = `${this.diskCacheKey(parts)}.json`
      const dependents = [...this.partialDependents].map(([dep, parents]) => [dep, this.depStateRead(dep), [...parents]])
      const kept       = new Set(entries.map(([file]) => file))
      const trail      = [...this.mangleTrail].filter(([file]) => kept.has(file))
      // lectures rapides de ce tour, dans l'ordre des clés : un tour sans changement écrit le même texte (cf. scanSource) ; un tour en échec
      // écrit celles du cache qu'il a lu, et le laisse tel qu'avant le tour, sauf celles qu'il ne pouvait pas servir (date qui ne précède pas son écriture) :
      // le tour en échec en avance la date, elles passeraient pour sûres
      const scans      = [...(failed ? [...this.diskScans].filter(([, d]) => d.before === undefined || d.mtimeNs < d.before) : this.sourceScans)].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, s]) => [key, String(s.mtimeNs), Number(s.size), s.value])
      // empreintes des dépendances de ce tour, par chemin (cf. depDigest) ; celles du cache lu pour un tour en échec
      const digests    = [...(failed ? [...this.diskDigests].filter(([, d]) => d.before === undefined || d.mtimeNs < d.before) : this.depDigestCache)].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([dep, d]) => [dep, String(d.mtimeNs), Number(d.size), d.digest.toString('hex')])
      const saved      = { version: DISK_CACHE_VERSION, mangleGen: this.mangleGeneration, classesSig: this.classesSig, entries, published: [...this.publishedAssets], dependents, names: [...names], trail, scans, digests }
      const text       = encodeDiskCache(saved)
      const path       = join(this.diskCacheDir, key)
      // texte identique à celui lu (ou écrit) sous cette clé : seule la date du fichier avance, l'élagage garde les clés servies le plus
      // récemment ; sinon un temporaire renommé, jamais un fichier à moitié écrit sous son vrai nom
      if (this.diskCacheRead?.key === key && this.diskCacheRead.text === text && existsSync(path)) {
        const now = new Date()
        // date refusée (fichier d'un autre utilisateur) : réécrit comme un fichier changé
        try { utimesSync(path, now, now) }
        catch { outputs.writeFileAtomicAlways(path, text) }
      }
      else outputs.writeFileAtomicAlways(path, text)
      this.diskCacheRead = { key, text }
      outputs.writeFileAtomicAlways(join(this.diskCacheDir, this.diskCacheTrace()), JSON.stringify(parts))
      this.pruneDiskCache(key, names)
    }
    catch (e: any) {
      this.buildWarn(t('bundler.index.cache-not-written', { reason: e?.message ?? String(e) }))
    }
  }

  // reprise confirmée en phase C sous le cache sur disque : son .js est dans le dossier de sortie ou gardé sous `files/` — une autre
  // construction lancée en même temps a pu élaguer le cache depuis la phase A ; un autre de ses fichiers disparu à son tour est vu à
  // la recopie (cf. restoreWanted). Hors cache sur disque, ou en `js: 'bundle'` (son code est dans l'entrée) : rien à relire
  private keptStillThere(entry: CacheEntry): boolean {
    if (this.diskCacheDir === '' || entry.code !== undefined) return true
    const js = basename(entry.hashedPath)
    return existsSync(join(this.outputDir, js)) || existsSync(join(this.diskCacheDir, 'files', js))
  }

  // garde de fin de `mjs build` (cf. citedMissing) : des fichiers que la sortie cite manquent. Les entrées de la clé de ce tour dont le
  // fichier porte l'un de ces noms (le module qui cite, le fichier absent) en sont retirées : la construction suivante les recompile.
  // Rend vrai si la clé en gardait
  forgetDiskCacheUnits(names: string[]): boolean {
    if (this.diskCacheRead === null) return false
    const path = join(this.diskCacheDir, this.diskCacheRead.key)
    try {
      const saved: DiskCacheFile = decodeDiskCache(readFileSync(path, 'utf-8'))
      const drop  = new Set(names.map(name => basename(name)))
      const gone  = new Set(saved.entries.filter(([, entry]) => drop.has(basename(entry.hashedPath))).map(([file]) => file))
      if (gone.size === 0) return false
      saved.entries = saved.entries.filter(([file]) => !gone.has(file))
      saved.trail   = (saved.trail ?? []).filter(([file]) => !gone.has(file))
      const text    = encodeDiskCache(saved)
      outputs.writeFileAtomicAlways(path, text)
      this.diskCacheRead = { key: this.diskCacheRead.key, text }
      return true
    }
    catch (e: any) {
      this.buildWarn(t('bundler.index.cache-not-written', { reason: e?.message ?? String(e) }))
      return false
    }
  }

  // trace du dernier passage (raison d'un cache écarté) : à part pour la construction d'un moteur de rendu (prérendu), dont les options
  // diffèrent toujours de celles de la construction qui la précède
  private diskCacheTrace(): string {
    return this.serverRender ? 'last-render.json' : 'last.json'
  }

  // élagage, après l'écriture d'une clé : restent les DISK_CACHE_KEYS clés servies le plus récemment (le fichier d'une clé est réécrit, ou
  // sa date avancée, à chaque tour sans erreur qui la sert), et `files/` ne garde que les noms qu'elles citent. Une clé illisible, ou sans la liste de ses
  // noms, part avec les plus anciennes
  private pruneDiskCache(current: string, names: Set<string>): void {
    const others = readdirSync(this.diskCacheDir).filter(f => DISK_CACHE_KEY.test(f) && f !== current)
    const dated  = others.map(f => ({ f, at: statSync(join(this.diskCacheDir, f)).mtimeMs })).sort((a, b) => b.at - a.at)
    const cited  = new Set(names)
    for (const [rank, { f }] of dated.entries()) {
      const path = join(this.diskCacheDir, f)
      let kept   = rank < DISK_CACHE_KEYS - 1
      if (kept) {
        try {
          const other = JSON.parse(readFileSync(path, 'utf-8')) as { names?: unknown }
          if (Array.isArray(other.names)) for (const name of other.names) cited.add(String(name))
          else kept = false
        }
        catch { kept = false }
      }
      if (!kept) rmSync(path, { force: true })
    }
    const filesDir = join(this.diskCacheDir, 'files')
    for (const rel of readdirSync(filesDir, { recursive: true }) as string[]) {
      const path = join(filesDir, rel)
      if (!cited.has(rel.split(sep).join('/')) && statSync(path).isFile()) rmSync(path, { force: true })
    }
  }

  // `mjs build --cache=verify` : après la construction servie par le cache, une construction complète sans le cache, dans un dossier à
  // part sous celui du cache (retiré ensuite), qui garde la disposition de la sortie et du manifeste sous leur dossier commun ; chacun de
  // ses fichiers est comparé à l'octet à celui de la construction servie (sortie, manifeste, registre des sorties). Un écart : le cache est
  // jeté, et la construction complète est refaite sur place (`rebuilt`, dont le prérendu et la purge partent ensuite, comme après
  // `mjs build` ; `rebuiltStats`, son résultat, sert au prérendu). Aucun cache en usage (pas de node_modules) : null
  async verifyDiskCache(): Promise<{ ok: boolean, line: string, gaps: string[], errors: Error[], rebuilt?: Bundler, rebuiltStats?: CompileStats } | null> {
    if (this.diskCacheDir === '') return null
    let common = this.outputDir
    while (!pathInDir(dirname(this.manifestPath), common) && dirname(common) !== common) common = dirname(common)
    const apart = join(this.diskCacheDir, `verifier-${process.pid}`)
    // la construction complète part du même `.mangle-cache.json` que celle qu'elle vérifie (sur place, celui de la construction d'avant)
    if (this.diskMangleStart !== null) {
      const start = join(apart, relative(common, this.outputDir), '.mangle-cache.json')
      mkdirSync(dirname(start), { recursive: true })
      writeFileSync(start, this.diskMangleStart)
    }
    const full  = new Bundler({ ...this.diskCacheOpts, cache: false, outputDir: join(apart, relative(common, this.outputDir)), manifestPath: join(apart, relative(common, this.manifestPath)), urlPrefix: this.urlPrefix })
    // ses modules de script au fil principal, comme ceux de la construction refaite plus bas (cf. compileScriptModuleCold)
    full.inlineScriptModules = true
    let ok = false
    try {
      const stats = await full.compile()
      if (stats.errors.length > 0) return { ok, line: t('bundler.index.cache-dropped-failed', { count: stats.errors.length }), gaps: [], errors: stats.errors }
      const made = (readdirSync(apart, { recursive: true }) as string[]).filter(rel => statSync(join(apart, rel)).isFile()).sort()
      const gaps: string[] = []
      for (const rel of made) {
        const real = join(common, rel)
        // l'index des images absent de la construction servie (retiré, ou jamais écrit quand toutes ses images viennent du cache) n'est
        // pas un écart : il ne sert qu'à reprendre des variantes, et celles-ci sont comparées à l'octet
        if (!existsSync(real) && real === this.imageIndexPath()) continue
        if (!existsSync(real)) gaps.push(t('bundler.index.cache-mismatch-missing', { file: relative(this.projectDir, real) }))
        else if (real === this.outputsRegistryPath() ? !registryCovers(readFileSync(real, 'utf-8'), readFileSync(join(apart, rel), 'utf-8'), this.diskRegistryStart) : real === this.imageIndexPath() ? !imageIndexAgrees(readFileSync(real, 'utf-8'), readFileSync(join(apart, rel), 'utf-8')) : !readFileSync(real).equals(readFileSync(join(apart, rel)))) gaps.push(relative(this.projectDir, real))
      }
      ok = gaps.length === 0
      if (ok) return { ok, line: t('bundler.index.cache-checked', { count: made.length }), gaps, errors: [] }
      // les fichiers de la construction complète prennent leur place (un fichier à empreinte déjà présent n'est jamais réécrit), sauf le
      // registre des sorties, qui consigne aussi ce que la construction servie a écrit ; puis elle est refaite sur place, partie du
      // `.mangle-cache.json` d'avant la construction servie : la purge qui suit retire les fichiers en trop, comme les anciens
      for (const rel of made) {
        if (join(common, rel) === this.outputsRegistryPath()) continue
        mkdirSync(dirname(join(common, rel)), { recursive: true })
        copyFileSync(join(apart, rel), join(common, rel))
      }
      // le cache des noms courts revient à celui d'avant la construction servie : la construction refaite le réécrit
      outputs.DeliveredFiles.drop(this.mangleCachePath)
      if (this.diskMangleStart !== null) writeFileSync(this.mangleCachePath, this.diskMangleStart)
      else rmSync(this.mangleCachePath, { force: true })
      const rebuilt = new Bundler({ ...this.diskCacheOpts, cache: false, outputDir: this.outputDir, manifestPath: this.manifestPath, urlPrefix: this.urlPrefix })
      rebuilt.inlineScriptModules = true
      const again   = await rebuilt.compile()
      return { ok, line: t('bundler.index.cache-dropped', { count: gaps.length }), gaps, errors: again.errors, rebuilt, rebuiltStats: again }
    }
    finally {
      await full.close()
      rmSync(ok ? apart : this.diskCacheDir, { recursive: true, force: true })
    }
  }

  // ligne de bilan d'un tour sous `cache: true` : unités reprises et recompilées, ou la raison d'un cache écarté (l'absence de
  // node_modules vaut pour chaque tour de l'instance, les autres raisons pour le premier seulement)
  private diskCacheReport(): string {
    const skip = this.diskCacheSkip
    if (skip !== 'node-modules') this.diskCacheSkip = null
    if (skip !== null) return t('bundler.index.cache-discarded', { reason: t(DISK_CACHE_SKIPS[skip]), count: this.diskCounts.cold })
    return t('bundler.index.cache-summary', { resumed: this.diskCounts.served, recompiled: this.diskCounts.cold })
  }

  async compile(): Promise<CompileStats> {
    // une construction : chaque module de script s'y compile une fois, chaque erreur s'y cite une fois ; sa mémoire lui
    // appartient (cf. BuildRun), deux compile() simultanés sur le même Bundler ne se la partagent pas ; les lignes de module encore
    // gardées s'écrivent avant qu'elle ne rende la main, même arrêtée avant l'étape des modules (cf. printHeldLines)
    const run: BuildRun = { moduleCompiles: new Map(), doneComponents: new Map(), citedErrors: new Map(), walks: new Map(), texts: new Map(), heldLines: new Map() }
    try {
      return await this.buildRunStorage.run(run, () => this.compileBuild())
    }
    finally {
      this.printHeldLines(run)
    }
  }

  private async compileBuild(): Promise<CompileStats> {
    const errors: Error[] = []
    const warnings: string[] = []
    let written = 0
    const start = Date.now()
    // référence de fraîcheur pour depDigest (cf. son bandeau) : figée UNE fois ici, jamais
    // recalculée pendant le tour — un fichier édité avant CET instant reste fiable pour
    // toute la durée du compile(), aussi longue soit-elle.
    this.compileStartMs = start
    // cache sur disque (`cache: true`) : compteurs du tour, puis reprise une fois par instance, avant toute lecture du cache
    this.diskCounts  = { cold: 0, served: 0 }
    this.mangleTrail = new Map()
    // l'état des dépendances se note à chaque tour (cf. depStateRead)
    this.depStatesRead = new Map()
    // empreintes des dépendances du tour (cf. depDigest), lectures rapides et empreintes gardées par le cache sur disque, servies au seul tour qui le lit (cf.
    // loadDiskCache) : remises à zéro avant sa reprise, qui lit l'état des dépendances
    this.depDigestCache = new Map()
    this.diskScans      = new Map()
    this.diskDigests    = new Map()
    if (this.diskCacheWanted && !this.diskCacheLoaded) this.loadDiskCache()
    this.lintPrintedByTranspiles = 0
    this.derivedClasses = new Map()
    // assetDirs : les doublons d'image se redisent à chaque tour, pour les composants qui recompilent
    this.pendingAssetWarnings = []
    this.assetShadowsSeen     = new Set()
    // Reset à chaque compile pour détecter les collisions sur ce run, sans
    // garder l'état d'un build précédent (cas du watcher).
    this.manifestSources = new Map()
    this.manifestKinds = new Map()
    this.poisonedAliasSources = new Map()
    // depDigest — la mémoïsation ne vit QUE le temps d'un tour de compilation : un partial
    // partagé par 30 composants est relu 1 fois au lieu de 30, mais AUCUNE décision de
    // fraîcheur ne franchit la frontière du tour. Sans ce reset, un fichier réécrit avec
    // la même taille ET la même mtime nanoseconde (rsync --times, restauration d'archive,
    // touch reposé) resservirait un contenu périmé — même bug déjà rencontré une fois,
    // reproduit pour de vrai.
    // (remise à zéro au début du tour, avant la reprise du cache sur disque, cf. plus haut)
    // lectures rapides des sources (cf. scanSource) : celles du tour d'avant restent consultables,
    // seules celles servies CE tour-ci passent au suivant
    this.sourceScansPrev = this.sourceScans
    this.sourceScans     = new Map()
    // idem pour la liste mémoïsée de outputDir (cf. son bandeau) : un compile() qui commence
    // ne doit jamais partir sur l'instantané du tour précédent.
    this.outputDirListingCache = null
    this.registryFilesCache    = null
    // `cache` et `partialDependents`, EUX, survivent d'un compile() à l'autre PAR CONSTRUCTION
    // (c'est tout l'intérêt du cache incrémental d'une session `mjs dev`/`watch()` — UNE SEULE
    // instance de Bundler tourne toute la session, contrairement à `mjs build` qui repart d'un
    // process neuf à chaque fois) : sans purge, l'entrée d'un fichier renommé ou supprimé y
    // restait POUR TOUJOURS — une fuite qui grossit à chaque renommage/suppression sur une
    // session longue. Un simple stat() par entrée existante, négligeable devant le reste d'un
    // compile().
    for (const key of this.cache.keys()) {
      if (!existsSync(key)) this.cache.delete(key)
    }
    for (const [partial, parents] of this.partialDependents) {
      if (!existsSync(partial)) { this.partialDependents.delete(partial); continue }
      for (const parent of parents) {
        if (!existsSync(parent)) parents.delete(parent)
      }
      if (parents.size === 0) this.partialDependents.delete(partial)
    }
    // Reset AVANT l'étape 1 (runtime), pas au rythme de
    // `this.manifest` (repartait plus bas, ligne ~1040, APRÈS l'appel à
    // bundleRuntime()) : writeHashed('mjs_core', …) appelé PAR bundleRuntime
    // marquait déjà `mjs_core-<hash>.js` dans emittedThisCompile AVANT que ce
    // reset tardif ne l'efface aussitôt — le runtime disparaissait donc du
    // tableau des tailles sur CHAQUE build (pas seulement en cas d'échec),
    // repéré (build sain à 2 composants : mjs_core absent du
    // tableau malgré 752 916 octets écrits sur disque, written=4 vs sizes
    // n'en comptant que 2).
    this.emittedThisCompile = new Set()
    this.cachedAssetNames   = new Set()
    this.pendingLayoutWrites = []
    this.layoutStylesWritten = new Map()
    this.nodeClassesWritten  = new Set()
    this.authorRefusals     = new Map()
    this.i18nWritten        = new Map()
    this.frameworkAssets    = new Map()
    // un fichier source supprimé ou renommé ne protège plus son ancien nom publié (cf. publishedAssets), sauf si une unité
    // en cache le cite encore : renommé puis remis, il est sur le disque et l'unité, servie du cache, ne le republie pas
    const missing = [...this.publishedAssets.keys()].filter(source => !existsSync(source))
    if (missing.length > 0) {
      const cited = new Set<string>()
      for (const entry of this.cache.values()) for (const dep of entry.importedModules ?? []) cited.add(dep)
      for (const source of missing) if (!cited.has(source)) this.publishedAssets.delete(source)
    }
    for (const source of this.jsMemo.keys()) {
      if (!existsSync(source)) this.jsMemo.delete(source)
    }
    // NE PLUS reset ici (contrairement à
    // emittedThisCompile ci-dessus) : un compile() précédent dont writeManifest() a ÉCHOUÉ laisse
    // des suppressions EN ATTENTE, jamais flushées (par construction, cf. flushPendingHashCleanup) —
    // les oublier ici les rendait orphelines POUR TOUJOURS si le compile() SUIVANT réussit mais fait
    // un cache-hit total (le composant fautif n'a pas changé, aucun nouveau cleanupOldHashes() ne le
    // requalifie). La file doit donc SURVIVRE d'un compile() à l'autre : elle n'est vidée que par
    // flushPendingHashCleanup() (writeManifest() réussi, cache-hit ou non), jamais par un simple
    // redémarrage de tour.
    // pruneOrphans() — reset au même rythme que emittedThisCompile ci-dessus.
    this.cacheHitsThisCompile = 0
    // pruneOrphans() — JAMAIS remis à 0 (contrairement à la ligne ci-dessus) :
    // incrémentée à CHAQUE compile(), elle doit rester distincte d'un tour au suivant sur toute la
    // vie de l'instance, pour que les 2 sites de cache-hit distinguent un hit posé CE tour-ci
    // (inoffensif) d'un hit posé par un compile() antérieur (cf. `cacheHitsThisCompile`).
    this.compileGeneration++
    // reset des accumulateurs "css-only" (comme manifestSources
    // ci-dessus). Pas de coût hors watch : cssOnlyTracking reste false.
    if (this.cssOnlyTracking) {
      this.cssOnlyComponents = {}
      this.cssOnlySheets = {}
      this.cssOnlyRoot = undefined
      this.cssOnlyDisqualified = false
      this.cssOnlyWrites = new Map()
      this.cssOnlyAllowedWrites = new Set()
      // un seul fichier pour tous les composants (`js: 'bundle'`) ou des feuilles importées par les modules (`css: 'split'`) : rien à
      // échanger composant par composant, rechargement complet
      this.hotComponents = {}
      this.hotDisqualified = this.jsMode === 'bundle' || this.cssMode === 'split'
      this.hotAllowedWrites = new Set()
      this.hotI18nFiles = {}
      // mode css='split' — un module qui déclare une feuille embarque désormais son
      // chemin haché EN DUR (import en tête du JS émis, cf. _compileMjsInner) : éditer
      // cette feuille recompile donc CE module (cache salé, cf. splitStyleHashedPaths
      // dans le hash), un changement structurel que le payload replaceSync existant
      // (pensé pour mjs_styles.js unique) ne sait pas décrire fidèlement. Plutôt que de
      // le laisser mentir, on désarme proprement : tout tour de
      // watch en mode split retombe sur un reload complet.
      if (this.cssMode === 'split') this.cssOnlyDisqualified = true
    }

    // configuration qui ferait écrire ce build sur des fichiers de l'auteur : refusée AVANT toute écriture (ni dossier de
    // sortie, ni sorties, ni registre), cf. beforeWriteRejects
    const startRejects = this.beforeWriteRejects()
    if (startRejects.length > 0) {
      errors.push(...startRejects)
      this.lastCompileErrors = errors.length
      return { written, errors, warnings, lintPrinted: 0, manifest: this.manifest, sizes: [], durationMs: Date.now() - start, cssOnly: this.cssOnlyTracking ? null : undefined, hot: this.cssOnlyTracking ? null : undefined }
    }

    if (!existsSync(this.outputDir)) mkdirSync(this.outputDir, { recursive: true })

    // PHASE A : compiler TOUTES les unités en mémoire, le cœur est encore INCONNU
    // (`this.coreHashedPath = ''`, jamais lu pendant cette phase — cf. placeholderPath()
    // partout où un chemin définitif manque). Reset des accumulateurs ci-dessous, au
    // même rythme que emittedThisCompile ci-dessus (jamais d'état d'un tour à l'autre).
    this.pendingUnits = new Map()
    this.bundleVirtualSources = new Map()
    this.bundleLazyStems = new Set()
    this.pendingFeatures = new Set()
    this.prodInspectFiles = new Set()
    this.pendingSkeletonTargets = new Set()
    this.pendingCoreCalls = new Set()
    this.pendingMinifyTasks = []
    this.coreHashedPath = ''

    // 2. Composants .mjs — parallélisation via `parallelMap` AVEC limite stricte.
    //
    // **Pourquoi parallelMap, pas Promise.allSettled** : sans limite, on lance
    // 474 promesses en // qui retiennent toutes leurs payloads (file content,
    // preResolved assets, closures async). Sur 474 × ~100 KB par closure
    // ouverte → multi-GB de pression mémoire master → OOM-kill.
    //
    // `parallelMap(PARALLEL_LIMIT)` traite N à la fois ; les autres attendent
    // sans payload en mémoire. Mémoire bornée par ~N × taille fichier.
    this.manifest = {}
    this.recoveredFiles = new Map()
    this.usedAnimations.clear()
    this.unnamedSettingAnimations.clear()
    this.definedAnimations.clear()
    this.requestedSharedSheets.clear()
    this.pendingFontSizes.clear()
    this.viewRequestedSheets.clear()
    this.pendingSectionWarnings = []
    this.pendingModuleWarnings  = new Map()
    this.pendingTagRefs = []
    this.pendingChecks  = []
    this.checksIncomplete = false
    this.failedComponentNames.clear()
    this.failedComponentFiles.clear()
    this.minifyFailedStems.clear()
    this.writeFailedStems.clear()
    this.tagRefsComplete = false
    this.pageTools       = null
    this.coreParts       = { dropped: new Set(), kept: new Set() }
    this.pendingComponentDeps = []
    this.pendingFxDeps = new Map()
    this.fxChunkPaths = new Map()
    this.groupPaths = new Map()
    this.groupReport = []
    this.groupInfo = []
    this.preloadCalled = false
    this.routesIdle = false
    this.msgFileNames = new Map()
    this.msgLoaderName = ''
    this.codeProgramName = ''
    this.manifestDeps = {}
    this.manifestBranchDeps = {}
    this.pendingLayoutNames = new Map()
    this.pendingVarData = []
    this.pendingStoreTypes = []
    // `*.theme.mjs` : ce ne sont PAS des composants (aucun custom element, aucun tag),
    // juste des paquets de variables posés sur un sélecteur d'attribut. Compilés à part,
    // dans le master : ils sont peu nombreux et minuscules, un aller-retour worker
    // coûterait plus cher que le travail lui-même.
    // findFiles() peut désormais lever (symlink évadé de sourceDir) :
    // capturé ici comme les autres étapes, allMjs reste vide plutôt qu'un rejet non attrapé
    // de compile() entier — le build échoue quand même (errors non vide), jamais un silence.
    let allMjs: string[] = []
    try {
      // un module MJS (`outil.civet.mjs`, `outil.js.mjs`…) n'est ni un composant, ni un modèle, ni une classe ; une classe globale reste dans la liste
      allMjs = this.findFiles(this.sourceDir, ['.mjs']).filter(f => !isModuleFile(f))
        .filter(f => !basename(f, '.mjs').startsWith('_'))
    } catch (e: any) {
      errors.push(e)
    }
    const themeFiles   = allMjs.filter(isThemeFile)
    const typesFiles   = allMjs.filter(isTypesFile)
    const effectsFiles = allMjs.filter(isEffectsFile)
    const classFiles   = allMjs.filter(isClassFile)
    const mjsFiles     = allMjs.filter(f => !isThemeFile(f) && !isTypesFile(f) && !isEffectsFile(f) && isComponentFile(f))
    // les classes globales (`Nom.class.mjs`) : connues AVANT toute transpilation — une source qui en cite une l'importe
    try {
      this.compileClassFiles(classFiles)
    }
    catch (e: any) {
      errors.push(e)
    }
    // les modèles en fichier (`carte.compacte.mjs`), du projet et du cœur : connus AVANT toute
    // transpilation — `<@carte layout="compacte">` devient la balise du modèle
    {
      const dev  = collectFileModels(mjsFiles)
      let   core = { models: {} as Record<string, string[]>, problems: [] as string[] }
      try {
        core = collectFileModels(this.findFiles(this.coreModulesDir, ['.mjs']).filter(f => !basename(f, '.mjs').startsWith('_')))
      } catch {
        // pas de catalogue cœur lisible : la résolution des balises <@@x> le dira à son tour
      }
      this.componentModels = { dev: this.modelsWithShortAliases(mjsFiles, dev.models), core: core.models }
      if (dev.problems.length > 0) errors.push(new Error(dev.problems.join('\n')))
    }
    this.typedStores = this.collectTypedStores(mjsFiles)
    // une faute dans un *.theme.mjs (nom invalide, bloc manquant…) est une erreur du build, jamais un rejet de compile() :
    // `mjs dev` reçoit son rappel et affiche l'erreur, les thèmes du dernier tour réussi restent publiés
    try {
      this.compileThemeFiles(themeFiles)
    }
    catch (e: any) {
      errors.push(e)
    }
    // tailles du texte des thèmes publiés (ceux du dernier tour réussi quand celui-ci est en faute) : au bloc :root
    for (const v of this.themeFontSizes) this.pendingFontSizes.add(v)
    // une faute dans un *.types.mjs est une erreur du build, jamais une exception qui arrête
    // `mjs dev` : les règles d'avant (s'il y en a) restent en place, les composants qui citent
    // une règle disparue le diront à leur tour
    try {
      this.compileTypesFiles(typesFiles)
    }
    catch (e: any) {
      errors.push(e)
    }
    // même contrat pour les *.effects.mjs : une faute est une erreur du build, jamais un arrêt
    try {
      errors.push(...this.compileEffectsFiles(effectsFiles, warnings))
      await this.resolveEffectsImages()
      this.tableAliases(mjsFiles)
    }
    catch (e: any) {
      errors.push(e)
    }
    // un composant SUPPRIMÉ depuis le dernier compile (son tag disparaît
    // du manifest) est un changement structurel, jamais "css-only" : au moindre
    // doute, on disqualifie le lot entier (repli reload complet).
    if (this.cssOnlyTracking) {
      const currentSet = new Set(mjsFiles)
      for (const prevFile of this.lastComponentData.keys()) {
        if (!currentSet.has(prevFile)) {
          this.cssOnlyDisqualified = true
          this.hotDisqualified = true
          this.lastComponentData.delete(prevFile)
        }
      }
    }
    // découverte des modules autonomes REMONTÉE ici (leur compilation, elle, reste en
    // section 3 plus bas) : le compte de fichiers du projet doit être connu AVANT de
    // compiler le premier composant, pour savoir si ce compile démarre des threads ou non.
    // findFiles() peut lever (symlink évadé de sourceDir) : capturé comme allMjs ci-dessus.
    let scriptFiles: string[] = []
    try {
      // le manifeste externe (`app/modularjs/manifest.civet` et ses `#= require`) n'est ni un module ni une bibliothèque
      scriptFiles = [...this.findFiles(this.sourceDir, ['.civet', '.coffee']).filter(f => resolve(f) !== resolve(this.projectDir, this.manifestExternal || '.')), ...this.classFiles, ...this.findFiles(this.sourceDir, ['.mjs']).filter(isModuleFile)]
      // `outil.civet` et `outil.civet.mjs` côte à côte : une bibliothèque et un module du même nom publieraient le même fichier
      for (const f of scriptFiles) if (isModuleFile(f) && !f.endsWith(JS_MODULE_EXT) && existsSync(f.slice(0, -4))) errors.push(new Error(t('bundler.index.module-and-library', { module: relative(this.sourceDir, f), library: relative(this.sourceDir, f.slice(0, -4)) })))
    } catch (e: any) {
      errors.push(e)
    }
    // Petit projet = transpilation dans le processus principal, aucun thread (cf. INLINE_LIMIT).
    // Décidé à CHAQUE compile, watch compris : un projet qui grandit bascule au tour suivant.
    this.inlineTranspile = (mjsFiles.length + scriptFiles.length) <= this.inlineTranspileLimit
    // le stem de chaque module, connu avant que le premier composant n'en `@import`e un (deux modules de même nom dans deux dossiers) ;
    // un module au nom refusé sort de la construction, avec une erreur qui le nomme
    const refusedModules = this.assignModuleStems(scriptFiles)
    if (refusedModules.length > 0) {
      for (const r of refusedModules) errors.push(new Error(t('bundler.index.module-name-invalid', { file: r.file, name: r.stem })))
      const refuses = new Set(refusedModules.map(r => r.file))
      scriptFiles = scriptFiles.filter(f => !refuses.has(f))
    }

    const mjsResults = await parallelMap(
      mjsFiles,
      async (file) => ({ file, hashedPath: await this.compileMjs(file) }),
      PARALLEL_LIMIT,
    )
    for (let i = 0; i < mjsResults.length; i++) {
      const r = mjsResults[i]
      const file = mjsFiles[i]
      if (r.status === 'fulfilled') {
        const { hashedPath } = r.value
        // `x.page.mjs` et `x.mjs` publient donc la MÊME clé 'x' : la collision
        // ci-dessous (claimBasename) les traite exactement comme deux basenames identiques.
        const baseName = pageAwareBaseName(file)
        const shortName = this.shortModuleName(file)
        // Détection de collision : deux .mjs qui publient la MÊME clé de
        // manifest (basename OU shortName) se disputent `µ.paths[clé]`.
        // L'autoloader ne pourra résoudre qu'UN des deux (le dernier écrit)
        // → l'autre composant ne s'upgradera jamais, silencieusement. Cas
        // typique basename : `tuto-canvas.mjs` dupliqué dans deux dossiers.
        //
        // Cette détection ne portait
        // QUE sur `baseName` : la clé `shortName` (préfixe de dossier ancêtre
        // strippé, cf. shortModuleName) était écrite dans `this.manifest`
        // SANS AUCUNE vérification. Exemple réel : `doc/doc-intro.mjs`
        // publie le shortName `intro` (préfixe `doc-` strippé) — si le projet
        // a AUSSI un `intro.mjs` authentique ailleurs (basename `intro` lui
        // aussi), les deux se disputent `manifest['intro']` SANS AUCUN
        // WARNING, celui compilé en dernier écrasant silencieusement l'autre.
        // Fix : un SEUL registre de "qui a publié quelle clé" (`manifestSources`,
        // déjà existant) est maintenant consulté pour LES DEUX clés — basename
        // ET shortName — peu importe laquelle des deux entre en collision
        // avec laquelle.
        // Basename AUTORITAIRE (collision réelle =
        // warning dur, inchangé) vs shortName = alias de confort qui CÈDE ou
        // s'AUTO-ANNULE (empoisonne) sur contention, jamais d'écrasement muet,
        // jamais de warning bloquant. Remplace l'ancien checkAndClaim qui
        // traitait les 2 clés à l'identique et criait sur un simple
        // recouvrement d'alias court (cas doc-search / tuto-search, latent).
        const claimBasename = (key: string) => {
          const prev     = this.manifestSources.get(key)
          const prevKind = this.manifestKinds.get(key)
          if (prev && prev !== file && prevKind === 'basename') {
            this.lintPush(warnings, 'collision', t('bundler.index.collision-basename-tag', { key, prev, file }))
          }
          // un vrai composant reprend toujours la clé, même sur un alias cédé/empoisonné
          this.manifestSources.set(key, file)
          this.manifestKinds.set(key, 'basename')
          this.manifest[key] = hashedPath
        }
        const claimShortName = (key: string) => {
          const prevKind = this.manifestKinds.get(key)
          // déjà tenu par un vrai composant, ou déjà empoisonné → l'alias cède en silence
          // (un 3e prétendant sur une clé déjà empoisonnée rejoint quand même la liste des rivaux)
          if (prevKind === 'basename') return
          if (prevKind === 'poisoned') { this.notePoisonedAlias(key, file); return }
          const prev = this.manifestSources.get(key)
          if (!prev || prev === file) {
            this.manifestSources.set(key, file)
            this.manifestKinds.set(key, 'shortName')
            this.manifest[key] = hashedPath
            return
          }
          // 2 alias courts se disputent la clé → AMBIGU : on n'en publie AUCUN.
          // Les 2 composants restent joignables par leur tag qualifié mjs-<basename>.
          // Sûr par construction → PAS de warning ICI (seul un gabarit qui écrit VRAIMENT la
          // balise courte en reçoit un, cf. resolveTagShortcuts).
          delete this.manifest[key]
          this.notePoisonedAlias(key, prev)
          this.notePoisonedAlias(key, file)
          this.manifestSources.set(key, file)
          this.manifestKinds.set(key, 'poisoned')
        }
        claimBasename(baseName)
        if (shortName !== baseName) claimShortName(shortName)
        // PLUS de written++ ICI : `compileMjs` ne rend qu'un REPÈRE en phase A (rien
        // n'est encore RÉELLEMENT émis) — le compteur est désormais tenu par
        // emitPendingUnits() (phase C), au moment où l'unité obtient son chemin final
        // (cache-hit confirmé ou écriture réussie). Compter ici EN PLUS aurait doublé
        // `written` pour chaque composant du projet.
      } else {
        const before = errors.length
        this.pushCompileError(errors, file, r.reason)
        // la faute vient du composant lui-même, pas d'un fichier qu'il importe : `mjs check` cherche les suivantes (cf. nextFaults)
        if (errors.length > before && (r.reason === null || typeof r.reason !== 'object' || (this.compileErrorFiles.get(r.reason) ?? file) === file)) this.componentFailures.set(errors[before], file)
        // Composant en échec ce tour : tente de repêcher son entrée de
        // l'ancien manifeste (cf. commentaire détaillé de la méthode) plutôt
        // que de laisser le tag <mjs-baseName> pointer dans le vide.
        this.recoverFailedComponentManifest(file, warnings)
        try {
          this.failedComponentNames.add(pageAwareBaseName(file).toLowerCase())
          this.failedComponentNames.add(this.shortModuleName(file).toLowerCase())
        }
        catch {
          // nom de fichier refusé : c'est lui que l'erreur du composant dit
        }
      }
    }
    // Fusion des warnings de section accumulés pendant
    // le parallelMap ci-dessus (composants ET partials <@include> inclus).
    warnings.push(...this.pendingSectionWarnings)
    if (this.prodInspectFiles.size > 0) warnings.push(t('bundler.index.inspect-in-production', { files: [...this.prodInspectFiles].sort().join(', ') }))
    // une route dont la cible n'a aucune <@view> dans l'appli arrête la construction (cf. routeTargetsWithoutView) ; un composant en
    // échec n'a pas de relevé, ses vues manquent : le contrôle attend alors une lecture complète, seule l'erreur du composant est dite
    if (!this.checksIncomplete && mjsResults.every(r => r.status === 'fulfilled')) for (const [file, reject] of routeTargetsWithoutView(this.pendingChecks)) this.pushCompileError(errors, file, reject)
    // `"lint": { "emptyComponent": "error" }` : un composant sans HTML fait échouer le build ; de même pour chaque type qui accepte
    // "error" (LINT_ERROR_TYPES)
    for (const type of LINT_ERROR_TYPES) {
      if (this.lint?.[type] !== 'error') continue
      for (const w of warnings.filter(w => w.endsWith(`[lint.${type}]`))) {
        warnings.splice(warnings.indexOf(w), 1)
        errors.push(new Error(w))
      }
    }

    // 2a-bis. Résolution du raccourci UNIQUE <@nom> (projet PUIS
    // cœur) : garde-fous sur le manifeste (noms réservés/core-), balises
    // littérales mjs-*/mjs-core-*, raccourcis inconnus et <@mjs-nom> (erreur
    // de migration), compilation transitive des modules cœur référencés.
    // APRÈS le manifeste complet (seul point où l'union de TOUS les
    // composants du projet est connue) — AVANT les modules (qui peuvent en
    // référencer transitivement, cf. étape suivante).
    try {
      // valeur de retour (nombre de modules cœur transitifs COMPILÉS) plus additionnée
      // à `written` : ces modules compilent désormais via compileMjs() → REPÈRE (rien de RÉEL
      // n'est encore émis en phase A) — ils rejoignent this.pendingUnits comme un composant
      // ordinaire et sont comptés par emitPendingUnits() en phase C. Les additionner ICI EN
      // PLUS aurait doublé `written` pour chaque module cœur transitif.
      await this.resolveTagShortcuts(errors, warnings)
    } catch (e: any) {
      errors.push(e)
    }
    // 2a-ter. Règles des stores (`$$x` dans un <vars>) : un store vaut pour toute l'appli, sa
    // règle aussi — APRÈS tous les composants, modules cœur transitifs compris
    this.checkStoreTypes(errors)

    // 3. Modules autonomes (.civet par défaut, .coffee accepté pour rétrocompat) —
    // DÉPLACÉE ici, AVANT le cœur (ancienne étape « 3 », après animations/styles/
    // computeVarRegistry) : les modules rendent désormais un REPÈRE, comme les composants
    // .mjs — leur compilation ne dépend d'aucune connaissance du cœur. Même protection
    // mémoire que pour les .mjs (cf. parallelMap supra). Même capture que allMjs ci-dessus
    // (findFiles peut lever). Les lignes des modules déjà compilés à la demande d'un composant passent avant (cf. printHeldLines).
    this.printHeldLines(this.buildRunStorage.getStore())
    const ended = this.inFileOrder(scriptFiles)
    const scriptResults = await parallelMap(
      scriptFiles,
      async (file) => {
        // une classe globale (`X.class.mjs`) se compile comme un module .civet.mjs ; un module ou une bibliothèque, selon son extension (cf. moduleExtOf)
        const ext = isClassFile(file) ? '.civet.mjs' as const : moduleExtOf(file)!
        try {
          return { file, ext, hashedPath: await this.compileScriptModule(file, ext) }
        }
        finally {
          ended?.(file)
        }
      },
      PARALLEL_LIMIT,
    )
    for (let i = 0; i < scriptResults.length; i++) {
      const r = scriptResults[i]
      const file = scriptFiles[i]
      if (r.status === 'fulfilled') {
        const { ext, hashedPath } = r.value
        const baseName = this.moduleStem(file, ext)
        // Détection de collision (mêmes règles que pour les .mjs en section 2).
        // Cas vécu : `attachments.module.civet` présent dans deux tutos → les
        // deux compiles concurrents partagent le mangleCache → 2 hashes
        // différents → écrasement disque + le .mjs qui @import-e via le
        // manifest référence un fichier supprimé → import 404 silencieux.
        const previousSource = this.manifestSources.get(baseName)
        // un composant du même nom (`cart.mjs` et `cart.civet`) : le module prendrait sa place, le composant ne serait jamais
        // écrit et sa balise resterait inerte — la construction s'arrête, l'erreur nomme les deux fichiers
        if (previousSource && previousSource !== file && this.manifestKinds.get(baseName) === 'basename') {
          errors.push(new Error(t('bundler.index.collision-component-module', { name: baseName, component: previousSource, module: file })))
        }
        else if (previousSource && previousSource !== file) {
          this.lintPush(warnings, 'collision', t('bundler.index.collision-basename-module', { name: `${baseName}${ext}`, previous: previousSource, file }))
        }
        this.manifestSources.set(baseName, file)
        this.manifest[baseName] = hashedPath
        // PLUS de written++ ICI, même raison que pour les composants .mjs ci-dessus
        // (compileScriptModule ne rend qu'un REPÈRE en phase A ; emitPendingUnits compte en
        // phase C, au moment de l'émission réelle).
      } else {
        this.pushCompileError(errors, file, r.reason)
      }
    }

    // les avertissements des modules autonomes, compilés après la mise en commun de ceux des composants (cf. pendingModuleWarnings) ;
    // un type réglé à "error" y fait une erreur de build, comme plus haut
    for (const file of [...this.pendingModuleWarnings.keys()].sort()) {
      for (const w of this.pendingModuleWarnings.get(file)!) {
        if (LINT_ERROR_TYPES.some(type => this.lint?.[type] === 'error' && w.endsWith(`[lint.${type}]`))) errors.push(new Error(w))
        else warnings.push(w)
      }
    }

    // 3b. Manifest externe (require / require_dir / require_tree) : lecture des
    // directives + compilation coffee/civet en phase A (prepareExternalManifest, ex-
    // bundleExternalManifest) ; son émission rejoint l'unique boucle topologique de la
    // phase C (cf. plus bas), comme les composants et modules.
    try {
      await this.prepareExternalManifest()
    } catch (e: any) {
      errors.push(e)
    }

    // 3e. Feuilles partagées demandées : crash-si-feuille-absente, indépendant du
    // cœur (reste en phase A, comme avant) — une feuille manquante doit faire échouer le
    // build AVANT même de savoir quelles briques du cœur sont nécessaires.
    try {
      this.validateSharedSheets()
    } catch (e: any) {
      errors.push(e)
    }

    // Minification DIFFÉRÉE de toutes les unités de la phase A (composants, modules cœur
    // transitifs, modules .civet/.coffee, manifeste externe) — noms courts créés dans l'ordre trié par
    // stem (cf. flushPendingMinifyTasks()) : le cœur (juste après) doit trouver le
    // mangleCache dans un état TOUJOURS identique d'un build à l'autre, peu importe l'ordre
    // réel d'achèvement des transpilations parallèles qui précèdent. Juste avant : les noms que
    // les unités portent par nom sur une instance sont réservés dans ce cache (première
    // minification du tour, cf. reserveInstanceNames()).
    try {
      if (this.shouldMinify()) this.reserveInstanceNames()
      await this.flushPendingMinifyTasks(true)
    } catch (e: any) {
      errors.push(...(e instanceof AggregateError ? e.errors : [e]))
    }

    // une feuille de mise en page tomberait sur un fichier de l'auteur (cf. authorFileReject) : ni le cœur ni les unités ne
    // sont écrits, rien n'est publié — le registre suit seulement ce que la phase A a pu écrire (copies d'images)
    if (this.authorRefusals.size > 0) {
      errors.push(...this.authorRefusals.values())
      this.authorRefusals.clear()
      try {
        this.writeOutputsRegistry()
      } catch (e: any) {
        errors.push(e)
      }
      warnings.push(...this.pendingAssetWarnings.sort())
      if (this.cssOnlyTracking) this.carryFailedRound()
      this.lastCompileErrors = errors.length
      return { written, errors, warnings, lintPrinted: this.lintPrintedByTranspiles, failedComponents: this.failedComponentFiles.size, manifest: this.manifest, sizes: this.collectSizes(), durationMs: Date.now() - start, cssOnly: this.cssOnlyTracking ? null : undefined, hot: this.cssOnlyTracking ? null : undefined }
    }

    // PHASE B : le cœur, D'APRÈS LES SIGNAUX COMPILÉS de toutes les unités déjà en
    // mémoire (composants, modules, manifeste externe, cache-hits candidats) — PLUS le
    // signal fichier variant déposé à la main (cf. collectUsedFeatures(), qui remplace
    // l'ancien balayage textuel de sourceDir) : un motif dans un commentaire HTML ou une
    // chaîne ne peut plus faire illusion, et aucune forme compilée ne peut plus être ratée.
    try {
      const used = this.collectUsedFeatures()
      this.preloadCalled = used.has(AUTOLOADER_MENTION) && used.has(PRELOAD_MENTION)
      this.routesIdle = used.has(ROUTES_IDLE)
      this.coreHashedPath = await this.bundleRuntime(used)
      written++
      // le code de chaque effet écrit, dans son propre fichier (cf. compileFxChunks) : il importe le
      // cœur, qu'on vient d'écrire
      written += await this.compileFxChunks(used)
      written += await this.compileMessageFiles()
      written += await this.compileCodeProgram()
    } catch (e: any) {
      errors.push(e)
    }
    // cœur en échec (fichier du runtime absent, contrat rompu, module demandé introuvable…) : chaque unité importerait un cœur
    // qui n'existe pas. Rien de ce tour n'est émis ni publié, en développement comme en build — le manifeste et les fichiers
    // qu'il nomme restent ceux du dernier build réussi, les anciennes empreintes attendent le prochain. Seul le registre des
    // sorties suit ce que ce tour a pu écrire (copies d'images de la phase A)
    if (this.coreHashedPath === '') {
      try {
        this.writeOutputsRegistry()
      } catch (e: any) {
        errors.push(e)
      }
      warnings.push(...this.pendingAssetWarnings.sort())
      if (this.cssOnlyTracking) this.carryFailedRound()
      this.lastCompileErrors = errors.length
      return { written, errors, warnings, lintPrinted: this.lintPrintedByTranspiles, failedComponents: this.failedComponentFiles.size, manifest: this.manifest, sizes: this.collectSizes(), durationMs: Date.now() - start, cssOnly: this.cssOnlyTracking ? null : undefined, hot: this.cssOnlyTracking ? null : undefined }
    }

    // PHASE C : émettre, dans l'ordre des dépendances. Le cœur est désormais CONNU
    // (`this.coreHashedPath`) — styles et animations gardent leur chemin réel EN DUR
    // (cf. leurs propres méthodes), ils n'embarquent jamais qu'un import
    // du cœur, jamais d'une autre unité. Composants/modules/manifeste externe, eux,
    // embarquent potentiellement le chemin d'une AUTRE unité (module @import-é) : ils
    // rejoignent l'émission topologique plus bas (cf. emitPendingUnits()).

    // 10. Styles partagés (référencés via @css name) — mode 'bundle' : bundleSharedStyles()
    // écrit directement mjs_styles-<hash>.js ; mode 'split'/'lazy' : emitSplitStyles()/
    // emitLazyStyles() (déplacées ici depuis l'ancienne étape « 1.5 », AVANT les
    // composants) PUIS finalizeSplitStyles()/finalizeLazyStyles() (ancienne étape « 2c »,
    // APRÈS les composants) — les deux moitiés tournent désormais l'une après l'autre,
    // `requestedSharedSheets` étant déjà complet depuis la phase A.
    try {
      if (this.cssMode === 'split' || this.cssMode === 'lazy') {
        const { warnings: emitWarnings } = this.cssMode === 'split' ? await this.emitSplitStyles() : await this.emitLazyStyles()
        warnings.push(...emitWarnings)
      }
      const { count: sharedCount, warnings: sharedCssWarnings } =
        this.cssMode === 'split' ? this.finalizeSplitStyles() :
        this.cssMode === 'lazy'  ? this.finalizeLazyStyles()  :
        await this.bundleSharedStyles()
      if (sharedCount > 0) written++
      warnings.push(...sharedCssWarnings)
    } catch (e: any) {
      errors.push(e)
    }

    // 11. Compile uniquement les animations utilisées — `this.usedAnimations` est complet
    // depuis la fin de la phase A (chaque composant/module l'a alimenté).
    try {
      const { written: animWritten, missing } = await this.compileUsedAnimations()
      written += animWritten
      // Cf. le commentaire détaillé de
      // compileUsedAnimations() : une anim référencée mais absente (typo)
      // était sautée en silence ; désormais signalée explicitement.
      // une transition posée par `@in=*titre`, `@out=*titre` ou `@transition=*titre` (`.global` et `.shared` compris) que rien ne définit arrête la construction :
      // l'erreur dit où la directive s'écrit (le fichier et la ligne de sa balise, un fichier inclus compris), propose le nom le plus proche et dit comment créer
      // la transition. Un nom que seule une expression cite (`µ.anim.fadde`) n'est écrit par aucune directive : il reste un avertissement du type `animation`.
      // Un nom que l'appli définit (un alias ou un effet d'un `*.effects.mjs`) n'est jamais inconnu, d'où qu'il soit cité. Tant qu'un fichier est en erreur de compilation
      // (un module, un composant ou un fichier d'effets qui ne se compile pas), il a pu définir le nom : sa faute est dite, aucun nom introuvable n'est accusé
      const failed  = errors.length > 0
      const sources = missing.length > 0 && !failed ? this.findFiles(this.sourceDir, ['.mjs']).filter(f => !isThemeFile(f) && !isTypesFile(f) && !isEffectsFile(f) && isComponentFile(f)) : []
      for (const name of missing) {
        if (Object.hasOwn(this.effectDefs, name)) continue
        // une transition de la bibliothèque dont le fichier d'animation manque (un dossier d'exécution incomplet) n'est pas un nom inconnu : l'avertissement nomme le dossier
        if (failed && !EFFECTS[name]) continue
        const sites = EFFECTS[name] ? [] : this.transitionSites(name, sources)
        if (sites.length === 0) {
          this.lintPush(warnings, 'animation', t('bundler.index.animation-unknown', { name, dir: join(this.runtimeDir, 'animations') }))
          continue
        }
        const near       = this.nearestEffectName(name)
        const suggestion = near ? t('effects.suggestion', { name: near }) : ''
        errors.push(new Error(t('bundler.index.transition-unknown', { name }) + t('bundler.index.animation-unknown-location', { places: sites.join(', '), suggestion }) + t('bundler.index.transition-unknown-create', { name })))
      }
      // un réglage sans nom (`*toupie(down)`) : le générateur laisse la construction juger le nom. Inconnu, il est dit plus haut (« transition
      // inconnue ») ; créé par µanim.create, la transition n'a pas de réglage principal : l'erreur nomme le fichier et la ligne de la directive
      for (const name of [...this.unnamedSettingAnimations.keys()].sort()) {
        if (!this.definedAnimations.has(name) || missing.includes(name)) continue
        // les seuls fichiers qui l'écrivent avec un réglage sans nom, et dans ces fichiers les seules directives fautives : une directive juste du même nom n'est pas citée
        const sites = this.transitionSites(name, [...this.unnamedSettingAnimations.get(name) ?? []].sort(), true)
        errors.push(new Error(t('transitions.custom-positional', { name }) + (sites.length > 0 ? t('bundler.index.animation-unknown-location', { places: sites.join(', '), suggestion: '' }) : '')))
      }
    } catch (e: any) {
      errors.push(e)
    }

    // 12. Registre des variables de thème $$ — APRÈS composants, thèmes ET
    // feuilles partagées (bundleSharedStyles vient de rafraîchir this.lastSharedCss/
    // lastRootCss juste au-dessus) : c'est le premier point où la vue est COMPLÈTE.
    try {
      this.computeVarRegistry(warnings)
    } catch (e: any) {
      errors.push(e)
    }

    // 13-15. Émission topologique des unités en attente (composants, modules, manifeste
    // externe) : chaque unité s'émet dès que ses dépendances (cœur, feuilles split,
    // AUTRES unités @import/µasset-ées) ont un chemin final connu ; les cache-hits
    // CANDIDATS de la phase A sont confirmés (mêmes chemins embarqués qu'à leur dernière
    // émission) ou recompilés au chemin froid s'ils sont périmés. Garde-fou intégré :
    // aucun repère ne doit survivre à l'émission (cf. emitPendingUnits()). Mode 'bundle' :
    // emitSingleFile() (miroir en mémoire, jamais le disque, cf. son bandeau).
    try {
      const { written: unitsWritten } = this.jsMode === 'bundle'
        ? await this.emitSingleFile(errors, warnings)
        : await this.emitPendingUnits(errors, warnings)
      written += unitsWritten
    } catch (e: any) {
      errors.push(e)
    }

    // 15b. Garde-fou : après résolution des repères, toute valeur de `this.manifest` (hors
    // `__styles`/`__animations`, jamais un repère — bundleSharedStyles()/
    // compileUsedAnimations() gardent le chemin réel du cœur EN DUR, cf. leurs propres
    // méthodes) qui contient encore `-ZZZZZ.` est une unité dont l'émission a échoué
    // (dep jamais résolu, cf. emitPendingUnits()) — `__external` INCLUS dans cette
    // vérification (son repère, lui, PASSE par l'émission topologique) : un repère ne doit
    // JAMAIS atteindre `bundle.js`. La clé est retirée, jamais publiée.
    for (const [key, value] of Object.entries(this.manifest)) {
      if (key === '__styles' || key === '__animations') continue
      if (this.hasUnresolvedPlaceholder(value)) {
        // une unité dont la minification ou l'écriture a échoué a déjà son erreur : son repère resté n'est pas un bogue du bundler
        if (!this.minifyFailedStems.has(key) && !this.writeFailedStems.has(key)) errors.push(new Error(t('bundler.index.marker-never-resolved-manifest', { key })))
        delete this.manifest[key]
      }
    }

    // 3b-bis. Un composant repris de l'ancien manifeste ne reste que s'il tourne encore (cf. confirmRecoveries)
    this.confirmRecoveries(warnings)

    // 3c. i18n façon Rails — rien fait si `sourceDir/i18n/`
    // est absent (`this.i18nManifestData` reste `undefined`, cf. writeManifest()).
    try {
      const { warnings: i18nWarnings } = this.scanI18n()
      warnings.push(...i18nWarnings)
    } catch (e: any) {
      errors.push(e)
    }

    // 3c-bis. Contrôles de construction (attribut que l'enfant ne lit pas, lien `#/…` sans route, clé µt absente) :
    // APRÈS les composants, les modules cœur transitifs et le dictionnaire de la langue par défaut — de simples
    // avertissements, jamais une erreur : un contrôle qui lève se tait, la construction rend ce qu'elle rendait sans
    // lui. Une construction déjà en échec ne connaît pas toute la table de routes
    try {
      this.runBuildChecks(warnings, errors.length > 0)
    }
    catch {
      // contrôle interrompu : aucun avertissement de plus, rien d'autre
    }

    // 3d. Table des dépendances DIRECTES du manifeste (préchargement, cf.
    // writeManifest/µDeps) — APRÈS la section 3 (modules .civet/.coffee, `@import`-és
    // par les composants) ET resolveTagShortcuts (modules cœur transitifs) : c'est ICI
    // le premier point où `this.manifestSources` contient VRAIMENT tout ce qu'un
    // composant peut nommer (balise OU cible `@import`), jamais avant.
    try {
      this.manifestDeps = this.buildManifestDeps()
    } catch (e: any) {
      errors.push(e)
    }

    // 3e. groupes de fichiers (`bundles`) : assemblés ICI, après la table des dépendances qu'ils
    // parcourent et avant le manifeste qui repointe leurs composants. Production seulement.
    try {
      if (this.bundlesConf && Object.keys(this.bundlesConf).length > 0) {
        if (this.jsMode === 'bundle') {
          this.groupInfo.push(t('bundler.groups.file-unique'))
        }
        else if (!this.isProd()) {
          this.groupInfo.push(t('bundler.groups.outside-production'))
        }
        else {
          const { groups, warnings: groupWarnings } = await assembleGroups(this, this.bundlesConf)
          for (const g of groups) {
            this.groupReport.push(g)
            for (const n of g.keys) this.groupPaths.set(n, g.file)
            this.groupInfo.push(t('bundler.groups.group-file', { group: g.name, file: basename(g.file), count: g.names.length }))
          }
          warnings.push(...groupWarnings)
        }
      }
    } catch (e: any) {
      errors.push(e)
    }

    // 4. Manifest entrypoint — mode 'bundle' : writeBundleManifest() (esbuild.build() en
    // mémoire, cf. son bandeau) remplace writeManifest() ; jamais les deux.
    // Build en échec (`keepFailedComponents: false`, celui de `mjs build`) : rien n'est publié — le manifeste et les fichiers
    // qu'il nomme restent ceux du dernier build réussi, les anciennes empreintes attendent le prochain. En développement, un
    // composant en échec garde sa dernière version bonne (cf. recoverFailedComponentManifest) : le manifeste se publie.
    // feuille de mise en page refusée pendant l'émission (une unité du cache recompilée) : même erreur, rien de publié en build
    errors.push(...this.authorRefusals.values())
    try {
      if (this.keepFailedComponents || errors.length === 0) {
        for (const [target, bytes] of this.pendingImageWrites) this.writeFileAtomic(target, bytes)
        this.pendingImageWrites.clear()
        for (const w of this.pendingLayoutWrites) {
          this.writeIfChanged(w.target, w.content)
          if (w.layout) this.layoutStylesWritten.set(basename(w.target), outputs.sheetDigest(w.content)) // notée au registre des sorties, avec l'empreinte de ce qui est écrit (cf. writeLayoutCss)
        }
        if (this.jsMode === 'bundle') {
          await this.writeBundleManifest()
        } else {
          this.writeManifest()
        }
        // Purge différée des anciens hashes : SEULEMENT maintenant que le
        // nouveau manifeste est sur disque, jamais avant (cf. cleanupOldHashes/flushPendingHashCleanup) ;
        // le registre des sorties, consommé par pruneOrphans(), suit
        this.flushPendingHashCleanup()
        // l'index des images suit les variantes publiées (cf. saveImageIndex)
        this.saveImageIndex()
        if (this.isProd()) this.removeThemeRegistry(warnings)
        written++
      }
      else {
        // rien de publié (feuilles de mise en page et fragments de traduction à nom clair compris) : le registre retient quand
        // même ce que ce tour a écrit, pour le ménage du suivant
        this.writeOutputsRegistry()
      }
    } catch (e: any) {
      errors.push(e)
    }

    // Persiste le mangleCache pour stabilité inter-builds (cache navigateur). Sous `--cache`, une construction en échec qui ne publie
    // rien (`keepFailedComponents: false`, celui de `mjs build`) laisse celui d'avant : la construction complète relancée après elle
    // (repli d'une mise en ligne) part des mêmes noms courts que si l'essai n'avait pas eu lieu, mêmes empreintes. Un tour en échec
    // qui publie (composant repêché) inscrit les noms de ce qu'il publie, comme sans le cache
    const failedWithCache = this.diskCacheWanted && errors.length > 0 && !this.keepFailedComponents
    if (!failedWithCache) this.saveMangleCache()

    // la liste des fichiers émis, avec leurs empreintes, écrite à côté
    // d'eux. Elle ne sert à RIEN au framework : elle sert à l'auteur qui veut rendre son
    // application installable. Un service worker doit savoir quoi mettre en cache, et
    // c'est le SEUL à ne pas pouvoir le deviner — les noms portent une empreinte qui
    // change à chaque build. Nous, on la connaît : autant la lui donner.
    //
    // On ne fournit AUCUN service worker : les stratégies de cache (réseau d'abord,
    // cache d'abord, péremption) sont des choix d'application, pas de framework. Cf. le
    // chapitre de doc, qui donne la recette.
    if (errors.length === 0) {
      try {
        this.writePrecacheManifest()
      } catch (e: any) {
        this.lintPush(warnings, 'precache', t('bundler.index.precache-failed', { reason: e?.message ?? String(e) }))
      }
    }
    // cache sur disque : écrit à chaque tour, en échec compris — n'y entrent que les unités écrites ce tour, toutes leurs dépendances
    // résolues, et les reprises encore valides (cf. saveDiskCache) —, une fois le cache des noms courts écrit (sa clé le lit) ; puis la
    // ligne de bilan. Sauf un échec dont la clé suit les noms courts : `.mangle-cache.json` est resté celui d'avant, les unités minifiées
    // pendant ce tour portent des noms qu'il n'a pas
    if (this.diskCacheDir !== '' && !(failedWithCache && this.diskCacheKeyFollowsNames())) this.saveDiskCache(errors.length > 0)
    if (this.diskCacheWanted) this.diskCacheLine = this.diskCacheReport()

    // assetDirs : un même nom d'image dans deux dossiers (trié, l'ordre de compilation des composants n'y est pour rien)
    warnings.push(...this.pendingAssetWarnings.sort())
    const durationMs = Date.now() - start
    const sizes = this.collectSizes()
    // verdict "css-only" : jamais hors watch (undefined) ; en watch,
    // un objet non vide UNIQUEMENT si (a) zéro erreur, (b) rien n'a disqualifié
    // le lot (script/template changé, fichier/feuille ajouté-retiré…) et (c) au
    // moins un composant ou une feuille a effectivement changé ce tour-ci — un
    // lot "vide" (rien recompilé, ex. événement fs sans changement de contenu)
    // retombe sur `null`, avec `unchanged` : `mjs dev` ne notifie rien.
    let cssOnly: CssOnlyPayload | null | undefined
    // rien de changé pour la page (aucun fichier réémis autrement qu'à l'identique, rien de disqualifiant ni de reporté) : `mjs dev` ne
    // notifie rien — une sauvegarde sans changement ne recharge pas la page
    let unchanged: boolean | undefined
    // modules, classes et langues réécrits ce tour (cf. la garde des écritures ci-dessous), repris par l'échange à chaud
    const hotModules: string[] = []
    const hotLangs: string[]   = []
    if (this.cssOnlyTracking) {
      let written = false
      // Filet CENTRAL (cf. lastWrittenHashes) : toute émission writeHashed dont le
      // hash a changé ce tour-ci et qui n'est PAS attendue dans un lot css-only
      // (composant qualifié, mjs_styles) disqualifie — mjs_core (runtime édité),
      // module .civet/.coffee, mjs_anims, mjs_external, asset copié… Un fichier
      // réémis à hash IDENTIQUE (contenu inchangé) n'est jamais un changement.
      for (const [name, hp] of this.cssOnlyWrites) {
        const change = this.lastWrittenHashes.get(name) !== hp
        if (change) written = true
        if (change && !this.cssOnlyAllowedWrites.has(name)) {
          this.cssOnlyDisqualified = true
        }
        // module ou classe réécrit : repris quand un composant échangé l'importe (cf. hotModulesReached) ; langue réécrite : ses textes
        // repris par la page (HotPayload.i18n) ; toute autre sortie changée : rechargement complet
        if (change && !this.hotAllowedWrites.has(name)) {
          const lang = /^mjs_i18n-(.+)\.js$/.exec(name)?.[1]
          if (lang !== undefined && this.hotI18nFiles[lang]) hotLangs.push(lang)
          else if (lang === undefined && name.endsWith('.js') && !name.startsWith('mjs_')) hotModules.push(name)
          else this.hotDisqualified = true
        }
        this.lastWrittenHashes.set(name, hp)
      }
      // un tour en échec qui n'a rien laissé en report (le texte revenu à celui d'avant l'erreur) ne change rien pour la page
      const report = !!this.hotCarry && (this.hotCarry.disqualified || Object.keys(this.hotCarry.components).length > 0)
      unchanged = errors.length === 0 && !written && !report && !this.cssOnlyDisqualified && !this.hotDisqualified && Object.keys(this.cssOnlySheets).length === 0 && this.cssOnlyRoot === undefined
      const nonEmpty = Object.keys(this.cssOnlyComponents).length > 0 ||
        Object.keys(this.cssOnlySheets).length > 0 ||
        this.cssOnlyRoot !== undefined
      cssOnly = (errors.length === 0 && !unchanged && !this.cssOnlyDisqualified && nonEmpty)
        ? { components: this.cssOnlyComponents, sheets: this.cssOnlySheets, ...(this.cssOnlyRoot !== undefined ? { root: this.cssOnlyRoot } : {}) }
        : null
    }
    // verdict « à chaud » : seulement quand le css-only ne suffit pas, sans erreur, et si chaque composant du lot a son nouveau fichier
    // au manifeste (adresse finale, empreinte comprise)
    let hot: HotPayload | null | undefined
    // erreur annulée : revenue exactement à la sortie que la page a déjà (texte d'avant l'erreur), rien ne change pour elle — ni échange
    // (il rejouerait un module déjà chargé), ni rechargement ; `mjs dev` retire seulement l'affichage de l'erreur
    if (this.cssOnlyTracking && errors.length === 0 && this.hotCarry && this.pageSnapshot !== null && this.snapshotOf() === this.pageSnapshot) {
      this.hotCarry = null
      unchanged = true
      cssOnly = null
    }
    if (this.cssOnlyTracking && errors.length > 0) {
      this.carryFailedRound(hotModules.length + hotLangs.length > 0)
      hot = null
    }
    else if (this.cssOnlyTracking) {
      // reprise après un tour en échec : ses changements rejoignent ce lot, qui ne peut plus être un simple échange de CSS
      if (this.hotCarry) {
        this.hotComponents = { ...this.hotCarry.components, ...this.hotComponents }
        if (this.hotCarry.disqualified) this.hotDisqualified = true
        this.hotCarry = null
        cssOnly = null
      }
      const components: Record<string, string> = {}
      for (const [tag, mod] of Object.entries(this.hotComponents)) {
        const url = this.manifest[mod]
        if (typeof url === 'string' && url) components[tag] = url
        else this.hotDisqualified = true
      }
      // chaque module ou classe réécrit doit être relu par un fichier que la page importe à nouveau, sinon rien n'en porterait le nouveau code
      if (hotModules.length > 0 && !this.hotModulesReached(Object.values(components), hotModules)) this.hotDisqualified = true
      const i18n: Record<string, string> = {}
      for (const l of hotLangs) i18n[l] = this.hotI18nFiles[l]
      hot = (errors.length === 0 && !unchanged && !cssOnly && !this.hotDisqualified && Object.keys(components).length + hotLangs.length > 0) ? { components, ...(hotLangs.length > 0 ? { i18n } : {}) } : null
    }
    // pruneOrphans() — posé au tout dernier moment, une fois
    // `errors` définitivement figé pour ce tour : c'est CETTE valeur que la garde de pruneOrphans()
    // relit, jamais un `errors.length === 0` recalculé ailleurs qui pourrait diverger.
    this.lastCompileErrors = errors.length
    if (this.cssOnlyTracking && errors.length === 0) {
      this.pageSnapshotBefore = this.pageSnapshot
      this.pageSnapshot       = this.snapshotOf()
    }
    return { written, errors, warnings, lintPrinted: this.lintPrintedByTranspiles, failedComponents: this.failedComponentFiles.size, manifest: this.manifest, sizes, durationMs, cssOnly, hot, ...(unchanged ? { unchanged } : {}) }
  }

  /** `mjs dev` : tour en échec, ou arrêté avant d'écrire ses fichiers — la page garde sa version ; les composants qu'il a relus (dernière
   *  version connue avancée, cf. lastComponentData) partent avec le prochain tour réussi, ou un rechargement complet si l'un l'exige */
  private carryFailedRound(otherWrites = false): void {
    const before = this.hotCarry
    this.hotCarry = { components: { ...(before?.components ?? {}), ...this.hotComponents }, disqualified: !!before?.disqualified || this.hotDisqualified || otherWrites || Object.keys(this.cssOnlySheets).length > 0 || this.cssOnlyRoot !== undefined }
  }

  /** `mjs dev` : un autre tour est déjà demandé quand celui-ci finit — rien n'est notifié, ce qu'il a changé part avec le suivant (un
   *  seul échange à chaud, ou un rechargement complet si l'un des deux tours l'exige) */
  deferHotRound(stats: CompileStats): void {
    if (stats.unchanged || stats.errors.length > 0) return
    // la page n'a pas reçu ce tour : elle garde la sortie d'avant
    this.pageSnapshot = this.pageSnapshotBefore
    const before = this.hotCarry
    this.hotCarry = { components: { ...(before?.components ?? {}), ...this.hotComponents }, disqualified: !!before?.disqualified || (!stats.hot && !stats.cssOnly) || !!stats.hot?.i18n || this.hotDisqualified || Object.keys(this.cssOnlySheets).length > 0 || this.cssOnlyRoot !== undefined }
  }

  // --------------------------------------------------------------------------
  // flushPendingMinifyTasks() : exécute les minifications DIFFÉRÉES de `this.
  // pendingMinifyTasks` — triées par `stem` (JAMAIS l'ordre d'insertion, qui suit l'ordre
  // d'achèvement ALÉATOIRE des workers de transpilation). Le nom court qu'esbuild donne à une
  // propriété `_mjs_*` neuve dépend de son fichier et du cache des noms à cet instant : une unité qui
  // en introduit une est minifiée à son tour, seule à écrire dans le cache, dans cet ordre trié — c'est
  // ce qui rend les noms reproductibles d'un build à l'autre. Une unité dont chaque propriété relevée
  // (`props`) a déjà son nom n'en crée aucun : elle part tout de suite avec une copie figée du cache
  // (cf. frozenMangleCache), son code est le même qu'à son tour. Si esbuild y crée malgré tout un nom
  // (propriété que le relevé n'a pas vue), elle est rejouée à son rang sur le cache des noms, et une
  // unité qui écrit dans ce cache attend d'abord le rang de celles qui la précèdent : mêmes noms
  // qu'une construction toute en file. Chaque unité est complétée (`finish`)
  // à son rang. Appelée une fois à la fin de la phase A (avant que
  // le cœur ne soit minifié à son tour, phase B) et une fois pour chaque vague d'unités
  // périmées recompilées en phase C (cf. emitPendingUnits()).
  // --------------------------------------------------------------------------
  //
  // PRODUCTION SOUS LE CACHE SUR DISQUE (`withCached`, fin de la phase A seulement) : un fichier repris n'est pas minifié, mais une
  // construction complète l'aurait minifié à sa place dans cet ordre, et les noms courts qu'esbuild donne aux propriétés `_mjs_*`
  // neuves dépendent de tout ce qui précède (le cache des noms à cet instant, le texte du fichier lui-même). Chaque fichier repris
  // prend donc sa place dans la suite, et y sert seulement si une construction complète lui donnerait les mêmes noms : (1) le cache
  // des noms est exactement celui que la construction qui l'a écrit avait juste avant lui — même entrée, même cache, esbuild rend le
  // même code et ajoute les mêmes noms, qui sont rejoués ; ou (2) chaque propriété qu'il cite a déjà, dans ce cache, le nom court
  // qu'il porte — esbuild n'ajouterait rien, et son code ne dépend que de ces noms. Sinon il est recompilé là, à sa place. La suite
  // de ce tour (cf. noteMangleStep) est écrite avec le cache, pour la construction suivante.
  // --------------------------------------------------------------------------
  private async flushPendingMinifyTasks(withCached = false): Promise<void> {
    const byStem = (a: { stem: string }, b: { stem: string }): number => a.stem < b.stem ? -1 : a.stem > b.stem ? 1 : 0
    const tasks  = [...this.pendingMinifyTasks].sort(byStem)
    this.pendingMinifyTasks = []
    // la file est déjà vidée : chaque tâche est jouée, même après une tâche en échec, avec ou sans le cache sur disque — sinon les unités
    // suivantes, saines, n'auraient jamais leur code et seraient dites cassées (« repère interne jamais résolu ») ; la première erreur est
    // rendue à la fin
    const failures: unknown[] = []
    const attempt  = async (stem: string, run: () => Promise<void>): Promise<void> => {
      try {
        await run()
      }
      catch (e) {
        failures.push(e)
        this.minifyFailedStems.add(stem)
      }
    }
    // toutes les erreurs, une par unité en échec : plusieurs partent ensemble (AggregateError), que compile() range une à une
    const fail = (): never => { throw failures.length === 1 ? failures[0] : new AggregateError(failures, failures.map(e => e instanceof Error ? e.message : String(e)).join('\n')) }
    type Task = typeof tasks[number]
    type Done = { minified: MinifyResult } | { error: unknown }
    // minification d'une unité : PARALLEL_LIMIT en vol au plus (8 au plus, moins selon la mémoire, comme la réserve d'ouvriers,
    // inactive à ce moment) — esbuild ne travaille qu'un appel par cœur à la fois, un appel de plus ne ferait que garder son texte
    // et son arbre en mémoire ; une unité qui écrit dans le cache des noms (à son tour, rejouée) passe devant celles qui attendent.
    // Elle est complétée à son rang dans l'ordre trié, après celles d'avant, son erreur rendue à sa place
    const waiting: (() => void)[] = []
    let inFlight                  = 0
    let ranked: Promise<void>     = Promise.resolve()
    // unités parties avec une copie figée, pas encore complétées : une unité qui écrit dans le cache des noms attend d'abord leur rang
    let pending                   = 0
    const trail                   = withCached && this.mangleTrailOn()
    // empreinte du cache des noms courts, recalculée seulement quand il a pu changer : après une attente (minification, recompilation :
    // un autre code a pu l'écrire), un rejeu qui y change un nom ou une minification rejouée ; entre deux pas sans attente, rien d'autre
    // ne l'écrit
    let digest: string | null     = null
    const slot = (task: Task, names?: Record<string, string | false>): Promise<Done> => new Promise<Done>(resolve => {
      const start = (): void => {
        inFlight++
        task.minify(names).then(minified => ({ minified }), (error: unknown) => ({ error })).then(result => {
          inFlight--
          waiting.shift()?.()
          resolve(result)
        })
      }
      if (inFlight < PARALLEL_LIMIT) start()
      else if (names === undefined) waiting.unshift(start)
      else waiting.push(start)
    })
    const launch = (task: Task, names?: Record<string, string | false>): Promise<Done> => {
      const done = slot(task, names)
      if (names !== undefined) pending++
      ranked = ranked.then(() => attempt(task.stem, async () => {
        let result = await done
        // nom créé dans la copie figée (propriété que le relevé n'a pas vue) : l'unité est rejouée ici, à son rang, sur le cache des
        // noms — celles d'avant complétées, aucune d'après n'y a écrit (elles attendent ce rang) — comme dans une construction toute en file
        if ('error' in result && result.error instanceof FrozenNameCreatedError) {
          const prior = { ...this.mangleCache }
          result      = await slot(task)
          digest      = null
          if (trail && 'minified' in result) this.noteMangleStep(task, prior, mangleDigest(prior))
        }
        if (names !== undefined) pending--
        if ('error' in result) {
          if (trail && names !== undefined && task.file !== undefined) this.mangleTrail.delete(task.file)
          throw result.error
        }
        task.finish(result.minified)
      }))
      return done
    }
    // noms déjà fixés : chaque propriété relevée a son nom court dans le cache ; la copie figée est refaite seulement quand le
    // cache a grandi (une unité à son tour, un rejeu, une recompilation)
    const together = this.shouldMinify()
    const known    = (task: Task): boolean => together && task.props !== undefined && task.props.every(prop => Object.hasOwn(this.mangleCache, prop))
    let frozen: Record<string, string | false> = {}
    let frozenSize                             = -1
    const fixed = (): Record<string, string | false> => {
      const size = Object.keys(this.mangleCache).length
      if (size !== frozenSize) {
        frozen     = frozenMangleCache(this.mangleCache)
        frozenSize = size
      }
      return frozen
    }
    if (!withCached || !this.mangleTrailOn()) {
      for (const task of tasks) {
        if (!together) await attempt(task.stem, async () => task.finish(await task.minify()))
        else if (known(task)) void launch(task, fixed())
        else {
          // à son tour, après le rang de celles d'avant (cf. launch)
          if (pending > 0) await ranked
          await launch(task)
        }
      }
      await ranked
      if (failures.length > 0) fail()
      return
    }
    const cached = [...this.pendingUnits.values()].filter((u): u is Extract<PendingUnit, { kind: 'cached' }> => u.kind === 'cached')
    const steps: ({ stem: string, task: Task } | { stem: string, unit: Extract<PendingUnit, { kind: 'cached' }> })[] = [...tasks.map(task => ({ stem: task.stem, task })), ...cached.map(unit => ({ stem: unit.stem, unit }))].sort(byStem)
    for (let i = 0; i < steps.length; i++) {
      const step   = steps[i]
      // une unité qui peut écrire dans le cache des noms (à son tour, reprise) attend d'abord le rang de celles d'avant (cf. launch)
      if (pending > 0 && !('task' in step && known(step.task))) await ranked
      const before = digest ??= mangleDigest(this.mangleCache)
      if ('task' in step) {
        // noms déjà fixés : sa place dans la suite (rien d'ajouté) est notée tout de suite, notée de nouveau si elle est rejouée,
        // retirée si la minification échoue (cf. launch) ; le cache ne change pas, l'empreinte suivante non plus
        const task = step.task
        if (known(task)) {
          const names = fixed()
          this.noteMangleStep(task, names, before, names)
          void launch(task, names)
          continue
        }
        const prior = { ...this.mangleCache }
        digest      = null
        if ('minified' in (await launch(task))) this.noteMangleStep(task, prior, before)
        continue
      }
      const unit = step.unit
      const kept = this.diskTrail.get(unit.file)
      if (kept !== undefined && kept.before === before) {
        if (Object.entries(kept.delta).some(([prop, short]) => !Object.hasOwn(this.mangleCache, prop) || this.mangleCache[prop] !== short)) digest = null
        Object.assign(this.mangleCache, kept.delta)
        this.mangleTrail.set(unit.file, kept)
        continue
      }
      if (kept !== undefined && Object.entries(kept.uses).every(([prop, short]) => this.mangleCache[prop] === short)) {
        this.mangleTrail.set(unit.file, { before, delta: {}, uses: kept.uses })
        continue
      }
      digest = null
      // les unités d'avant d'abord complétées, comme si chacune avait eu son tour
      await ranked
      await attempt(unit.stem, async () => {
        if (isComponentFile(unit.file)) await this.compileMjsCold(unit.file, unit.stem, undefined, { silent: true })
        else await this.recompileScriptModuleCold(unit.file, unit.stem)
      })
      // sa propre minification tout de suite ; une autre unité poussée par cette compilation garde sa place plus loin dans la suite,
      // jamais avant (l'ordre serait rompu : la construction s'arrête plutôt que de donner d'autres noms courts)
      for (const task of this.pendingMinifyTasks.splice(0).sort(byStem)) {
        if (task.stem === unit.stem) {
          const again = { ...this.mangleCache }
          await attempt(task.stem, async () => {
            task.finish(await task.minify())
            this.noteMangleStep(task, again, mangleDigest(again))
          })
        }
        else if (task.stem > unit.stem) {
          const at = steps.findIndex((s, k) => k > i && s.stem > task.stem)
          steps.splice(at === -1 ? steps.length : at, 0, { stem: task.stem, task })
        }
        else {
          // aucune minification encore en vol quand la construction s'arrête
          await ranked
          throw new Error(t('bundler.index.cache-order-broken', { file: relative(this.projectDir, unit.file), unit: task.stem }))
        }
      }
    }
    await ranked
    if (failures.length > 0) fail()
  }

  // production sous le cache sur disque : la suite des minifications est suivie (cf. flushPendingMinifyTasks)
  private mangleTrailOn(): boolean {
    return this.diskCacheDir !== '' && this.isProd() && this.shouldMinify()
  }

  // la place d'un fichier minifié dans la suite : l'empreinte du cache des noms avant lui, ce qu'il y a ajouté, le nom court de chaque
  // propriété `_mjs_*` relevée dans son code (une propriété minifiée est toujours dans le cache après sa minification) ; `after` :
  // le cache après lui (la copie figée qu'il a reçue, quand ses noms étaient déjà fixés)
  private noteMangleStep(task: { stem: string, file?: string, uses?: string[] }, prior: Record<string, string | false>, before: string, after = this.mangleCache): void {
    const file = task.file ?? this.pendingUnits.get(task.stem)?.file
    if (task.uses === undefined || file === undefined) return
    const delta: Record<string, string | false> = {}
    const uses: Record<string, string | false>  = {}
    for (const [prop, short] of Object.entries(after)) if (prior[prop] !== short) delta[prop] = short
    for (const prop of task.uses) if (prop in after) uses[prop] = after[prop]
    this.mangleTrail.set(file, { before, delta, uses })
  }

  // --------------------------------------------------------------------------
  // reserveInstanceNames() : réserve dans `this.mangleCache` les noms courts que les unités de CE
  // tour portent par nom sur une instance (clés d'état, props, méthodes — cf. le bandeau « noms
  // réservés » de minify.ts) : ceux des unités fraîches (tâches de minification en attente) ET
  // ceux des cache-hits candidats (`CacheEntry.reservedNames`) — un composant inchangé compte
  // autant qu'un composant retouché. Appelée une seule fois par compile(), en fin de phase A,
  // AVANT la première minification (unités, puis cœur, styles, animations, assemblage 'bundle',
  // qui trouvent tous le cache déjà réservé). Les unités périmées recompilées en phase C y sont
  // déjà : leur source n'a pas changé depuis leur passage en cache-hit candidat.
  //
  // Une correspondance retirée (cache pollué sur disque, ou nom apparu depuis le tour précédent en
  // surveillance) désaccorde tout code minifié AVANT avec elle : la génération avance, et chaque
  // cache-hit d'une génération antérieure est recompilé en phase C (emitPendingUnits()/
  // emitSingleFile()). Le cœur, les styles et les animations sont re-minifiés à chaque tour.
  // --------------------------------------------------------------------------
  private reserveInstanceNames(): void {
    const names = new Set<string>()
    for (const task of this.pendingMinifyTasks) {
      for (const name of task.names) names.add(name)
    }
    for (const unit of this.pendingUnits.values()) {
      if (unit.kind === 'cached') for (const name of unit.cached.reservedNames ?? []) names.add(name)
    }
    const withdrawn = reserveMangleNames(this.mangleCache, [...names].sort())
    if (withdrawn.length > 0) this.mangleGeneration++
  }

  // --------------------------------------------------------------------------
  // planColdEmissionOrder(coldQueue, finalPaths) : ordre d'émission topologique d'un pool
  // d'unités 'cold', PARTAGÉ par emitPendingUnits() et emitSingleFile() (miroirs, même
  // dépendance sur `.deps`/`finalPaths`).
  //
  // Remplace une boucle de Kahn qui rebalayait TOUTE la file à chaque ronde tant qu'au
  // moins une unité progressait (`while (coldQueue.size > 0 && progress)`) — O(n²) sur une
  // longue chaîne de dépendances (chaque ronde ne résout qu'une seule unité de plus dans le
  // pire cas, ex. u0→u1→u2→…→un). Ici : un numéro de « ronde » par unité, calculé UNE fois
  // par parcours en profondeur MÉMOÏSÉ ET ITÉRATIF — une pile EXPLICITE de frames simule
  // l'appel récursif `visit(stem)` (un frame par appel, `idx` pointant le prochain dep à
  // examiner de CE frame) plutôt que de recourir à la pile d'appels JS elle-même : sur une
  // longue chaîne dont l'ordre d'insertion s'oppose à l'ordre de dépendance (le pire cas
  // ci-dessus, justement — le tri par stem visite d'abord celle qui plonge le plus profond),
  // une version récursive descend à une profondeur proportionnelle au nombre d'unités et finit
  // par lever `RangeError: Maximum call stack size exceeded` — le tour ENTIER échoue alors,
  // avec un message qui ne nomme aucune unité, sur un volume que l'ancienne boucle O(n²)
  // traitait sans aucune limite de profondeur (juste plus lentement).
  //
  // Sémantique de round/blocked/visiting INCHANGÉE par ce passage à l'itératif — chaque frame
  // reproduit exactement les 3 vérifications de mémoïsation faites en tête de l'ancien
  // `visit(stem)` récursif, mais appliquées à CHAQUE dépendance avant de pousser un nouveau
  // frame plutôt que par un appel qui les referait lui-même : deps déjà en `finalPaths` →
  // aucune ronde requise ; dep 'cold' dont la POSITION dans `coldQueue` précède la nôtre →
  // même ronde que lui, la boucle d'origine le voyait déjà résolu en le croisant plus tôt dans
  // SON propre balayage ; dep 'cold' dont la position nous précède → une ronde de plus que lui,
  // la boucle d'origine ne le redécouvrait qu'au balayage SUIVANT. Un cycle (dep encore
  // `visiting`, sur la pile) ou une dépendance qui ne correspond à aucune unité ni à aucune
  // entrée de `finalPaths` rend l'unité — et tout ce qui en dépend, par propagation le long de
  // la pile — à jamais sans ronde : reportées en fin de liste, elles échoueront de toute façon
  // leur propre vérification `deps.every(...)` chez l'appelant. Trie enfin par (ronde,
  // position) : EXACTEMENT l'ordre observable de l'ancienne boucle (vérifié par
  // tests/bundler-emit-topological-order.test.ts, qui compare aussi l'itératif à l'ancienne
  // boucle O(n²) sur des centaines de graphes générés).
  // --------------------------------------------------------------------------
  private planColdEmissionOrder(
    coldQueue: Map<string, Extract<PendingUnit, { kind: 'cold' }>>,
    finalPaths: Map<string, string>
  ): string[] {
    const posOf = new Map<string, number>()
    let i = 0
    for (const stem of coldQueue.keys()) posOf.set(stem, i++)

    const round = new Map<string, number>()
    const blocked = new Set<string>()
    const visiting = new Set<string>()

    // un frame = un appel de l'ancien `visit(stem)` récursif : `idx` reprend au dep suivant à
    // chaque tour de la boucle `while`, `r`/isBlocked` sont les accumulateurs LOCAUX à cet appel
    // (équivalent des variables locales `r`/`isBlocked` de la version récursive).
    type Frame = { stem: string; deps: readonly string[]; idx: number; r: number; isBlocked: boolean }

    const visit = (start: string): void => {
      if (blocked.has(start) || round.has(start) || visiting.has(start)) return
      const stack: Frame[] = [{ stem: start, deps: coldQueue.get(start)!.deps, idx: 0, r: 1, isBlocked: false }]
      visiting.add(start)
      while (stack.length > 0) {
        const frame = stack[stack.length - 1]
        if (frame.idx >= frame.deps.length) {
          // tous les deps de CE frame examinés : finalise, comme la fin de l'ancienne boucle for
          stack.pop()
          visiting.delete(frame.stem)
          if (frame.isBlocked) blocked.add(frame.stem)
          else round.set(frame.stem, frame.r)
          continue
        }
        // PEEK (pas de ++ ici) : un dep encore non résolu pousse un nouveau frame plus bas SANS
        // avancer `idx` — ce même dep est réexaminé une fois ce frame de retour en haut de pile
        // (round/blocked alors renseigné), exactement comme le retour d'un appel `visit(d)`
        // récursif AVANT que la ligne appelante ne calcule sa contribution. Chaque AUTRE branche
        // résout `d` sur-le-champ (aucun frame poussé) : `idx` y avance immédiatement.
        const d = frame.deps[frame.idx]
        if (finalPaths.has(d)) { frame.idx++; continue }                              // déjà résolu avant ce tour
        if (!coldQueue.has(d)) { frame.isBlocked = true; frame.idx++; continue }       // dep jamais résolue
        if (blocked.has(d)) { frame.isBlocked = true; frame.idx++; continue }
        if (round.has(d)) {
          const contrib = posOf.get(d)! < posOf.get(frame.stem)! ? round.get(d)! : round.get(d)! + 1
          if (contrib > frame.r) frame.r = contrib
          frame.idx++
          continue
        }
        if (visiting.has(d)) { blocked.add(d); frame.isBlocked = true; frame.idx++; continue }   // cycle : reboucle sur un stem en cours
        visiting.add(d)
        stack.push({ stem: d, deps: coldQueue.get(d)!.deps, idx: 0, r: 1, isBlocked: false })
      }
    }

    for (const stem of coldQueue.keys()) visit(stem)

    return [...coldQueue.keys()].sort((a, b) => {
      const ra = blocked.has(a) ? Infinity : round.get(a)!
      const rb = blocked.has(b) ? Infinity : round.get(b)!
      return ra !== rb ? ra - rb : posOf.get(a)! - posOf.get(b)!
    })
  }

  // --------------------------------------------------------------------------
  // emitPendingUnits() : phase C, étapes § 3.13-3.14 de la conception. `this.
  // pendingUnits` contient TOUTES les unités de ce tour (composants .mjs, modules .civet/
  // .coffee, manifeste externe), chacune 'cold' (code prêt, repères non résolus) ou
  // 'cached' (cache-hit CANDIDAT posé en phase A, pas encore confirmé).
  //
  // 1. Chaque 'cached' est confirmée SI chaque chemin de `cached.embeds` (chemins réels
  //    embarqués à sa dernière émission : cœur, feuilles split, fichiers d'effets, unités
  //    importées) est dans la liste COURANTE (`embedsNow`, déjà connue — cœur et feuilles
  //    split viennent d'être émis avant l'appel) ou est l'adresse d'une unité elle-même
  //    confirmée, de proche en proche, et si ses fichiers sont encore là → rien à écrire,
  //    chemin final = `cached.hashedPath`. Sinon → PÉRIMÉE :
  //    recompilée ICI par le chemin froid (`compileMjsCold`/`compileScriptModuleCold`,
  //    `silent: true` — ne repousse pas les métadonnées déjà hydratées en phase A),
  //    rejoint le pool 'cold'.
  // 2. Tri topologique (planColdEmissionOrder ci-dessus) : une unité 'cold' s'émet
  //    (`writeHashed`) dès que tous ses `deps` (stems dont son code contient le repère) ont
  //    un chemin final connu. Une unité dont un dep n'est JAMAIS résolu (dep en échec, cycle
  //    qui aurait échappé à `compileWithDedup`) → erreur nommant l'unité et le dep manquant,
  //    et `recoverFailedComponentManifest` pour un composant — même sort qu'un échec de
  //    compilation classique.
  // --------------------------------------------------------------------------
  private async emitPendingUnits(errors: Error[], warnings: string[]): Promise<{ written: number }> {
    let written = 0
    const finalPaths = new Map<string, string>()
    // jamais un chemin vide : une unité qui dépend d'un cœur absent échoue nommément au lieu d'importer ''
    if (this.coreHashedPath !== '') finalPaths.set('mjs_core', this.coreHashedPath)
    // les fichiers d'effets, écrits juste après le cœur (cf. compileFxChunks)
    for (const [k, path] of this.fxChunkPaths) finalPaths.set(k, path)
    if (this.cssMode === 'split') {
      for (const [name, path] of Object.entries(this.splitStyleHashedPaths)) finalPaths.set(this.splitStyleStem(name), path)
      if (this.splitRootHashedPath) finalPaths.set('mjs_style_root', this.splitRootHashedPath)
    }
    // chemins réels EMBARQUABLES ce tour-ci (cœur, fichiers d'effets, feuilles split) : un cache-hit CANDIDAT reste valide tant que
    // chaque chemin qu'il embarque (`cached.embeds`) en fait encore partie, ou est celui d'une unité elle-même reprise (cf. plus bas)
    // — une feuille retouchée ou un effet apparu ne périme que les unités qui les citent, jamais les autres ; le cœur reste dans
    // chaque liste
    const embedsNow = new Set(finalPaths.values())

    const coldQueue = new Map<string, Extract<PendingUnit, { kind: 'cold' }>>()
    // tri par stem — jamais l'ordre d'insertion (qui suivrait l'ordre d'achèvement
    // ALÉATOIRE des transpilations de la phase A) : par cohérence avec
    // flushPendingMinifyTasks(), qui est le VRAI point où le déterminisme du mangling se
    // joue, mais aussi pour que la RECOMPILATION d'unités périmées ci-dessous (qui pousse
    // elle aussi des tâches dans pendingMinifyTasks) parte d'un ordre prévisible.
    const sortedPending = [...this.pendingUnits].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    const staleStems: string[] = []
    // reprises retenues : le cœur du tour, les noms courts du tour — une correspondance retirée depuis sa minification (cf.
    // reserveInstanceNames()) la périme, même si le cœur garde son chemin (propriété absente du cœur, partagée entre unités) — et,
    // sous le cache sur disque, son .js encore là (cf. keptStillThere)
    const served = new Map<string, Extract<PendingUnit, { kind: 'cached' }>>()
    for (const [stem, unit] of sortedPending) {
      if (unit.kind === 'cold') { coldQueue.set(stem, unit); continue }
      const sameCore  = this.coreHashedPath === '' || (unit.cached.embeds ?? []).includes(this.coreHashedPath)
      const sameNames = unit.cached.mangleGen === this.mangleGeneration
      if (sameCore && sameNames && this.keptStillThere(unit.cached)) served.set(stem, unit)
    }
    // de proche en proche : chaque chemin qu'une reprise embarque est du tour (cœur, effets, feuilles split) ou l'adresse d'une unité
    // elle-même reprise. Une unité qu'elle importe et qui se recompile ce tour-ci (source changée, noms courts, course avec un autre
    // écrivain pendant la construction qui l'a gardée) peut changer d'adresse : la reprise citerait un fichier absent, elle est
    // périmée — son empreinte ne suit que les SOURCES de ses dépendances, pas leur adresse
    for (let dropped = true; dropped;) {
      dropped = false
      const paths = new Set([...served.values()].map(u => u.cached.hashedPath))
      for (const [stem, unit] of served) {
        if ((unit.cached.embeds ?? []).every(v => embedsNow.has(v) || paths.has(v))) continue
        served.delete(stem)
        dropped = true
      }
    }
    for (const [stem, unit] of sortedPending) {
      if (unit.kind === 'cold') continue
      if (served.has(stem)) {
        try {
          this.restoreOwned(unit.file, unit.cached)
        }
        catch (e: any) {
          errors.push(e)
          continue
        }
        finalPaths.set(stem, unit.cached.hashedPath)
        this.emittedThisCompile.add(basename(unit.cached.hashedPath))
        this.keepCachedAssets(unit.cached)
        if (unit.cached.gen !== this.compileGeneration) {
          this.cacheHitsThisCompile++ // pruneOrphans() — seul un hit INTER-compile compte
          this.diskCounts.served++
        }
        written++
        continue
      }
      // PÉRIMÉE (cœur ou feuille split changé depuis sa dernière émission, correspondance de nom
      // court retirée, fichier gardé disparu, unité importée qui ne garde pas l'adresse citée) :
      // recompilée au chemin froid, silent (métadonnées déjà hydratées en
      // phase A) — pousse une minification DIFFÉRÉE (cf. compileMjsCold/compileScriptModuleCold),
      // relue après le flush groupé ci-dessous, jamais avant.
      try {
        if (isComponentFile(unit.file)) {
          await this.compileMjsCold(unit.file, stem, undefined, { silent: true })
        } else {
          await this.recompileScriptModuleCold(unit.file, stem)
        }
        staleStems.push(stem)
      } catch (e: any) {
        errors.push(e)
        if (isComponentFile(unit.file)) this.recoverFailedComponentManifest(unit.file, warnings)
      }
    }
    // Minification DIFFÉRÉE des unités PÉRIMÉES recompilées ci-dessus — même flush
    // trié par stem que la phase A (cf. flushPendingMinifyTasks()), AVANT de
    // relire `this.pendingUnits` : sans ce flush, `fresh` resterait encore l'ANCIENNE
    // entrée 'cached' (kind jamais mis à jour tant que la tâche différée n'a pas tourné).
    if (staleStems.length > 0) {
      await this.flushPendingMinifyTasks()
      for (const stem of staleStems) {
        const fresh = this.pendingUnits.get(stem)
        if (fresh && fresh.kind === 'cold') coldQueue.set(stem, fresh)
      }
    }

    // Tri topologique (cf. planColdEmissionOrder) : chaque unité est tentée dans CET ordre.
    // Un repère résiduel amont (dep qui a lui-même échoué juste en dessous) fait échouer en
    // cascade tous ses dépendants — ils ne rejoignent jamais `finalPaths`, donc échouent au
    // même test `deps.every(...)` sans qu'il faille les redétecter explicitement : l'ordre
    // calculé place TOUJOURS un dep avant son dépendant (cf. bandeau de la méthode).
    const reportedDirectly = new Set<string>()
    for (const stem of this.planColdEmissionOrder(coldQueue, finalPaths)) {
      const unit = coldQueue.get(stem)!
      if (!unit.deps.every(d => finalPaths.has(d))) continue
      const finalCode = this.resolvePlaceholders(unit.code, finalPaths)
      // garde-fou : un repère qui survivrait au remplacement (dep résolu mais mal formé,
      // défaut de cette méthode elle-même) ne doit JAMAIS partir sur disque.
      if (this.hasUnresolvedPlaceholder(finalCode)) {
        errors.push(new Error(t('bundler.index.marker-not-resolved-emit', { unit: stem })))
        reportedDirectly.add(stem)
        if (isComponentFile(unit.file)) this.recoverFailedComponentManifest(unit.file, warnings)
        continue
      }
      // une sortie qui ne s'écrit pas (droits, disque plein) : son erreur, et les unités suivantes écrites quand même
      let hashedPath: string
      try {
        hashedPath = this.writeHashed(unit.stem, unit.ext, finalCode, unit.map)
      }
      catch (e: any) {
        errors.push(e)
        this.writeFailedStems.add(stem)
        reportedDirectly.add(stem)
        continue
      }
      finalPaths.set(stem, hashedPath)
      if (unit.cacheFields) {
        // chaque chemin que son code embarque, celui des unités qu'il importe compris (cf. la confirmation des reprises plus haut)
        const embeds = [...new Set(['mjs_core', ...unit.deps].map(d => finalPaths.get(d)).filter((c): c is string => c !== undefined))].sort()
        this.cache.set(unit.file, { ...unit.cacheFields, hashedPath, embeds, features: unit.features, gen: this.compileGeneration })
      }
      written++
    }
    // dep jamais résolu (cycle échappé, unité dont la dépendance a échoué ailleurs) — erreur
    // nommant l'unité ET le dep manquant, jamais un composant silencieusement omis. Exclut les
    // unités déjà signalées ci-dessus (leur propre repère résiduel, pas une dépendance
    // manquante) — même distinction que l'ancienne file, qui les retirait de coldQueue au lieu
    // de les laisser retomber ici. Ordre de POSITION (celui de coldQueue), comme l'ancienne file
    // qui ne réordonnait jamais ses entrées restantes.
    for (const [stem, unit] of coldQueue) {
      if (finalPaths.has(stem) || reportedDirectly.has(stem)) continue
      const missing = unit.deps.filter(d => !finalPaths.has(d))
      errors.push(new Error(t('bundler.index.dep-never-resolved', { unit: stem, deps: missing.join(', ') })))
      if (isComponentFile(unit.file)) this.recoverFailedComponentManifest(unit.file, warnings)
    }

    // Remplacement des repères dans this.manifest (valeurs) par leur chemin final — les
    // clés qui restent avec un repère non résolu sont retirées par le garde-fou de
    // compile(), juste après cet appel.
    for (const key of Object.keys(this.manifest)) {
      this.manifest[key] = this.resolvePlaceholders(this.manifest[key], finalPaths)
    }

    return { written }
  }

  // --------------------------------------------------------------------------
  // emitSingleFile() : mode js='bundle', même point d'appel qu'emitPendingUnits() (phase C,
  // que ce dernier remplace dans ce mode) — miroir de sa boucle de Kahn (mêmes repères, même
  // pool 'cold'/'cache'), mais la SORTIE d'une unité n'est JAMAIS un fichier écrit sur disque :
  // son code final rejoint `this.bundleVirtualSources` sous le spécificateur virtuel STABLE
  // 'mjs:unit/<stem>', que le plugin esbuild de writeBundleManifest() sert ensuite EN MÉMOIRE
  // (jamais le disque). « Stable » change la donne face à emitPendingUnits() : un cache-hit
  // (CacheEntry.code, cf. son bandeau) reste TOUJOURS valide, quel que soit le cœur/les styles
  // de CE tour — aucun hash d'aucune autre unité n'est jamais embarqué dans le texte d'une
  // unité, l'indirection ne se résout qu'à l'assemblage final. `CacheEntry.embeds` reste donc
  // toujours `[]` en mode bundle (rien à comparer, contrairement à son rôle en mode 'split') ;
  // la seule question est « ce cache-hit porte-t-il un `code` ? » — sinon (entrée posée par un
  // compile ANTÉRIEUR en mode 'split', ou par une instance qui vient de changer de mode),
  // recompilé au chemin froid comme une entrée périmée. Une seule exception à « TOUJOURS
  // valide » : les noms courts des propriétés `_mjs_*` SONT dans le texte de l'unité — un code
  // minifié avant qu'une réservation ne retire une de ses correspondances (`CacheEntry.mangleGen`
  // antérieur, cf. reserveInstanceNames()) appellerait le cœur de CE tour par d'anciens noms :
  // recompilé lui aussi.
  // --------------------------------------------------------------------------
  private async emitSingleFile(errors: Error[], warnings: string[]): Promise<{ written: number }> {
    let written = 0
    const finalPaths = new Map<string, string>()
    finalPaths.set('mjs_core', 'mjs:core')

    const coldQueue = new Map<string, Extract<PendingUnit, { kind: 'cold' }>>()
    // même tri par stem qu'emitPendingUnits() (jamais l'ordre d'insertion), même raison
    // (déterminisme du mangling, cf. flushPendingMinifyTasks()).
    const sortedPending = [...this.pendingUnits].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    const staleStems: string[] = []
    for (const [stem, unit] of sortedPending) {
      if (unit.kind === 'cold') { coldQueue.set(stem, unit); continue }
      if (unit.cached.code !== undefined && unit.cached.mangleGen === this.mangleGeneration) {
        this.bundleVirtualSources.set(stem, this.withInlineSourceMap(unit.cached.code, unit.cached.map))
        this.noteBundleLazyStems(unit.cached.code)
        finalPaths.set(stem, `mjs:unit/${stem}`)
        this.restoreOwned(unit.file, unit.cached)
        this.keepCachedAssets(unit.cached)
        if (unit.cached.gen !== this.compileGeneration) this.diskCounts.served++
        if (unit.cached.gen !== this.compileGeneration) this.cacheHitsThisCompile++ // pruneOrphans() — cf. son propre bandeau (en bundle, seule la purge des fichiers consignés à côté du manifeste tourne)
        written++
        continue
      }
      try {
        if (isComponentFile(unit.file)) {
          await this.compileMjsCold(unit.file, stem, undefined, { silent: true })
        } else {
          await this.recompileScriptModuleCold(unit.file, stem)
        }
        staleStems.push(stem)
      } catch (e: any) {
        errors.push(e)
        if (isComponentFile(unit.file)) this.recoverFailedComponentManifest(unit.file, warnings)
      }
    }
    if (staleStems.length > 0) {
      await this.flushPendingMinifyTasks()
      for (const stem of staleStems) {
        const fresh = this.pendingUnits.get(stem)
        if (fresh && fresh.kind === 'cold') coldQueue.set(stem, fresh)
      }
    }

    // Tri topologique (cf. planColdEmissionOrder, PARTAGÉE avec emitPendingUnits()) : identique
    // à emitPendingUnits() dans son principe (émet dès que tous les deps ont un chemin final,
    // dans l'ordre calculé), la SORTIE seule diffère (spécificateur virtuel en mémoire, jamais
    // writeHashed).
    const reportedDirectly = new Set<string>()
    for (const stem of this.planColdEmissionOrder(coldQueue, finalPaths)) {
      const unit = coldQueue.get(stem)!
      if (!unit.deps.every(d => finalPaths.has(d))) continue
      const finalCode = this.resolvePlaceholders(unit.code, finalPaths)
      if (this.hasUnresolvedPlaceholder(finalCode)) {
        errors.push(new Error(t('bundler.index.marker-not-resolved-emit', { unit: stem })))
        reportedDirectly.add(stem)
        if (isComponentFile(unit.file)) this.recoverFailedComponentManifest(unit.file, warnings)
        continue
      }
      this.bundleVirtualSources.set(stem, this.withInlineSourceMap(finalCode, unit.map))
      this.noteBundleLazyStems(finalCode)
      finalPaths.set(stem, `mjs:unit/${stem}`)
      if (unit.cacheFields) {
        this.cache.set(unit.file, { ...unit.cacheFields, hashedPath: `mjs:unit/${stem}`, embeds: [], features: unit.features, gen: this.compileGeneration, code: finalCode, map: unit.map })
      }
      written++
    }
    // même distinction qu'emitPendingUnits() : exclut les unités déjà signalées ci-dessus (leur
    // propre repère résiduel, pas une dépendance manquante).
    for (const [stem, unit] of coldQueue) {
      if (finalPaths.has(stem) || reportedDirectly.has(stem)) continue
      const missing = unit.deps.filter(d => !finalPaths.has(d))
      errors.push(new Error(t('bundler.index.dep-never-resolved', { unit: stem, deps: missing.join(', ') })))
      if (isComponentFile(unit.file)) this.recoverFailedComponentManifest(unit.file, warnings)
    }

    // Résolution des repères dans this.manifest (valeurs) — même geste qu'emitPendingUnits(),
    // pour que le garde-fou générique de compile() (§15b) ne trouve plus rien à retirer : SEUL
    // l'ENSEMBLE des CLÉS sert en mode bundle (µ.paths, cf. buildBundleSetupBody()), la valeur
    // elle-même (un spécificateur virtuel) n'est plus jamais lue nulle part.
    for (const key of Object.keys(this.manifest)) {
      this.manifest[key] = this.resolvePlaceholders(this.manifest[key], finalPaths)
    }

    return { written }
  }

  // --------------------------------------------------------------------------
  // lazyModuleImports(code) : mode 'bundle' seulement — un `µimport` dont la cible est un module du projet
  // (.civet/.coffee : le chemin repère de SA propre unité) devient un import dynamique natif de cette unité.
  // C'est ce que l'assemblage du fichier unique sait couper : esbuild y voit un point de coupure et range le
  // module dans son propre fichier ; la phase C remplace le repère par le spécificateur virtuel de l'unité,
  // comme pour un `@import`. Un `µimport` d'un `.js` (chemin déjà à empreinte, copie brute) garde µ._mjs_import
  // — comme en fichiers séparés, où l'appel garde l'URL publiée du module. Appelée sur le code NON MINIFIÉ,
  // où l'appel porte encore son nom d'origine.
  // --------------------------------------------------------------------------
  private lazyModuleImports(code: string): string {
    if (this.jsMode !== 'bundle') return code
    const re = new RegExp(`µ\\._mjs_import\\(\\s*(['"])(${escapeRegex(this.urlPrefix)}/[^'"\\s]+?-${HASH_PLACEHOLDER}\\.js)\\1\\s*\\)`, 'g')
    return code.replace(re, (_whole, quote, path) => `import(${quote}${path}${quote})`)
  }

  // noteBundleLazyStems(code) : mode 'bundle' — relève les unités que ce code final charge par un import
  // dynamique (`import('mjs:unit/<stem>')`, cf. lazyModuleImports) : elles sortent du fichier unique
  // --------------------------------------------------------------------------
  private noteBundleLazyStems(code: string): void {
    for (const m of code.matchAll(/\bimport\(\s*(['"])mjs:unit\/([^'"]+)\1\s*\)/g)) this.bundleLazyStems.add(m[2])
  }

  // --------------------------------------------------------------------------
  // recoverFailedComponentManifest(file) : un composant .mjs qui échoue
  // à compiler CE tour n'obtient JAMAIS de nouvelle entrée this.manifest[baseName]
  // (reparti à `{}` en tête de compile()) — sans repli, µ.paths perd la clé alors
  // que le fichier hashé du build PRÉCÉDENT survit tel quel dans outputDir
  // (cleanupOldHashes ne se déclenche que sur un writeHashed RÉUSSI du même
  // baseName, jamais sur un composant en échec). Résultat AVANT ce fix : le tag
  // <mjs-baseName> reste dans le HTML, son import 404, écran blanc silencieux.
  //
  // Repêche l'entrée depuis l'ANCIEN bundle_modular.js écrit sur disque (même
  // mécanique d'extraction que le `pathsLineIdx` de writeManifest() : la ligne
  // `const µPaths = {...};` est TOUJOURS sur une seule ligne, JSON.stringify ne
  // produit aucun `\n`). `µ.paths = µPaths;` (plus loin dans le manifeste)
  // référence ce même objet — plus de JSON à CETTE ligne-là depuis la cascade de
  // modules (bundle.js n'importe plus le cœur statiquement, µPaths sert aussi au
  // préchargement AVANT que µ n'existe, cf. writeManifest). Réinjectée dans this.manifest AVANT que writeManifest()
  // ne génère publicManifest (section "4. Manifest entrypoint", plus loin dans
  // compile()) → survit naturellement à l'écriture.
  //
  // Recovery IMPOSSIBLE (pas d'ancien bundle, clé absente, fichier disparu du
  // disque, JSON illisible) → silencieux, comportement historique (entrée
  // absente), AUCUN crash, AUCUN message trompeur. Le composant récupéré n'est
  // volontairement PAS ajouté à `emittedThisCompile` : il n'apparaît donc pas
  // dans le tableau des tailles puisqu'il n'a rien produit ce tour (ni
  // écriture fraîche, ni cache hit — juste une lecture de l'ancien manifeste).
  // --------------------------------------------------------------------------
  private recoverFailedComponentManifest(file: string, warnings: string[]): void {
    // `pageAwareBaseName` peut
    // désormais REFUSER un nom de page vide (throw) : si c'est PRÉCISÉMENT pour cette raison que
    // `file` a échoué ce tour, cet appel planterait ICI, hors de tout try/catch (cf. l'appelant,
    // synchrone, dans la boucle principale de compile()) — le build ENTIER rejetterait au lieu de
    // rendre `stats.errors` proprement. Aucun repêchage n'a de sens sur un nom invalide de toute
    // façon (aucune ancienne entrée saine n'a jamais existé sous CE nom) : repli sur le basename
    // brut, pour le seul message qui suit.
    let baseName: string
    try { baseName = pageAwareBaseName(file) } catch { baseName = basename(file, '.mjs') }  // même clé que le compile réussi précédent
    this.failedComponentFiles.add(file)
    // son nom, échec à l'émission compris : un groupe de fichiers qui le nomme attend sa réparation (cf. assembleGroups)
    this.failedComponentNames.add(baseName.toLowerCase())
    // En build, aucun repêchage : l'ancienne sortie survit sur disque mais n'est plus
    // référencée, et l'erreur de compilation fait sortir le CLI en code non nul
    if (!this.keepFailedComponents) {
      this.lintPush(warnings, 'componentFailure', t('bundler.index.component-failed-not-recovered', { name: baseName }))
      return
    }
    try {
      if (!existsSync(this.manifestPath)) return
      const raw = readFileSync(this.manifestPath, 'utf-8')
      const pathsLine = raw.split('\n').find(l => l.startsWith('const µPaths = '))
      if (!pathsLine) return
      const jsonText = pathsLine.slice('const µPaths = '.length).replace(/;$/, '')
      const oldManifest = JSON.parse(jsonText) as Record<string, string>
      const oldRaw = oldManifest[baseName]
      if (!oldRaw) return
      const oldValue = decodePathValue(baseName, oldRaw)
      // Valeur attendue : `<baseName>-<empreinte>.js` (5 caractères base 36, ou 8 hexadécimaux d'un build d'avant l'empreinte courte), préfixée de `<urlPrefix>/` ou
      // non — la table publie des valeurs COMPACTES (préfixe factorisé une seule fois,
      // cf. writeManifest), mais un manifeste écrit AVANT cette factorisation porte
      // encore l'URL entière : les deux formes sont acceptées, `this.manifest` reçoit
      // toujours, lui, le chemin ENTIER (c'est writeManifest qui recompacte).
      const compact = oldValue.startsWith(`${this.urlPrefix}/`) ? oldValue.slice(this.urlPrefix.length + 1) : oldValue
      const prefix = `${baseName}-`
      if (!compact.startsWith(prefix) || !compact.endsWith('.js')) return
      const hashPart = compact.slice(prefix.length, -'.js'.length)
      if (!/^(?:[0-9a-z]{5}|[a-f0-9]{8})$/.test(hashPart)) return
      const oldFilename = `${baseName}-${hashPart}.js`
      if (!existsSync(join(this.outputDir, oldFilename))) return
      this.manifest[baseName] = `${this.urlPrefix}/${oldFilename}`
      // l'avertissement attend la fin du tour : la version reprise doit encore tourner (cf. confirmRecoveries)
      this.recoveredFiles.set(baseName, oldFilename)
    } catch {
      // ancien manifeste/JSON corrompu ou illisible → aucun repli, silencieux
    }
  }

  // --------------------------------------------------------------------------
  // confirmRecoveries() : une version reprise par recoverFailedComponentManifest() importe le cœur de SON build. Si le cœur a
  // changé ce tour-ci (un autre composant demande une fonction nouvelle), l'ancien cœur part au ménage qui suit la publication :
  // la reprendre publierait un composant mort au navigateur (et deux cœurs dans la page tant que l'ancien reste). Même sort si
  // elle importe un `.js` que ce ménage retire (module recompilé, feuille partagée, fichier d'effet) ; une image remplacée ne
  // l'arrête pas (elle s'affiche cassée, le composant tourne). Elle quitte alors le manifeste ; un
  // avertissement dit, pour chaque composant repris, si sa version précédente reste servie ou non. Appelée après l'émission
  // de toutes les unités (le ménage en attente est complet) et avant toute lecture du manifeste qui en dépend.
  // --------------------------------------------------------------------------
  private confirmRecoveries(warnings: string[]): void {
    if (this.recoveredFiles.size === 0) return
    const leaving = this.pendingHashCleanup.map(f => basename(f)).filter(name => name.endsWith('.js') && this.flushWillRemove(name))
    const core    = this.coreHashedPath === '' ? null : basename(this.coreHashedPath)
    for (const [name, file] of this.recoveredFiles) {
      if (this.manifest[name] !== `${this.urlPrefix}/${file}`) continue // clé reprise depuis par une autre unité
      let code = ''
      try {
        code = readFileSync(join(this.outputDir, file), 'utf-8')
      } catch {
        // illisible : traité comme une version qui ne tourne plus
      }
      if (core !== null && code.includes(core) && !leaving.some(p => code.includes(p))) {
        this.lintPush(warnings, 'componentFailure', t('bundler.index.component-failed-old-version', { name: name, file: file }))
        continue
      }
      delete this.manifest[name]
      this.lintPush(warnings, 'componentFailure', t('bundler.index.component-failed-resume-impossible', { name: name, file: file }))
    }
  }

  // --------------------------------------------------------------------------
  // writePrecacheManifest() : `<outputDir>/mjs-precache.json`, la liste
  // des URLs publiques de TOUT ce que ce build a émis, plus l'identifiant de build.
  //
  //   { "version": "a1b2c3d4", "assets": ["/modularjs/mjs_core-….js", …] }
  //
  // Écrit à chaque build réussi, et seulement s'il change (writeIfChanged) — un build
  // sans modification ne salit pas l'arbre de travail. La `version` est celle de
  // `µ.version` : un service worker qui la compare à la sienne sait exactement quand
  // vider son cache, sans deviner.
  // PUBLIC : bundler/startup.ts émet ses fichiers de page APRÈS compile() et republie cette liste
  // pour les y faire entrer (une sortie du build absente du précache serait la seule que le service
  // worker ne mettrait pas en cache).
  // --------------------------------------------------------------------------
  writePrecacheManifest(): void {
    // les fichiers de messages, leur chargeur et le programme de <@@code> se chargent à la demande, jamais d'avance
    const lazy   = new Set([...this.msgFileNames.values(), this.msgLoaderName, this.codeProgramName])
    // un composant dont la clé pointe vers un groupe (`bundles`) vit dans le fichier du groupe : son fichier séparé reste
    // écrit (rendu serveur) mais n'a pas à être mis en cache, le code serait téléchargé deux fois
    const groups = new Set([...this.groupPaths.keys()].filter(k => this.manifest[k]).map(k => basename(this.manifest[k])))
    const assets = [...new Set([...this.emittedThisCompile, ...this.cachedAssetNames])].filter(f => !lazy.has(f) && !groups.has(f)).sort((a, b) => a < b ? -1 : a > b ? 1 : 0).map(f => `${this.urlPrefix}/${f}`)
    // construction qui écrit dans le dossier des sources : la marque en tête (cf. isBuildOutput), `version` et `assets` inchangés
    const mark    = this.writesToSources() ? { [OUTPUT_MARK_KEY]: OUTPUT_MARK_VALUE } : {}
    const content = JSON.stringify({ ...mark, version: this.lastBuildId ?? '', assets }, null, 2) + '\n'
    const target  = join(this.outputDir, 'mjs-precache.json')
    // déjà refusé en tête de compile() ; ici pour un appel après coup (bundler/startup.ts)
    const reject = this.authorFileReject(target, 'precache')
    if (reject) throw reject
    this.writeIfChanged(target, content)
  }

  // --------------------------------------------------------------------------
  // collectSizes() : scan outputDir et retourne les tailles de chaque .js émis, plus celles des fichiers du paquet copiés dans la sortie (images)
  // --------------------------------------------------------------------------
  private collectSizes(): SizeReport[] {
    // mode 'bundle' — le manifeste EST la seule sortie JS (aucune unité n'est écrite à part,
    // cf. emitSingleFile()) : jamais dans emittedThisCompile (ni en mode 'split' d'ailleurs,
    // cf. writeManifest() — ce filet ne couvre que writeHashed()/resolveOneAsset()), donc jamais
    // vu par la boucle générique ci-dessous. Sans ce cas à part, `mjs build` en bundle annonçait
    // « N fichiers écrits » avec un tableau de tailles TOUJOURS VIDE — la seule sortie JS existante
    // ne méritait alors aucune ligne, quand elle est justement celle qui compte le plus ici.
    const out: SizeReport[] = []
    if (this.jsMode === 'bundle' && existsSync(this.manifestPath)) {
      const stat = statSync(this.manifestPath)
      if (stat.isFile()) {
        const sameDir = (a: string, b: string): boolean => { try { return realpathSync(a) === realpathSync(b) } catch { return a === b } }
        const name = basename(this.manifestPath).replace(/\.js$/, '')
        const path = sameDir(dirname(this.manifestPath), this.outputDir) ? `${this.urlPrefix}/${basename(this.manifestPath)}` : basename(this.manifestPath)
        out.push({ name, path, bytes: stat.size })
      }
    }
    if (!existsSync(this.outputDir)) return out
    // Itère `emittedThisCompile` (ce que CE tour a réellement écrit) plutôt que de relister
    // outputDir en entier pour ne garder ensuite QUE les noms qui y figurent déjà — sur un
    // rebuild incrémental (watch), outputDir accumule des centaines de fichiers (variantes
    // d'image, cœur, CSS…) quand un seul composant vient de changer : lire tout le dossier pour
    // n'en retenir qu'UN seul est un balayage inutile, répété à chaque compile().
    for (const f of this.emittedThisCompile) {
      if (!f.endsWith('.js')) continue
      const full = join(this.outputDir, f)
      // best-effort : un nom marqué émis mais absent du disque (théorique) ne doit pas faire
      // planter le rapport de tailles, simple filet.
      let stat: ReturnType<typeof statSync>
      try { stat = statSync(full) } catch { continue }
      if (!stat.isFile()) continue
      const name = f.replace(/-(?:[0-9a-z]{5}|[a-f0-9]{8})\.js$/, '').replace(/\.js$/, '')
      out.push({
        name,
        path: `${this.urlPrefix}/${f}`,
        bytes: stat.size,
      })
    }
    // les images du paquet copiées dans la sortie (cf. publishFrameworkAsset) pèsent dans le total comme le reste de ce que le build a écrit
    for (const [f, bytes] of this.frameworkAssets) {
      out.push({ name: f.replace(/-(?:[0-9a-z]{5}|[a-f0-9]{8})(\.[a-z0-9]+)$/, '$1'), path: `${this.urlPrefix}/${f}`, bytes })
    }
    out.sort((a, b) => b.bytes - a.bytes)
    return out
  }

  // --------------------------------------------------------------------------
  // locateRuntimeDir() : cherche `runtime/` à plusieurs emplacements possibles.
  // Couvre :
  //  - dev (tsx) : src/bundler/index.ts → ../runtime/ = src/runtime/
  //  - prod (dist bundlé) : dist/cli.js → ../src/runtime/ = src/runtime/
  //  - install npm : node_modules/<pkg>/dist/cli.js → ../src/runtime/
  // --------------------------------------------------------------------------
  private locateRuntimeDir(): string {
    // `URL.pathname` renvoie le chemin
    // PERCENT-ENCODÉ (un espace devient `%20`, un accent `é` devient
    // `%C3%A9`) — PAS le chemin filesystem décodé. Si ModularJS (ou le
    // projet qui l'installe, ex. `node_modules`) vit sous un chemin avec
    // espace/accent (courant : profil utilisateur "José Martínez", "Program
    // Files"), `existsSync(candidate)` ci-dessous testait une string bidon
    // qui ne correspond à AUCUN dossier réel → échouait TOUJOURS, même quand
    // le dossier existe vraiment. `fileURLToPath` décode correctement
    // (et gère aussi les differences de plateforme, ex. lettre de lecteur
    // Windows).
    const candidates = [
      fileURLToPath(new URL('../runtime/', import.meta.url)),
      fileURLToPath(new URL('../src/runtime/', import.meta.url)),
      fileURLToPath(new URL('../../src/runtime/', import.meta.url)),
    ]
    for (const c of candidates) {
      if (existsSync(c)) return c
    }
    // Fallback : retourne le premier (cohérent avec l'ancien comportement,
    // l'erreur sera plus claire au moment de bundleRuntime quand on listera 0 fichier)
    return candidates[0]
  }

  // --------------------------------------------------------------------------
  // locateCoreModulesDir() : cherche `core-modules/` (catalogue des
  // modules cœur `<@mjs-nom>`) — jumeau exact de locateRuntimeDir() (mêmes
  // 3 emplacements dev/prod/npm, même raison fileURLToPath), résolu
  // relativement au PAQUET ModularJS, jamais au projet compilé.
  // --------------------------------------------------------------------------
  private locateCoreModulesDir(): string {
    const candidates = [
      fileURLToPath(new URL('../core-modules/', import.meta.url)),
      fileURLToPath(new URL('../src/core-modules/', import.meta.url)),
      fileURLToPath(new URL('../../src/core-modules/', import.meta.url)),
    ]
    for (const c of candidates) {
      if (existsSync(c)) return c
    }
    return candidates[0]
  }

  // --------------------------------------------------------------------------
  // locateHologramImagesDir() : cherche `assets/hologram/` (les images des motifs de *hologram) —
  // mêmes 3 emplacements dev/prod/npm que locateCoreModulesDir(), relativement au PAQUET.
  // --------------------------------------------------------------------------
  private locateHologramImagesDir(): string {
    const candidates = [
      fileURLToPath(new URL('../assets/hologram/', import.meta.url)),
      fileURLToPath(new URL('../src/assets/hologram/', import.meta.url)),
      fileURLToPath(new URL('../../src/assets/hologram/', import.meta.url)),
    ]
    for (const c of candidates) {
      if (existsSync(c)) return c
    }
    return candidates[0]
  }

  // --------------------------------------------------------------------------
  // directImportDepKeys(content) : clés de manifest CANDIDATES pour les cibles
  // `@import nom 'chemin'` DIRECTES de ce fichier (jamais la fermeture transitive —
  // cf. collectTransitiveImportClosure, réservée au hash de cache) — basename du
  // chemin, extension `.civet`/`.coffee`/`.mjs` retirée (seules extensions qui
  // publient une clé `this.manifest[basename]`, cf. section 3 de compile() et
  // resolveOneAsset). Une clé qui ne correspond à AUCUNE entrée du manifeste
  // (extension différente, asset binaire, cible introuvable) est filtrée PLUS
  // TARD par buildManifestDeps() — jamais ici, qui reste un simple candidat.
  // Réutilise `extractImportMatches` (déjà masqué <pre>/<code>, même garde que
  // preResolveAssets) : aucune nouvelle logique de scan, une seule source de vérité.
  // --------------------------------------------------------------------------
  private directImportDepKeys(content: string): string[] {
    const keys: string[] = []
    for (const im of extractImportMatches(content)) {
      const target = im[1]
      if (/^https?:\/\//.test(target)) continue
      keys.push(this.moduleStems.get(resolve(this.sourceDir, target)) ?? basename(target).replace(/\.(?:civet|coffee)\.mjs$|\.(?:civet|coffee|mjs)$/, ''))
    }
    return keys
  }

  // --------------------------------------------------------------------------
  // resolveTagShortcuts(errors, warnings) : post-passe de validation du
  // deux espaces de noms séparés — `<@nom>` : un composant du PROJET, `<@@nom>` : un
  // module de la bibliothèque CŒUR (l'ancienne notation <@mjs-nom> est une erreur de
  // migration) — et des balises littérales mjs-*/mjs-core-*, appelée APRÈS que
  // `this.manifestSources` contient tout le projet (seul point où l'union des composants
  // est connue — un fichier isolé ne la connaît pas, cf. `pendingTagRefs`). Compile
  // TRANSITIVEMENT les modules cœur référencés (catalogue coreModulesDir), sous la clé
  // `core-<nom>` (balise mjs-core-<nom>) — le préfixe `core-` est refusé aux fichiers du
  // projet, aucune collision de manifeste possible. Erreurs ACCUMULÉES puis
  // un seul throw agrégé (poussé dans `errors`, jamais un throw direct — même
  // politique que le reste de compile()) ; avertissements poussés un par un
  // dans `warnings` (patron animation-inconnue).
  // --------------------------------------------------------------------------
  private async resolveTagShortcuts(errors: Error[], warnings: string[]): Promise<number> {
    const problems: string[] = []
    let compiledCount = 0

    // a/b — garde-fous sur les fichiers du PROJET (basename OU alias court) :
    // AUCUNE balise réservée, AUCUN préfixe 'core-' (réservé aux modules cœur
    // ajoutés à this.manifestSources PLUS BAS, donc jamais vus par CETTE boucle).
    // Le BASENAME (manifestKinds === 'basename', nom de fichier réel,
    // non négociable) reste une ERREUR DURE, inchangé. Un ALIAS COURT (kind
    // 'shortName' ou 'poisoned', cf. claimShortName) n'est qu'un confort : il
    // CÈDE en silence (retiré du manifeste ET du pool de résolution
    // `manifestNames` construit juste plus bas) + un simple avertissement —
    // jamais une erreur qui bloquerait tout le projet pour un raccourci.
    // Le composant reste joignable par son basename complet (claimBasename,
    // jamais touché ici) ; côté aliasTag/customElements.define, le même repli
    // est déjà appliqué en amont (_compileMjsInner, isReservedShortcutName).
    for (const [key, file] of this.manifestSources) {
      if (!this.isReservedShortcutName(key)) continue
      const lower = key.toLowerCase()
      if (this.manifestKinds.get(key) === 'basename') {
        if (AT_RESERVED_NAMES.includes(lower)) {
          problems.push(t('bundler.index.tag-name-reserved', { file, name: key }))
        } else if (lower.startsWith('mjs-')) {
          problems.push(t('bundler.index.tag-name-mjs-prefix', { file, name: key, own: key.slice(4) }))
        } else {
          problems.push(t('bundler.index.tag-name-core-prefix', { file, name: key }))
        }
      } else {
        delete this.manifest[key]
        this.manifestSources.delete(key)
        this.manifestKinds.delete(key)
        // préfixe `mjs-` : l'alias part SANS un mot. Il était de toute façon injoignable
        // (`<@mjs-x>` est une erreur de migration), et un fichier
        // légitimement nommé `tuto-mjs-window.mjs` en fabrique un à chaque fois : mesuré sur
        // le site de doc, 20 alias × 7 passes = 140 lignes d'avertissement sur lesquelles
        // l'auteur n'a rien à faire. Les autres cas (nom réservé, `core-`) parlent toujours.
        if (!lower.startsWith('mjs-')) this.lintPush(warnings, 'tagAlias', t('bundler.index.tag-alias-reserved-ignored', { file, name: key }))
      }
    }

    // Union manifeste (basenames + alias courts), comparaison en minuscules.
    const manifestNames = new Set(Array.from(this.manifestSources.keys(), (k) => k.toLowerCase()))

    // Alias courts EMPOISONNÉS (deux composants se les disputent, claimShortName) : ils sont
    // dans `manifestSources` — donc dans `manifestNames` ci-dessus — mais PUBLIÉS PAR PERSONNE,
    // et le transpileur n'enregistre plus la balise courte quand le manifeste ne porte pas sa
    // clé. Une balise littérale qui l'écrit est donc aussi inerte qu'une faute de frappe : elle
    // mérite le même avertissement, en nommant les rivaux. Relevé APRÈS la boucle ci-dessus (un
    // alias au nom réservé y perd son kind, il parle déjà par sa propre voie).
    const ambiguousAliases = new Map<string, string[]>()
    for (const [key, names] of this.poisonedAliasSources) {
      if (this.manifestKinds.get(key) === 'poisoned') ambiguousAliases.set(key.toLowerCase(), names)
    }

    // Catalogue cœur — scan à plat de coreModulesDir (même filtre `_partial` que mjsFiles).
    const coreCatalogFiles = this.findFiles(this.coreModulesDir, ['.mjs'])
      .filter((f) => !basename(f, '.mjs').startsWith('_'))
    const coreCatalog = new Map<string, string>()  // nom (minuscule) → filePath
    for (const f of coreCatalogFiles) coreCatalog.set(modelNameOf(basename(f, '.mjs')).toLowerCase(), f)

    // Union de suggestion (règle d) : réservées + cœur + projet, avec leur nature
    // (codes internes consommés par la clé 'bundler.index.tag-suggestion' : un module cœur
    // se propose sous sa forme `<@@nom>`).
    type Candidate = { compareName: string; displayName: string; nature: 'reserved' | 'core' | 'project' }
    // Départage à distance ÉGALE : projet d'abord (cas le plus probable), puis réservée, puis cœur
    const suggestionPool: Candidate[] = [
      ...Array.from(manifestNames, (n): Candidate => ({ compareName: n, displayName: n, nature: 'project' })),
      ...AT_RESERVED_NAMES.map((n): Candidate => ({ compareName: n, displayName: n, nature: 'reserved' })),
      ...Array.from(coreCatalog.keys(), (n): Candidate => ({ compareName: n, displayName: n, nature: 'core' })),
    ]
    const suggestTagCandidate = (name: string, pool: Candidate[] = suggestionPool): Candidate | null => {
      let best: Candidate | null = null
      let bestDist = Infinity
      for (const c of pool) {
        const d = levenshtein(name, c.compareName)
        if (d < bestDist) { bestDist = d; best = c }
      }
      return best !== null && bestDist <= 2 ? best : null
    }

    // Modules cœur déjà compilés/en attente — la transitivité boucle jusqu'au
    // point fixe (un module cœur peut référencer <@autre>).
    const neededCore = new Set<string>()
    const compiledCore = new Set<string>()

    // processRefs — résout un lot de références (dev initial, puis chaque
    // module cœur nouvellement compilé) — MÊME résolution qu'elle vienne d'un
    // fichier projet ou d'un module cœur : `<@x>` cherche le projet seul, `<@@x>`
    // le catalogue cœur seul. Un composant du projet ne masque donc plus un module
    // cœur, et un module cœur ne réserve plus aucun nom au projet.
    const coreSuggestions = suggestionPool.filter((c) => c.nature === 'core')
    const bareTagsSeen = new Set<string>()
    const processRefs = (refs: { file: string; name: string; kind: TagRefKind }[]): void => {
      for (const ref of refs) {
        const lname = ref.name.toLowerCase()
        switch (ref.kind) {
          case 'shortcut-mjs-removed': {
            // la bonne écriture dépend de qui porte ce nom : le projet d'abord, le cœur sinon ;
            // `<@mjs-core-x>` mêle l'ancienne notation et la balise du module cœur x
            const core  = lname.startsWith('core-') && coreCatalog.has(lname.slice(5)) ? ref.name.slice(5) : null
            const shape = core !== null ? `<@@${core}>` : !manifestNames.has(lname) && coreCatalog.has(lname) ? `<@@${ref.name}>` : `<@${ref.name}>`
            problems.push(t('bundler.index.tag-shorthand-mjs-removed', { file: ref.file, name: ref.name, shape: shape }))
            break
          }
          case 'shortcut-core':
          case 'literal-core':
            if (coreCatalog.has(lname)) {
              if (!compiledCore.has(lname)) neededCore.add(lname)
            } else if (ref.kind === 'literal-core') {
              problems.push(t('bundler.index.tag-core-literal-unknown', { file: ref.file, name: ref.name }))
            } else if (AT_RESERVED_NAMES.includes(lname)) {
              problems.push(t('bundler.index.tag-core-reserved', { file: ref.file, name: ref.name }))
            } else if (manifestNames.has(lname)) {
              problems.push(t('bundler.index.tag-core-is-project', { file: ref.file, name: ref.name }))
            } else {
              const suggestion = suggestTagCandidate(lname, coreSuggestions)
              const hint = suggestion ? t('bundler.index.tag-suggestion', { name: suggestion.displayName, nature: suggestion.nature }) : ''
              problems.push(t('bundler.index.tag-core-unknown', { file: ref.file, name: ref.name }) + hint)
            }
            break
          case 'shortcut-dev':
            if (manifestNames.has(lname) || this.failedComponentNames.has(lname)) {
              // résolu par le projet, ou composant en échec ce tour (son erreur est dite) — rien à faire
            } else if (coreCatalog.has(lname)) {
              // l'ancienne écriture d'un module cœur : il se nomme maintenant avec deux @
              problems.push(t('bundler.index.tag-core-no-at-sign', { file: ref.file, name: ref.name }))
            } else {
              const suggestion = suggestTagCandidate(lname)
              const hint = suggestion ? t('bundler.index.tag-suggestion', { name: suggestion.displayName, nature: suggestion.nature }) : ''
              problems.push(t('bundler.index.tag-dev-unknown', { file: ref.file, name: ref.name }) + hint)
            }
            break
          case 'literal-dev':
            if (ambiguousAliases.has(lname)) {
              const rivals = ambiguousAliases.get(lname) as string[]
              this.lintPush(warnings, 'tagAlias', t('bundler.index.tag-alias-ambiguous', { file: ref.file, tag: `mjs-${ref.name}`, sources: rivals.join(', '), first: rivals[0] }))
            } else if (manifestNames.has(lname) || this.failedComponentNames.has(lname)) {
              // résolu par le projet, ou composant en échec ce tour (son erreur est dite) — rien à faire
            } else if (coreCatalog.has(lname)) {
              // `mjs-<nom>` était la balise du module cœur ; elle est maintenant `mjs-core-<nom>`
              problems.push(t('bundler.index.tag-literal-core-migration', { file: ref.file, name: ref.name }))
            } else {
              this.lintPush(warnings, 'tagAlias', t('bundler.index.tag-literal-dev-unknown', { file: ref.file, tag: `mjs-${ref.name}` }))
            }
            break
          case 'bare-tag': {
            // `<enfant-simple>` sans préfixe alors que le projet a ce composant : jamais enregistrée, la balise reste vide.
            // Une fois par fichier et par nom ; rien pour un élément sans composant du même nom (autre bibliothèque), un nom
            // réservé par HTML (SVG, MathML) ni un fichier du cœur
            const key = ref.file + '\0' + lname
            if (!manifestNames.has(lname) || HTML_RESERVED_NAMES.has(lname) || bareTagsSeen.has(key) || resolve(ref.file).startsWith(this.coreModulesDir + sep)) break
            bareTagsSeen.add(key)
            this.lintPush(warnings, 'tagAlias', t('bundler.index.tag-no-prefix', { file: ref.file, name: lname }))
            break
          }
        }
      }
    }

    // les références du projet sont toutes lues : coreAttrWritten répond, et mjsSource ôte les morceaux que nulle page ne demande
    this.tagRefsComplete = true
    this.pageTransition  = this.pendingFeatures.has('fx_transition')
    this.pageTools       = this.toolsOfPages()
    processRefs(this.pendingTagRefs)

    // Transitivité — compile chaque module cœur nouvellement requis (résolution
    // projet-puis-cœur : jamais atteint si le projet a déjà ce nom, donc aucune
    // collision possible sur la clé PLATE écrite plus bas), scanne SES propres
    // références (poussées dans this.pendingTagRefs par _compileMjsInner
    // pendant l'await juste en dessous), boucle jusqu'à ce qu'aucun nouveau nom
    // n'apparaisse (point fixe).
    while (neededCore.size > 0) {
      const batch = Array.from(neededCore)
      neededCore.clear()
      for (const name of batch) {
        if (compiledCore.has(name)) continue
        compiledCore.add(name)
        const coreFilePath = coreCatalog.get(name)!
        const beforeLen = this.pendingTagRefs.length
        try {
          // clé `core-<nom>` : balise mjs-core-<nom>, jamais en concurrence avec un composant
          // du projet (le préfixe core- lui est refusé)
          const key = `core-${name}`
          const hashedPath = await this.compileMjs(coreFilePath, key)
          this.manifest[key] = hashedPath
          this.manifestSources.set(key, coreFilePath)
          this.manifestKinds.set(key, 'basename')
          compiledCount++
        } catch (e: any) {
          problems.push(t('bundler.index.error-file', { file: coreFilePath, reason: e?.message ?? e }))
          continue
        }
        processRefs(this.pendingTagRefs.slice(beforeLen))
      }
    }

    // variants — layout="x"/template="x" LITTÉRAL (jamais une valeur dynamique,
    // cf. TagRef.layoutLiteral posé par parser/index.ts) dont le nom n'est pas une
    // variant connu du module ciblé. Volontairement APRÈS le point fixe cœur
    // ci-dessus : this.pendingLayoutNames est ENTIER (modules cœur transitifs compris),
    // l'ordre des fichiers n'a donc aucune importance. Restreint aux kinds qui
    // désignent un composant et dont la balise résout réellement (projet pour <@x> et
    // mjs-x, cœur pour <@@x> et mjs-core-x) — sinon la validation de balise ci-dessus
    // s'en charge déjà, jamais de message en double. Silencieux aussi si le module cible
    // ne déclare AUCUN variant (repli historique du fichier CSS déposé à la main).
    for (const [core, models] of [[false, this.componentModels.dev], [true, this.componentModels.core]] as const) {
      for (const [base, names] of Object.entries(models)) {
        // un alias court porte les modèles de son composant : la faute se dit une fois, sous le vrai nom
        if (!core && this.modelAliasKeys.has(base)) continue
        const styles = this.pendingLayoutNames.get(core ? `core-${base}` : base)
        for (const name of names) {
          if (styles?.has(name)) problems.push(t('bundler.layout-duplicate', { base, name: name, file: `${base}.${name}.mjs` }))
        }
      }
    }
    for (const ref of this.pendingTagRefs) {
      if (ref.layoutLiteral === undefined) continue
      if (ref.kind === 'shortcut-mjs-removed') continue
      const core  = ref.kind === 'shortcut-core' || ref.kind === 'literal-core'
      const lname = ref.name.toLowerCase()
      if (core ? !coreCatalog.has(lname) : !manifestNames.has(lname)) continue
      const known = this.pendingLayoutNames.get(core ? `core-${lname}` : lname)
      if (!known || known.has(ref.layoutLiteral)) continue
      const tagDisplay = { 'shortcut-dev': `@${ref.name}`, 'shortcut-core': `@@${ref.name}`, 'literal-core': `mjs-core-${ref.name}`, 'literal-dev': `mjs-${ref.name}` }[ref.kind]
      problems.push(t('bundler.index.tag-layout-literal-unknown', {
        file: ref.file,
        tag:     tagDisplay,
        name:     ref.layoutLiteral,
        known:  Array.from(known).join(', '),
      }))
    }

    // <@@chart> : ses valeurs écrites en dur (mots de shape, stats, step et axis, couleurs des séries, combinaisons), cf. core-chart.ts ; une
    // série écrite `axis: 'right'` sur une forme écrite à une seule échelle n'est qu'un avertissement, dit une fois : la construction continue
    const chartNotes = new Set<string>()
    for (const ref of this.pendingTagRefs) {
      if ((ref.kind !== 'shortcut-core' && ref.kind !== 'literal-core') || ref.name.toLowerCase() !== 'chart') continue
      problems.push(...chartProblems(ref))
      for (const note of chartWarnings(ref)) chartNotes.add(note)
    }
    warnings.push(...chartNotes)

    // les modules du cœur : un attribut écrit en dur en camelCase (`emptyLabel="…"`), que le HTML met en minuscules — les props d'un module
    // se lisent dans sa source, une fois par construction, cf. core-attrs.ts
    const camelProps = new Map<string, string[]>()
    for (const ref of this.pendingTagRefs) {
      if ((ref.kind !== 'shortcut-core' && ref.kind !== 'literal-core') || !ref.attrs) continue
      const source = coreCatalog.get(ref.name.toLowerCase())
      if (!source) continue
      if (!camelProps.has(source)) camelProps.set(source, coreCamelProps(readFileSync(source, 'utf-8')))
      problems.push(...camelAttrProblems(ref, camelProps.get(source)!))
    }

    // dédup — une même faute de frappe référencée plusieurs fois (ou depuis
    // plusieurs fichiers avec exactement le même message) ne doit pas répéter
    // la ligne (même hygiène que `uniqueUpdates`, generator/compile.ts).
    const uniqueProblems = Array.from(new Set(problems))
    if (uniqueProblems.length > 0) {
      errors.push(new Error(uniqueProblems.join('\n')))
    }
    return compiledCount
  }

  // --------------------------------------------------------------------------
  // coreAttrWritten(module, attr) : l'attribut `attr` est-il écrit sur une référence au module cœur
  // `module` (`<@@module …>` ou `<mjs-core-module …>`), quelque part dans l'appli ? Quelle que soit la
  // forme de la valeur (`attr`, `attr="…"`, `attr={…}`, `attr=!{…}`) et la casse (le navigateur range les
  // noms d'attribut en minuscules). Trois réponses : 'yes' ; 'no' ; 'unknown' quand aucune référence ne
  // l'écrit mais que l'une porte un étalement `{...p}` (ce qu'il pose ne se sait pas au build) — ou n'a
  // pas rapporté ses attributs : pour qui décide, 'unknown' vaut 'yes'. Seules comptent les références
  // à CE module cœur : un attribut du même nom sur une autre balise, un composant du projet, un autre
  // module cœur, un texte ou un commentaire ne répond rien.
  // Lue sur `pendingTagRefs` (les références de tous les fichiers du tour, cache-hits compris, puis celles
  // des modules cœur déjà compilés), que chaque compile() remet à zéro : rien n'est retenu d'un tour à
  // l'autre, un attribut ajouté puis retiré entre deux tours de `mjs dev` se voit. À lire une fois les
  // références résolues (resolveTagShortcuts) ; un module cœur qui en référence un autre ne livre ses
  // références qu'une fois compilé. Avant que les références du projet soient toutes lues (avant le premier
  // compile(), ou pendant la phase des composants) la réponse est 'unknown', jamais 'no' : 'no' autorise un retrait.
  // --------------------------------------------------------------------------
  coreAttrWritten(module: string, attr: string): 'yes' | 'unknown' | 'no' {
    if (!this.tagRefsComplete) return 'unknown'
    const wanted = module.toLowerCase()
    const name   = attr.toLowerCase()
    let maybe    = false
    for (const ref of this.pendingTagRefs) {
      if (ref.kind !== 'shortcut-core' && ref.kind !== 'literal-core') continue
      if (ref.name.toLowerCase() !== wanted) continue
      if (!ref.attrs) {
        maybe = true
        continue
      }
      if (ref.attrs.names.some(n => n.toLowerCase() === name)) return 'yes'
      if (ref.attrs.spread) maybe = true
    }
    return maybe ? 'unknown' : 'no'
  }

  // --------------------------------------------------------------------------
  // coreAttrWrittenStrict(module, attr) : la réponse de coreAttrWritten pour un attribut que le développement tranche comme la production (STRICT_ATTRS),
  // avec un doute plus large — son morceau part alors de toutes les constructions, serveur compris. 'yes' : une référence au module, ou à l'un de ses
  // modèles en fichier (`chart--x`), écrit l'attribut. 'unknown' : les références du projet ne sont pas toutes lues ; une référence porte un étalement ou n'a
  // pas rapporté ses attributs (un cache ancien) ; une source du projet peut donner l'attribut hors du relevé des balises (cf. coreTagDoubt : une balise
  // dynamique qui l'écrit ou qui étale, un script, un module .civet / .coffee / .js / .ts ou le code d'un gabarit qui nomme la balise du module, la valeur
  // texte d'un attribut qui l'écrit sous forme de balise), ou ne se lit pas. 'no' sinon, seule réponse
  // qui autorise un retrait. Les sources passent par scanSource (mémoïsée par date et taille) : un tour de `mjs dev` qui ajoute ou retire un doute change
  // la réponse.
  // --------------------------------------------------------------------------
  coreAttrWrittenStrict(module: string, attr: string): 'yes' | 'unknown' | 'no' {
    if (!this.tagRefsComplete) return 'unknown'
    const wanted = module.toLowerCase()
    const name   = attr.toLowerCase()
    let maybe    = false
    for (const ref of this.pendingTagRefs) {
      if (ref.kind !== 'shortcut-core' && ref.kind !== 'literal-core') continue
      if (ref.name.toLowerCase().split('--')[0] !== wanted) continue
      if (!ref.attrs) {
        maybe = true
        continue
      }
      if (ref.attrs.names.some(n => n.toLowerCase() === name)) return 'yes'
      if (ref.attrs.spread) maybe = true
    }
    if (maybe) return 'unknown'
    return this.coreTagDoubted([[wanted, name]]) ? 'unknown' : 'no'
  }

  // --------------------------------------------------------------------------
  // coreTagDoubted(pairs) : une source du projet peut-elle donner l'un de ces attributs (`[module, attribut]`) à une balise de son module cœur sans que le
  // relevé des balises le voie (cf. coreTagDoubt) ? Une source qui ne se lit pas, ou un dossier qui ne se parcourt pas : oui. Doute commun à
  // coreAttrWrittenStrict et à coreToolShown.
  // --------------------------------------------------------------------------
  private coreTagDoubted(pairs: ReadonlyArray<readonly [string, string]>): boolean {
    let files: string[]
    try {
      // une déclaration de types (.d.ts) ne fabrique aucune balise ; une classe (`Nom.class.mjs`) peut en fabriquer une, comme un module
      files = this.findFiles(this.sourceDir, ['.mjs', '.civet', '.coffee', '.js', '.ts']).filter(f => !f.endsWith('.d.ts'))
    }
    catch {
      return true
    }
    return pairs.some(([module, attr]) => {
      const kind = 'coreTagDoubt\0' + module + '\0' + attr
      return files.some(f => this.scanSource(kind, f, true, (src) => coreTagDoubt(src, f, module, attr, this.defaultScriptLang)))
    })
  }

  // --------------------------------------------------------------------------
  // coreTransitionWritten() : une page du projet écrit-elle une transition (`@in`, `@out` ou `@transition`, de quelque façon : valeur, réglage
  // tenu par une variable, alias d'un fichier d'effets, dans un `{if}`, un composant enfant, un partiel…) ? C'est le signal compilé `fx_transition`
  // (features.ts), celui qui fait partir le moteur des transitions : une transition ne joue pas sans lui, donc aucun faux négatif ; un faux positif
  // (une transition ailleurs que sur les lignes d'une liste) ne coûte que des octets. Mêmes trois réponses que coreAttrWritten : 'unknown' tant que
  // les composants du projet ne sont pas tous lus (jamais 'no', qui autorise un retrait). Relevé à la fin de leur phase, avant qu'aucun module
  // cœur ne soit compilé : une transition qu'un module cœur écrit lui-même n'y compte pas (l'ordre de leur compilation ferait varier la réponse).
  // --------------------------------------------------------------------------
  coreTransitionWritten(): 'yes' | 'unknown' | 'no' {
    if (!this.tagRefsComplete) return 'unknown'
    return this.pageTransition ? 'yes' : 'no'
  }

  // --------------------------------------------------------------------------
  // coreResumeWanted() : l'appli reprend-elle des pages rendues par le serveur ? C'est la décision même qui embarque le moteur de reprise (mjs_hydrate.ts,
  // cf. hydrateWanted) : une page rendue dans un mode qui adopte le DOM du serveur, ou le moteur demandé par `runtime: [..., 'hydrate']`. Réglage pur, connu
  // dès la construction : jamais 'unknown'. Sans le moteur, une page rendue par le serveur est reconstruite et non reprise : une appli qui reprend une page a
  // donc toujours ce code, et un faux positif (le moteur sans page reprise) ne coûte que des octets.
  // --------------------------------------------------------------------------
  coreResumeWanted(): 'yes' | 'no' {
    return this.hydrateWanted() ? 'yes' : 'no'
  }

  // --------------------------------------------------------------------------
  // toolsOfPages() : les outils que les barres du projet nomment. Une référence à <@@editor> (ou à un de ses modèles) lit son attribut `toolbar`, une référence à
  // <@@toolbar> son attribut `tools`, chacun en mots séparés par des blancs (`|` est un séparateur, `none` aucune barre : ni l'un ni l'autre n'est un outil). Dès
  // qu'une barre ne dit pas sa liste (attribut absent, vide, calculé, écrit deux fois, étalement, référence relevée sans le texte de ses attributs), le build ne sait pas
  // ce que l'appli peut afficher : null, tout reste. Aucune barre dans le projet : null aussi (le module n'est alors demandé que par un autre module cœur).
  // Un éditeur qui écrit `answer` tel quel (sans valeur, ou autre que « false », quelle que soit sa casse, comme le lit l'éditeur) n'affiche jamais sa barre : sa liste ne compte pas, il ne demande pas « tous les outils ».
  // `answer={…}`, `answer="{…}"` ou un étalement gardent la règle prudente ; le modèle d'un fichier du projet (`editor--compact`) a son propre gabarit : sa liste compte.
  // --------------------------------------------------------------------------
  private toolsOfPages(): ReadonlySet<string> | null {
    const named = new Set<string>()
    let seen    = false
    for (const ref of this.pendingTagRefs) {
      if (ref.kind !== 'shortcut-core' && ref.kind !== 'literal-core') continue
      const module = ref.name.toLowerCase().split('--')[0]
      const attr   = module === 'editor' ? 'toolbar' : module === 'toolbar' ? 'tools' : null
      if (!attr) continue
      seen = true
      const answer = ref.attrs?.texts?.answer
      if (ref.name.toLowerCase() === 'editor' && !ref.attrs?.spread && typeof answer === 'string' && answer.toLowerCase() !== 'false') continue
      const text = ref.attrs?.spread ? null : ref.attrs?.texts?.[attr]
      if (text == null || !text.trim()) return null
      for (const word of text.trim().split(/\s+/)) named.add(word)
    }
    return seen ? named : null
  }

  // --------------------------------------------------------------------------
  // coreToolShown(tool) : l'appli peut-elle afficher cet outil de la barre de l'éditeur riche (`bold`, `link`, `check`…) ? 'yes' quand une barre le nomme ; 'unknown'
  // quand le build ne sait pas (cf. toolsOfPages) ou que les références du projet ne sont pas toutes lues ; 'no' quand toutes les barres disent leur liste et qu'aucune
  // ne le nomme. `tool` est un outil, un groupe d'outils (TOOL_GROUPS) ou `separator` : vrai dès que l'un des outils du groupe est nommé. Pour qui décide, 'unknown'
  // vaut 'yes' : 'no' autorise un retrait. La réponse tranche le développement comme la production (cf. mjsSource) : le doute y est celui d'un attribut de
  // STRICT_ATTRS (coreTagDoubted) — une source du projet qui peut fabriquer un éditeur ou une barre hors du relevé (un script ou le code d'un gabarit qui nomme
  // <@@editor> ou <@@toolbar>, la valeur texte d'un attribut qui l'écrit sous forme de balise, une balise dynamique qui écrit `toolbar`, `tools` ou un
  // étalement) répond 'unknown'.
  // `color` n'a de bouton que pour un éditeur qui a une palette (toolbar.mjs le retire des autres) : sans `colors` sur aucun éditeur du projet (coreAttrWrittenStrict,
  // la réponse qui ôte déjà le code de la palette), il répond 'no', même nommé par une liste, et ne compte pas dans son groupe. Une liste qui le nomme alors ne le
  // reçoit pas d'un script : le groupe `script` y répond 'unknown', l'avertissement d'un outil reçu d'un script ne se réveille pas pour lui.
  // --------------------------------------------------------------------------
  coreToolShown(tool: string): 'yes' | 'unknown' | 'no' {
    const hued = (name: string): boolean => name !== 'color' || this.coreAttrWrittenStrict('editor', 'colors') !== 'no'
    if (!hued(tool)) return 'no'
    if (!this.tagRefsComplete || !this.pageTools) return 'unknown'
    const shown = this.pageTools
    if ((Object.hasOwn(TOOL_GROUPS, tool) ? TOOL_GROUPS[tool] : [tool]).some(name => shown.has(name) && hued(name))) return 'yes'
    if (tool === 'script' && shown.has('color') && !hued('color')) return 'unknown'
    return this.coreTagDoubted([['editor', 'toolbar'], ['toolbar', 'tools']]) ? 'unknown' : 'no'
  }

  // --------------------------------------------------------------------------
  // mjsSource(filePath) : le texte d'un .mjs à compiler. Celui d'un module CŒUR est réduit aux morceaux que l'appli demande (repères
  // `@@`, cf. core-sections.ts ; l'étiquette d'un repère nomme l'attribut, le module est celui du fichier : `other` de select, `group` de
  // sortable ; `transition` nomme le fait « une page écrit une transition », coreTransitionWritten ; `reprise` le fait « l'appli reprend des pages rendues par
  // le serveur », coreResumeWanted ; `tool-<nom>` le fait « une barre de l'appli peut afficher cet outil », coreToolShown) : en PRODUCTION, les morceaux d'un attribut
  // que nulle page n'écrit (coreAttrWritten = 'no') sont ôtés
  // avant la compilation ; 'yes' et 'unknown' (étalement, références pas encore lues) gardent tout. Les morceaux d'un attribut de STRICT_ATTRS (`toolbar` de
  // <@@chart>, `other` de <@@select>, `answer` de <@@editor>, `group` de <@@sortable>) et ceux d'un outil de la barre de l'éditeur se tranchent partout comme
  // en production, sur coreAttrWrittenStrict et coreToolShown, pour que le rendu serveur et le navigateur emportent le même gabarit quel que soit leur
  // environnement ; mjsSource relève aussi les parties de STRICT_ATTRS et celles des outils, ôtées ou gardées (coreParts), pour les libellés du manifeste. Le DÉVELOPPEMENT garde
  // les autres morceaux (`transition`, `reprise`, un attribut hors de STRICT_ATTRS). L'avertissement du développement ne reste que lorsqu'aucune page n'écrit
  // l'attribut. Le texte réduit est ce qui entre dans l'empreinte du cache et dans le message du pool de threads : ajouter ou
  // retirer l'attribut dans une page, en mode veille, recompile le module. Un fichier du projet (une copie éjectée d'un module cœur
  // comprise), un modèle en fichier et un texte sans repère passent tels quels : les repères n'y sont que des commentaires.
  // --------------------------------------------------------------------------
  private mjsSource(filePath: string): string {
    const content = this.sourceText(filePath)
    const file    = resolve(filePath)
    if (!file.startsWith(this.coreModulesDir + sep)) return content
    const stem   = basename(file, '.mjs')
    const model  = modelNameOf(stem) !== stem
    const family = modelNameOf(stem).split('--')[0]
    const dev    = !this.isProd()
    const known  = new Map<string, boolean>()
    // un autre module du catalogue qui cite celui-ci (`<@@nom`, `<mjs-core-nom`) dans son gabarit ou dans une chaîne de son code (cf. citesCoreTag) peut y écrire
    // l'attribut dans son gabarit : ses références ne se lisent qu'une fois compilé, après celui-ci (cf. coreAttrWritten) — dans le doute, tout reste
    let cited: boolean | undefined
    const citedByCatalog = (): boolean => {
      return cited ??= this.findFiles(this.coreModulesDir, ['.mjs']).some(f => resolve(f) !== file && citesCoreTag(readFileSync(f, 'utf-8'), f, stem))
    }
    // l'attribut est-il écrit nulle part (une réponse par attribut et par lecture) ; les étiquettes `transition`, `reprise` et `tool-<nom>` ne sont pas des attributs : aucune page
    // n'écrit de transition, l'appli ne reprend aucune page du serveur, aucune barre ne montre l'outil — `reprise` et `tool-<nom>` ne dépendent pas des modules qui citent celui-ci,
    // ce sont un réglage et un fait de l'appli
    // un attribut tranché partout pareil (STRICT_ATTRS), pour le module de base comme pour ses modèles ; un outil de la barre de l'éditeur aussi
    const strictAttr = (attr: string): boolean => Object.hasOwn(STRICT_ATTRS, family) && STRICT_ATTRS[family].includes(attr)
    const strict     = (attr: string): boolean => attr.startsWith(TOOL_PREFIX) || strictAttr(attr)
    const absent = (attr: string): boolean => {
      if (!known.has(attr)) {
        const tool = attr.startsWith(TOOL_PREFIX)
        // la citation par le catalogue ne se cherche que quand la réponse retirerait le morceau : sa lecture peut demander l'arbre d'un autre module
        const gone = !model && (attr === TRANSITION_LABEL ? this.coreTransitionWritten() : attr === RESUME_LABEL ? this.coreResumeWanted() : tool ? this.coreToolShown(attr.slice(TOOL_PREFIX.length)) : strictAttr(attr) ? this.coreAttrWrittenStrict(stem, attr) : this.coreAttrWritten(stem, attr)) === 'no' && !(attr !== RESUME_LABEL && !tool && citedByCatalog())
        known.set(attr, gone)
        if (tool || strictAttr(attr)) (gone ? this.coreParts.dropped : this.coreParts.kept).add(family + '.' + attr)
      }
      return known.get(attr)!
    }
    // le développement garde tout, sauf un attribut ou un outil tranché partout pareil
    const keep = (attr: string): boolean => dev && !strict(attr)
    return selectCoreSections(file, content, (kind, attr) => kind === 'dev' ? dev && absent(attr) : kind === 'alt' ? !keep(attr) && absent(attr) : keep(attr) || !absent(attr))
  }

  // --------------------------------------------------------------------------
  // buildManifestDeps() : résout `this.pendingComponentDeps` (noms bruts, un
  // par composant) contre `this.manifestSources` (union PROJET + modules cœur
  // transitifs, complète seulement APRÈS resolveTagShortcuts) — mêmes règles de
  // résolution que processRefs ci-dessus (comparaison en minuscules, clé RÉELLE
  // du manifeste conservée). Un nom candidat absent du manifeste (raccourci
  // inconnu, cible @import qui ne compile pas, faute de frappe dans un exemple
  // de doc non filtré) est silencieusement écarté ICI — resolveTagShortcuts()
  // (déjà passé à ce stade) a son propre avertissement/erreur pour ces cas, ce
  // n'est pas le rôle de la table de préchargement de les re-signaler.
  //
  // Entrées TRIÉES (clés ET valeurs, par point de code, même raison que
  // publicManifest en writeManifest()) : deux builds du même code doivent
  // produire la MÊME table, à l'octet près. Un composant SANS dépendance
  // n'entre pas dans la table (repli implicite = tableau vide côté runtime).
  // --------------------------------------------------------------------------
  private buildManifestDeps(): Record<string, string[]> {
    const lowerToKey = new Map<string, string>()
    for (const key of this.manifestSources.keys()) lowerToKey.set(key.toLowerCase(), key)
    const table: Record<string, string[]> = {}
    const branchOnly: Record<string, string[]> = {}
    for (const entry of this.pendingComponentDeps) {
      const resolved = new Set<string>()
      const closed   = new Set<string>()
      for (const raw of entry.deps) {
        const real = lowerToKey.get(raw.replace(/^[?~]/, '').toLowerCase())
        if (real && real !== entry.moduleName) {
          resolved.add(real)
          // `~` : branche que les valeurs de départ du <script> ouvrent (collectDirectComponentDeps) — ouverte sous "idle", fermable sous "off" comme avant
          if (raw.startsWith('?') || (raw.startsWith('~') && this.blocksPreload !== 'idle')) closed.add(real)
        }
      }
      if (resolved.size === 0) continue
      table[entry.moduleName] = Array.from(resolved).sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
      if (closed.size > 0) branchOnly[entry.moduleName] = Array.from(closed).sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
    }
    this.manifestBranchDeps = branchOnly
    // ses fichiers d'effets (cf. compileFxChunks) : préchargés avec lui
    for (const [name, keys] of this.pendingFxDeps) {
      const ks = keys.filter(k => this.fxChunkPaths.has(k))
      if (ks.length === 0 || !this.manifest[name]) continue
      table[name] = [...new Set([...(table[name] ?? []), ...ks])].sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
    }
    return Object.fromEntries(Object.entries(table).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  }

  // --------------------------------------------------------------------------
  // i18nPlaceholder() : l'attente des textes traduits de la configuration (`i18n.placeholder`, `wait` quand rien n'est écrit), lue et vérifiée ;
  // rien sans configuration i18n
  // --------------------------------------------------------------------------
  private i18nPlaceholder(): Placeholder | null {
    if (!this.i18n) return null
    return parsePlaceholder(this.i18n.placeholder ?? 'wait', PLACEHOLDER_CONFIG)
  }

  // --------------------------------------------------------------------------
  // hasI18nConfigured() : MÊMES signaux que scanI18n() (`config.i18n` renseigné
  // OU `sourceDir/i18n/` présent) — vérif bon marché (pas de parsing), utilisée
  // par resolveRuntimeFiles() pour décider si mjs_i18n.ts entre dans 'all'.
  // Appelée AVANT scanI18n() dans compile() (bundleRuntime précède scanI18n) :
  // ne dépend PAS de `this.i18nManifestData`, relit le disque directement.
  private hasI18nConfigured(): boolean {
    if (this.i18n !== undefined) return true
    const i18nDir = join(this.sourceDir, 'i18n')
    return existsSync(i18nDir) && statSync(i18nDir).isDirectory()
  }

  // --------------------------------------------------------------------------
  // resolveRuntimeFiles() : sélection des modules du bundle `mjs_core.js`
  // Le CŒUR (4 modules, jamais retirables) est toujours inclus ; les optionnels
  // selon `runtime` ('all', 'core', une liste ; clé absente : ceux que le relevé
  // `used` repère, cf. detectOptionalModules — faits inconnus : tous), avec
  // rétrocompat `minimalRuntime` (≡ 'core'). Pure et testable : retourne la
  // liste ORDONNÉE de fichiers (hors mjs_debug, inséré à part par bundleRuntime)
  // + avertissements ergonomiques non-bloquants + `coreOnly` (aucun optionnel →
  // bundle taille-critique, pas de mjs_debug — ne regarde QUE les optionnels
  // classiques, cf. le calcul de `coreOnly` en fin de méthode).
  //
  // `mjs_vt_presets.ts`, `mjs_title.ts`, `mjs_store.ts` et `mjs_interpolate.ts`,
  // longtemps rattachés au CŒUR d'office, ne le sont PLUS : « on met tout,
  // c'est au build qu'on ne met que ce qu'on détecte ». Deux logiques
  // distinctes : `mjs_vt_presets.ts` suit une règle de CONFIGURATION pure,
  // AUCUN scan — inclus si `router` OU `ujs` est sélectionné (ses deux seuls
  // consommateurs, `µ._mjs_vtApplyPreset`), ou demandé explicitement (`runtime:
  // [..., 'vt_presets']`). `mjs_title.ts`, `mjs_store.ts` (classe `µStore`/
  // `µ.Store`) et `mjs_interpolate.ts` (`µinterpolate`/`µ.interpolate`) sont
  // DÉTECTÉS à l'usage : `used` (le Set rendu par
  // `collectUsedFeatures()`, union des signaux compilés de toutes les unités du tour) doit contenir
  // `'title'`/`'store'`/`'interpolate'` respectivement, ou le module est
  // demandé explicitement (`runtime: [..., 'title'|'store'|'interpolate']`) —
  // SANS argument (API directe, tests existants inclus), faits inconnus = on
  // GARDE. La doctrine « config-driven, pas d'auto-détection par scan de
  // code » (cf. `hasI18nConfigured()` plus bas, pour `mjs_i18n.ts`) reste
  // vraie pour i18n — ces trois-là en sont l'exception assumée, pas un
  // relâchement général de la règle. Aucun autre module (optionnel ou cœur)
  // n'appelle `µ.Store`/`µ.interpolate` en interne aujourd'hui (vérifié,
  // `µspring`/`µsmooth` partagent juste le registre `µ._mjs_interpolatorSet` de
  // mjs_init.ts, sans dépendre du FICHIER mjs_interpolate.ts) : le jour où
  // l'un en dépendrait, sa sélection devrait forcer la présence du dépendant,
  // même principe que `wantsVt` pour `router`/`ujs`.
  //
  // L'entrée utilisateur réelle (mjs.config.json → clé `runtime`) est validée
  // STRICTEMENT en amont (config.ts). Ici on reste défensif pour l'API directe
  // (tests, intégrations) : un nom inconnu est ignoré AVEC avertissement — jamais
  // un crash, jamais un module fantôme (fail-safe).
  // --------------------------------------------------------------------------
  resolveRuntimeFiles(used?: ReadonlySet<string>): { files: string[]; warnings: string[]; infos: string[]; coreOnly: boolean } {
    const warnings: string[] = []
    // les informations de construction (modules optionnels laissés de côté par le repérage) : imprimées par bundleRuntime comme
    // une information, jamais comme un avertissement (ni étiquette `[lint.…]`, ni ligne d'aide)
    const infos: string[] = []
    // Ordre CANONIQUE de concaténation — porte aussi les gardes de patch
    // prototype : mjs_flip DOIT rester APRÈS mjs_element (qui définit µ.Element).
    // mjs_vt_presets (bibliothèque de préréglages @viewTransition) DOIT précéder
    // mjs_router ET mjs_ujs — ses deux consommateurs (routeur = <@view>, UJS =
    // permutation de PAGE) appellent tous deux `µ._mjs_vtApplyPreset` (plus
    // dans CORE, mais reste dans CANONICAL à cette position — sa présence
    // dépend de `wantsVt`, calculé après la sélection, en fin de méthode).
    // mjs_title (@title) reste à sa position historique juste APRÈS
    // mjs_element, comme mjs_flip : le hook d'attache par racine
    // (µ._mjs_titleAttach) est appelé par mjs_element.ts au constructor, mais la
    // garde `typeof µ._mjs_titleAttach === 'function'` le rend robuste à l'ordre —
    // sa présence dépend de `wantsTitle` (même fin de méthode). En 'all'
    // (avec router+ujs, i18n configuré) le résultat reste BYTE-identique à
    // l'historique.
    // mjs_dom.ts (µ._p/µ._tm/µ._def, navigation DOM et enregistrement de balise du code compilé)
    // juste après mjs_init.ts : le code émis pour la racine, pour les branches {if}/{await}/{key} et
    // pour la définition de N'IMPORTE quel composant peut les citer, aucun scan ne saurait donc le
    // rendre optionnel — toujours joint, comme le cœur.
    // mjs_alias.ts (µ._al, alias COURT d'un composant) juste derrière, à la position d'origine de
    // l'aide (elle vivait en fin de mjs_dom.ts) : elle n'est appelée que par le code émis d'un
    // composant qui porte un nom court, jamais par un autre module — seule sa présence compte.
    // mjs_deep.ts/mjs_esc.ts (familles de fonctions `µ._x` détachées de
    // mjs_init.ts) juste après lui, à leur position d'origine : chacune est appelée par du code
    // ÉMIS (mutation profonde, interpolation de `<@head>`/`<@failed>`),
    // jamais par un autre module du runtime — l'ordre n'a donc aucune importance, seule leur
    // présence compte.
    // mjs_autoloader.ts (µ.Autoloader — découverte des balises `mjs-*` du document, import à la
    // demande du fichier haché de chaque composant) : du cœur en 'split', OÙ CHAQUE COMPOSANT EST
    // UN FICHIER À ALLER CHERCHER. En 'bundle' il n'a plus rien à charger — le fichier unique
    // exécute lui-même le `customElements.define` de CHAQUE composant du projet avant de rendre la
    // main, et `µ.paths` n'y pointe que ce même fichier. Retiré du cœur DANS CE SEUL MODE ;
    // `runtime: ['autoloader']` le remet (cf. `wantsByFile` en fin de méthode). La balise `mjs-*`
    // inconnue qu'il rejetait est signalée par le point d'entrée du fichier unique
    // (cf. buildBundleEntry()).
    const CORE = this.jsMode === 'bundle'
      ? ['mjs_init.ts', 'mjs_dom.ts', 'mjs_element.ts']
      : ['mjs_init.ts', 'mjs_dom.ts', 'mjs_autoloader.ts', 'mjs_element.ts']
    // Balises globales/dynamiques et runes détachées du cœur, chacune dans son propre
    // fichier : `mjs_ticker.ts` (µ.Ticker) tôt, avant ses 3 consommateurs possibles
    // (interpolate/spring/smooth) ; `mjs_rare_runes.ts`/`mjs_head.ts`/`mjs_body.ts`/
    // `mjs_dynamic.ts`/`mjs_effect.ts`/`mjs_every.ts` à la position historique de
    // mjs_runes.ts (dont ils viennent) ; `mjs_hydrate.ts`/`mjs_html.ts`/`mjs_slots.ts`/`mjs_on.ts` (patchs `µ.Element.prototype`,
    // même technique que mjs_flip) et `mjs_failed.ts` APRÈS mjs_element.ts. Les 4 blocs
    // structurels du gabarit (`mjs_for.ts`/`mjs_if.ts`/`mjs_key.ts`/`mjs_await.ts`, eux
    // aussi issus de mjs_element.ts) suivent, dans CET ordre : `if` d'abord (base commune
    // à `key`/`await`), puis `key`, puis `for` (indépendant), puis `await` — et TOUS AVANT
    // mjs_flip.ts, qui capture `_mjs_reconcileList` (mjs_for.ts) à son propre chargement.
    const CANONICAL = [
      // mjs_theme.ts juste après mjs_init.ts : sa position d'origine, avant que le bloc
      // n'en soit détaché (le thème embarqué vivait en fin de mjs_init.ts).
      // mjs_page_cache.ts DOIT précéder mjs_router.ts ET mjs_ujs.ts : mjs_ujs.ts construit
      // `µ.pageCache = new µ.LRUCache(10)` à SON PROPRE CHARGEMENT (top-level, pas dans une
      // fonction) — LRUCache doit déjà exister à cet instant.
      // mjs_signals.ts (graphe des signaux) en tête des fichiers qui écrivent l'état (magasins, µ.state, magasin global,
      // composant) : leurs écritures appellent µ._mjs_sigWrite, et rien ne doit précéder la pose de ses fonctions.
      'mjs_init.ts', 'mjs_dom.ts', 'mjs_alias.ts', 'mjs_deep.ts', 'mjs_esc.ts', 'mjs_theme.ts', 'mjs_lazy_css.ts', 'mjs_page_cache.ts', 'mjs_ticker.ts', 'mjs_vt_presets.ts', 'mjs_nav_progress.ts', 'mjs_easing.ts', 'mjs_interpolate.ts', 'mjs_spring.ts', 'mjs_smooth.ts',
      'mjs_signals.ts', 'mjs_store.ts', 'mjs_runes.ts', 'mjs_state.ts', 'mjs_rare_runes.ts', 'mjs_inspect.ts', 'mjs_play.ts', 'mjs_refuse.ts', 'mjs_head.ts', 'mjs_body.ts', 'mjs_dynamic.ts', 'mjs_effect.ts', 'mjs_every.ts', 'mjs_store_globals.ts', 'mjs_types.ts', 'mjs_types_bind.ts', 'mjs_types_select.ts', 'mjs_types_ajax.ts', 'mjs_rules.ts', 'mjs_form.ts', 'mjs_fx.ts',
      ...FX_TOOL_KEYS.map(k => 'mjs_' + k + '.ts'),
      ...FX_KEYS.map(k => 'mjs_' + k + '.ts'), 'mjs_i18n.ts', 'mjs_journal.ts', 'mjs_ajax.ts', 'mjs_socket.ts', 'mjs_schema.ts', 'mjs_optimistic.ts', 'mjs_game.ts', 'mjs_chat.ts', 'mjs_accounts.ts', 'mjs_lobby.ts',
      'mjs_interp.ts', 'mjs_predict.ts', 'mjs_det.ts', 'mjs_lockstep.ts', 'mjs_router.ts',
      'mjs_modal.ts', 'mjs_ujs.ts', 'mjs_form_answers.ts', 'mjs_autoloader.ts', 'mjs_element.ts', 'mjs_load.ts', 'mjs_await_derived.ts', 'mjs_hydrate.ts', 'mjs_html.ts', 'mjs_slots.ts', 'mjs_slot_events.ts', 'mjs_boundary.ts', 'mjs_element_at.ts', 'mjs_adopt_sheet.ts', 'mjs_clone.ts', 'mjs_title.ts', 'mjs_wake.ts', 'mjs_on.ts', 'mjs_emit.ts', 'mjs_context.ts', 'mjs_lifecycle.ts', 'mjs_form_reset.ts', 'mjs_form_associated.ts', 'mjs_chart.ts', 'mjs_layout_variant.ts', 'mjs_destroy_hooks.ts', 'mjs_failed.ts',
      'mjs_if.ts', 'mjs_key.ts', 'mjs_for.ts', 'mjs_for_nested.ts', 'mjs_await.ts', 'mjs_flip.ts',
    ]
    // Exception de nommage : la clé de config PUBLIQUE `runtime: ['vault']` reste
    // inchangée (rétrocompat mjs.config.json), mais le fichier qu'elle sélectionne
    // a été renommé mjs_vault.ts → mjs_store_globals.ts (contenu qui n'a plus rien
    // d'un « vault » depuis longtemps). Sans cette exception, la dérivation
    // générique `mjs_<clé>.ts` chercherait un fichier qui n'existe plus.
    const moduleFile = (m: string) => m === 'vault' ? 'mjs_store_globals.ts' : 'mjs_' + m + '.ts'
    const allOptional = () => new Set(OPTIONAL_RUNTIME_MODULES.map(moduleFile))
    // Fichiers de TOUS les modules DÉTECTÉS (title/vt_presets/store/interpolate et les
    // balises/runes détachées plus récemment) — DÉRIVÉ de DETECTED_CORE_MODULES (config.ts),
    // jamais une 2e liste à maintenir à la main.
    const DETECTED_FILES = new Set(DETECTED_CORE_MODULES.map(moduleFile))

    let selected: Set<string>
    // Noms DÉTECTÉS demandés EXPLICITEMENT (`runtime: [..., 'title'|'vt_presets']`) :
    // jamais dans `selected` (ni CŒUR ni optionnel classique), mais forcent `wantsTitle`/
    // `wantsVt` (et tous les équivalents des autres modules détectés) en fin de méthode
    // quelle que soit la sélection par ailleurs.
    const forced = new Set<string>()
    const rt = this.runtime
    // sans clé `runtime` et avec le relevé du build : seuls les modules optionnels REPÉRÉS (cf. detectOptionalModules) — ni un
    // cœur nu (outils de développement et atelier restent, cf. `bare`), ni tout
    const landmark = rt === undefined && !this.minimalRuntime && used !== undefined
    if (landmark) {
      const found = this.detectOptionalModules(used!)
      selected = new Set([...found].map(moduleFile))
      // la traduction suit la configuration, comme en 'all' (`i18n` ou dossier `i18n/`)
      if (this.hasI18nConfigured()) selected.add('mjs_i18n.ts')
    } else if (rt === undefined) {
      // pas de `runtime` explicite → dérivé de `minimalRuntime` (rétrocompat) ; sans relevé (appel direct), faits inconnus = tout
      selected = this.minimalRuntime ? new Set() : allOptional()
      if (!this.minimalRuntime && !this.hasI18nConfigured()) { selected.delete('mjs_i18n.ts') }
    } else if (rt === 'all') {
      selected = allOptional()
      // mjs_i18n.ts est dans CANONICAL donc dans le cœur de
      // TOUT projet en 'all' par défaut, même sans i18n (+22 Ko constatés) : ça
      // casse l'invariant « all = byte-identique » pour les projets sans i18n.
      // Config-driven, PAS d'auto-détection par scan de code (doctrine du
      // projet) : exclu de 'all' seulement si NI config.i18n NI sourceDir/i18n/
      // n'existent (mêmes signaux que scanI18n()). Sélection EXPLICITE
      // (`runtime: ['i18n', …]`) plus haut/bas ignore ce filtre : l'explicite
      // gagne toujours, même sans dossier i18n/ (fallback runtime déjà inerte).
      if (!this.hasI18nConfigured()) { selected.delete('mjs_i18n.ts') }
    } else if (rt === 'core') {
      selected = new Set()
    } else if (rt.length > 0 && rt.every(m => FX_KEYS.includes(m) || FX_TOOL_KEYS.includes(m))) {
      // un tableau qui ne cite QUE des effets ou des outils d'effets (`runtime: ['fx_neon']`, `['fx_toolup']`, garder un
      // effet au cœur plutôt que dans son propre fichier) : ils s'AJOUTENT au cœur, les modules optionnels restent tous là,
      // comme en 'all' — sinon citer un effet retirerait en silence routeur, liens et requêtes
      selected = this.minimalRuntime ? new Set() : allOptional()
      if (!this.minimalRuntime && !this.hasI18nConfigured()) { selected.delete('mjs_i18n.ts') }
      for (const m of rt) forced.add(moduleFile(m))
    } else {
      selected = new Set()
      for (const m of rt) {
        const file = moduleFile(m)
        // Modules DÉTECTÉS explicites (title/vt_presets/store/interpolate et les balises/
        // runes détachées plus récemment) : traités À PART, AVANT le test CORE.includes
        // (ils n'y sont plus) — voir wantsVt/wantsTitle/wantsStore/wantsInterpolate (et tous
        // les autres) en fin de méthode.
        if (DETECTED_FILES.has(file)) { forced.add(file); continue }
        if (CORE.includes(file)) continue  // déjà dans le cœur, no-op
        if (CANONICAL.includes(file)) { selected.add(file); continue }
        this.lintPush(warnings, 'runtimeModule', t('bundler.index.runtime-module-unknown-ignored', { module: m, modules: OPTIONAL_RUNTIME_MODULES.join(', ') }))
      }
      // Ergonomie : `ujs` pilote la nav via µ.Router/µ.ajax (refs GARDÉES → pas
      // de crash sans eux, mais interception inerte). On informe, on ne force rien.
      if (selected.has('mjs_ujs.ts') && !selected.has('mjs_router.ts')) {
        this.lintPush(warnings, 'runtimeHint', t('bundler.index.runtime-hint-ujs'))
      }
      // Ergonomie : `game` patche MjsSocket.prototype (mjs_game.ts, garde `typeof
      // MjsSocket !== 'undefined'` — jamais un crash sans lui) : sans 'socket', sock.game
      // reste indéfini pour de bon, aucun message ne peut jamais arriver côté client.
      if (selected.has('mjs_game.ts') && !selected.has('mjs_socket.ts')) {
        this.lintPush(warnings, 'runtimeHint', t('bundler.index.runtime-hint-game'))
      }
      // Ergonomie (mjs-ws/chat.ts) — MÊME esprit que 'game' ci-dessus : mjs_chat.ts
      // patche MjsSocket.prototype (garde `typeof MjsSocket !== 'undefined'` — jamais un crash sans
      // lui) : sans 'socket', sock.chat reste indéfini pour de bon, aucune trame chat:* ne peut
      // jamais arriver côté client.
      if (selected.has('mjs_chat.ts') && !selected.has('mjs_socket.ts')) {
        this.lintPush(warnings, 'runtimeHint', t('bundler.index.runtime-hint-chat'))
      }
      // Ergonomie (mjs-ws/accounts.ts) — MÊME esprit que 'chat'/'game'
      // ci-dessus : mjs_accounts.ts patche MjsSocket.prototype (garde `typeof MjsSocket !== 'undefined'`
      // — jamais un crash sans lui) : sans 'socket', sock.account reste indéfini pour de bon.
      if (selected.has('mjs_accounts.ts') && !selected.has('mjs_socket.ts')) {
        this.lintPush(warnings, 'runtimeHint', t('bundler.index.runtime-hint-accounts'))
      }
      // Ergonomie (mjs-ws/lobby.ts) — MÊME esprit que 'chat'/
      // 'accounts' ci-dessus : mjs_lobby.ts patche MjsSocket.prototype (garde `typeof MjsSocket !==
      // 'undefined'` — jamais un crash sans lui) : sans 'socket', sock.lobby reste indéfini pour de
      // bon, aucune trame lobby:* ne peut jamais arriver côté client.
      if (selected.has('mjs_lobby.ts') && !selected.has('mjs_socket.ts')) {
        this.lintPush(warnings, 'runtimeHint', t('bundler.index.runtime-hint-lobby'))
      }
      // Ergonomie — MÊME esprit que 'game' ci-dessus : mjs_schema.ts patche
      // MjsSocket.prototype ET quelques points d'extension de mjs_socket.ts (hello, binaire) pour
      // brancher µschema au réseau. Contrairement à mjs_game.ts, mjs_schema.ts n'est PAS gardé par
      // `typeof MjsSocket !== 'undefined'` — µ.schema()/µ.list()/µ.bits() (registre pur) restent
      // utilisables SEULS, cf. son en-tête — seul le branchement réseau reste inerte sans 'socket'.
      if (selected.has('mjs_schema.ts') && !selected.has('mjs_socket.ts')) {
        this.lintPush(warnings, 'runtimeHint', t('bundler.index.runtime-hint-schema'))
      }
      // Ergonomie — MÊME esprit que 'schema' ci-dessus : mjs_optimistic.ts
      // n'a AUCUNE dépendance dure à MjsSocket (`via` accepte n'importe quelle fonction -> Promise,
      // cf. sa tête de fichier) — reste utilisable SEUL (ex. via: -> fetch(...)) — mais son usage
      // TYPIQUE documenté est sock.request() : sans 'socket', µ.optimistic() reste utilisable mais
      // jamais branché au réseau MJS.
      if (selected.has('mjs_optimistic.ts') && !selected.has('mjs_socket.ts')) {
        this.lintPush(warnings, 'runtimeHint', t('bundler.index.runtime-hint-optimistic'))
      }
      // Ergonomie — MÊME esprit que 'game'/'schema' ci-dessus :
      // mjs_interp.ts/mjs_predict.ts n'ont AUCUNE dépendance dure (pas de patch prototype, cf. leurs
      // têtes de fichier), mais n'ont RIEN à observer sans une poignée sock.game() — 'game' absent
      // rend µ.interp()/µ.predict() inertes en pratique (aucun `partie` à leur passer).
      if (selected.has('mjs_interp.ts') && !selected.has('mjs_game.ts')) {
        this.lintPush(warnings, 'runtimeHint', t('bundler.index.runtime-hint-interp'))
      }
      if (selected.has('mjs_predict.ts') && !selected.has('mjs_game.ts')) {
        this.lintPush(warnings, 'runtimeHint', t('bundler.index.runtime-hint-predict'))
      }
      // Ergonomie — MÊME esprit que 'interp'/'predict' ci-
      // dessus : mjs_lockstep.ts n'a AUCUNE dépendance dure (patron 'schema'), mais n'a RIEN à piloter
      // sans une poignée sock.game() ('game' absent = µ.lockstep() inerte en pratique), NI de graine
      // déterministe sans µ.random (mjs_det.ts, module 'det' — garde `typeof µ.random === 'function'`
      // à l'exécution, cf. mjs_lockstep.ts tête de fichier : jamais un crash au CHARGEMENT, mais
      // µ.lockstep resterait indéfini pour de bon).
      if (selected.has('mjs_lockstep.ts') && !selected.has('mjs_game.ts')) {
        this.lintPush(warnings, 'runtimeHint', t('bundler.index.runtime-hint-lockstep-game'))
      }
      if (selected.has('mjs_lockstep.ts') && !selected.has('mjs_det.ts')) {
        this.lintPush(warnings, 'runtimeHint', t('bundler.index.runtime-hint-lockstep-det'))
      }
    }
    // Une appli qui se sert de la traduction (`µt`, `@i18n`) dont la sélection explicite n'embarque pas 'i18n' (liste qui l'omet, `'core'`) :
    // µ.t resterait indéfini et le premier texte traduit ferait planter le rendu. La liste explicite gagne toujours (rien n'est ajouté) : on refuse
    // la construction et on dit quoi écrire. Sans relevé de l'usage (`used` absent, appel direct), prudence : refusé aussi
    if (rt !== undefined && rt !== 'all' && !selected.has('mjs_i18n.ts') && this.hasI18nConfigured() && (used === undefined || used.has(I18N_USED))) {
      if (rt === 'core') throw new Error(t('bundler.index.runtime-no-i18n-core'))
      throw new Error(t('bundler.index.runtime-no-i18n-list', { list: '[' + [...rt, 'i18n'].map(m => `"${m}"`).join(', ') + ']' }))
    }
    // L'atelier /__mjs/theme est compilé à la volée par le serveur de développement : aucun build ne le voit, et il partage
    // le cœur de l'application. Ce que son code compilé appelle (mutations profondes, listes, blocs {if}, crochets de vie)
    // est donc joint à tout build de développement qui n'est pas un cœur nu, comme le panneau d'inspection — et jamais en
    // production, où l'atelier n'est pas servi. Passe par `forced` : aucune autre ligne de la méthode n'en dépend
    // un cœur NU : `'core'`, une liste sans module optionnel, `minimalRuntime` — jamais le repérage, qui garde les outils de développement
    const bare = !landmark && selected.size === 0
    if (!this.isProd() && !bare) for (const f of THEME_VIEWER_RUNTIME) forced.add(f)
    // Conditions AJOUTÉES au filtre, indépendantes de `selected` (donc de
    // `coreOnly`, qui ne regarde QUE les optionnels classiques — cf. commentaire en tête de
    // méthode) : wantsVt = forcé explicitement, OU 'router'/'ujs' sélectionné (config pure) ;
    // le reste = forcé explicitement, OU faits INCONNUS (`used === undefined`, API directe
    // sans scan), OU le scan (`collectUsedFeatures()`, appelé par `bundleRuntime()`) a trouvé
    // le nom correspondant.
    // sans clé `runtime`, les rideaux ne suivent plus la seule présence du routeur : une transition écrite (`:viewTransition`, `:vt`,
    // réglage `viewTransition`) ou la navigation vers le serveur (cf. navServer) ; une liste écrite et les faits inconnus les gardent
    const wantsVt          = forced.has('mjs_vt_presets.ts') || ((selected.has('mjs_router.ts') || selected.has('mjs_ujs.ts')) && (!landmark || used === undefined || used.has(VT_USED) || used.has(OPAQUE_MU) || this.viewTransition !== undefined || this.navServer(used)))
    // la barre de navigation : même règle de configuration pure — ses deux consommateurs, le routeur
    // et les liens/formulaires (mjs_ujs.ts)
    const wantsNavProgress = forced.has('mjs_nav_progress.ts') || selected.has('mjs_router.ts') || selected.has('mjs_ujs.ts')
    const wantsTitle       = forced.has('mjs_title.ts') || used === undefined || used.has('title')
    // le réveil paresseux (`@wake` écrit sur la balise d'un composant : attribut `mjs-wake`, mjs_wake.ts) : même règle que les bulles
    const wantsWake        = forced.has('mjs_wake.ts') || used === undefined || used.has('wake')
    // wantsTheme : DÉTECTÉ (used.has('theme'), cf. collectUsedFeatures/scanCompiledFeatures
    // pour le CSS/JS compilé + le signal fichier `*.theme.mjs`), OU FORCÉ, OU consommateur
    // sélectionné — VÉRIFIÉ par grep `var\(--mjs-` dans src/runtime/*.ts (mjs_modal.ts/
    // mjs_title.ts lisent RÉELLEMENT une des 8 variables canoniques ; mjs_page_cache.ts/
    // mjs_vt_presets.ts/mjs_devpanel.ts ont chacun leur propre espace `--mjs-<module>-*`, aucun
    // des trois n'en lit une — écartés de cette liste, cf. bandeau de mjs_theme.ts). `wantsTitle`
    // déjà calculé juste au-dessus le couvre pour 'title' (forcé ou détecté, mêmes règles).
    const wantsTheme       = forced.has('mjs_theme.ts') || used === undefined || used.has('theme') || selected.has('mjs_modal.ts') || wantsTitle
    const wantsStore       = forced.has('mjs_store.ts') || used === undefined || used.has('store')
    // Store global (`µ.store`, `µ._storeDeclare`, mjs_store_globals.ts) : module optionnel `vault`, mais
    // un module qui lit ou écrit `µlang` en émet la déclaration de la clé cachée — c'est le cas des
    // modules cœur à libellé. Détecté seulement sur un scan (jamais sur des faits inconnus : la
    // sélection par défaut le porte déjà, et `runtime: []` en API directe reste un cœur nu).
    // La traduction (mjs_i18n.ts) en dépend aussi : la langue voulue (`?lang=`, préférence mémorisée, navigateur) et
    // la bascule du démarrage passent par la clé cachée `__mjsLang` et son guetteur. Elle l'emporte donc avec elle :
    // une liste `runtime` qui nomme 'i18n' sans 'vault' (`["hydrate", "i18n"]`, celle que la doc recommande) n'est pas
    // une appli dont la langue voulue est ignorée
    // Un composant qui lit `µres` (<@@field> : `µres.errors`) l'emmène aussi : sans lui, une liste `runtime` qui omet 'vault' plantait au
    // premier rendu du champ (le sac `µ.res` n'existait pas)
    const wantsStoreGlobals = selected.has('mjs_i18n.ts') || (used !== undefined && (used.has('lang') || used.has(RES_READ)))
    const wantsInterpolate = forced.has('mjs_interpolate.ts') || used === undefined || used.has('interpolate')
    // Balises globales/dynamiques : chacune détectée par son propre nom (voir
    // collectUsedFeatures). `wantsHead`/`wantsBody`/`wantsDynamic` alimentent EN
    // PLUS `wantsEffect` juste plus bas : les 3 macros émettent elles-mêmes un `µeffect =>`
    // autour de leur appel runtime, aucun scan séparé n'est nécessaire pour cette dépendance.
    const wantsHead      = forced.has('mjs_head.ts') || used === undefined || used.has('head')
    const wantsBody      = forced.has('mjs_body.ts') || used === undefined || used.has('body')
    const wantsDynamic   = forced.has('mjs_dynamic.ts') || used === undefined || used.has('dynamic')
    const wantsRareRunes = forced.has('mjs_rare_runes.ts') || used === undefined || used.has('rare_runes')
    const wantsInspect   = forced.has('mjs_inspect.ts') || used === undefined || used.has('inspect')
    const wantsPlay      = forced.has('mjs_play.ts') || used === undefined || used.has('play')
    // champ nombre lié dont la saisie est refusée (mjs_refuse.ts) : le gestionnaire de saisie compilé d'un
    // `value=!{$x}` au type possiblement `number` l'appelle ; son rappel dans `_set` est gardé par un champ
    // que seul cet appel pose — détecté DIRECTEMENT, aucun forçage
    const wantsRefuse    = forced.has('mjs_refuse.ts') || used === undefined || used.has('refuse')
    // clic et survol du contenu glissé (mjs_slot_events.ts) : le routeur d'événements d'un composant les appelle
    // quand l'événement vient d'hors de son arbre, ce que seul un `<slot>` de son gabarit rend possible — détecté
    // DIRECTEMENT (un `<slot>` compilé, features.ts), aucun forçage
    const wantsSlotEvents = forced.has('mjs_slot_events.ts') || used === undefined || used.has('slot_events')
    // entrée/sortie de survol (mjs_boundary.ts) : `_mjs_bindEvents` n'y recourt que pour les quatre événements
    // `pointerenter`/`pointerleave`/`mouseenter`/`mouseleave` écrits dans un gabarit — détecté DIRECTEMENT, aucun forçage
    const wantsBoundary  = forced.has('mjs_boundary.ts') || used === undefined || used.has('boundary')
    const wantsOn        = forced.has('mjs_on.ts') || used === undefined || used.has('on')
    // Mutations PROFONDES (`µ._mjs_deepSet`/`_mjs_deepCall`/`_mjs_deepDelete`/`_mjs_makeDeepProxy`,
    // mjs_deep.ts) : appelées par le seul code émis au niveau du composant (suiveur de chemins,
    // rune `µproxy`), jamais par un autre module du runtime — détectées DIRECTEMENT.
    const wantsDeep      = forced.has('mjs_deep.ts') || used === undefined || used.has('deep')
    // `_mjs_updHtml` (interpolation brute `{{…}}`) : appelée par le seul code émis au niveau du
    // composant, jamais par un autre module du runtime — détectée DIRECTEMENT, aucun forçage.
    const wantsHtml      = forced.has('mjs_html.ts') || used === undefined || used.has('html')
    // `_mjs_injectSlots` (slots indexés) : appelée par le seul constructeur compilé d'un composant qui
    // écrit `<@slot` — détectée DIRECTEMENT, aucun forçage.
    const wantsSlots     = forced.has('mjs_slots.ts') || used === undefined || used.has('slots')
    const wantsEvery     = forced.has('mjs_every.ts') || used === undefined || used.has('every')
    const wantsFailed    = forced.has('mjs_failed.ts') || used === undefined || used.has('failed')
    // wantsEffect : détecté DIRECTEMENT (µeffect/@persist/µdebug $x/<@window scrollX|scrollY>,
    // cf. collectUsedFeatures) OU FORCÉ par <@head>/<@body>/<@html>/<@element>/<@module>, qui
    // s'appuient tous sur `µ.effect` en silence (aucun des deux ne laisse le mot « effect »
    // dans le source du projet).
    const wantsEffect = forced.has('mjs_effect.ts') || used === undefined || used.has('effect') || wantsHead || wantsBody || wantsDynamic
    // le graphe des signaux (mjs_signals.ts) : avec une valeur dérivée précise, dont le calcul note ses lectures (`µ._mjs_sigRead(`, SIG_READS ; une
    // valeur à l'horloge ne s'en sert pas) ou un reffet (wantsEffect, qui
    // compte ceux que portent <@head>/<@body>/<@html>/<@element>/<@module>) — détecté DIRECTEMENT, aucun nom dans `runtime`, aucun forçage ;
    // faits inconnus : il part. Les écritures du cœur qui le servent (blocs `<signals>`) partent avec lui (cf. bundleRuntime)
    const wantsSignals = used === undefined || used.has(SIG_READS) || wantsEffect
    // wantsTicker : détecté DIRECTEMENT, OU FORCÉ dès que spring/smooth/interpolate est du
    // bundle — les trois appellent `µ.Ticker.add(...)` sans aucune garde (cf. mjs_ticker.ts).
    const wantsTicker = forced.has('mjs_ticker.ts') || used === undefined || used.has('ticker') || wantsInterpolate || selected.has('mjs_spring.ts') || selected.has('mjs_smooth.ts')
    // Les 4 blocs structurels (`{for}`/`{if}`/`{key}`/`{await}`) — briques les plus
    // élémentaires du gabarit, mêmes garanties fail-safe que le reste : jamais un faux négatif
    // (used === undefined OU la forme SOURCE trouvée par le scan). `wantsKey`/`wantsAwait`
    // FORCENT wantsIf EN PLUS : `_mjs_updKey` (mjs_key.ts) appelle `_mjs_tryReviveDying`/
    // `_mjs_resetNestedMemos`, `_mjs_updAwait` (mjs_await.ts) appelle `_mjs_updIf` — les deux vivent
    // dans mjs_if.ts. `wantsFor` est EN PLUS forcé dès que `flip` est du bundle (`selected`,
    // optionnel classique) : `mjs_flip.ts` capture `_mjs_reconcileList` (mjs_for.ts) à son PROPRE
    // chargement, même raison que `wantsTicker` forcé par spring/smooth ci-dessus.
    // `_mjs_updList` (mjs_for_nested.ts) : la variante d'un `{for}` dans une autre liste ou dans une
    // branche `{await}` — détectée DIRECTEMENT sur l'appel émis. Elle appelle
    // `_mjs_reconcileList` (mjs_for.ts) sans garde : elle FORCE donc `wantsFor` juste en dessous,
    // pour le cas d'une demande explicite `runtime: ['for_nested']` (un projet qui écrit un
    // `{for}` imbriqué écrit forcément `{for `, déjà détecté).
    const wantsForNested = forced.has('mjs_for_nested.ts') || used === undefined || used.has('for_nested')
    const wantsFor   = forced.has('mjs_for.ts') || used === undefined || used.has('for') || selected.has('mjs_flip.ts') || wantsForNested
    const wantsKey   = forced.has('mjs_key.ts') || used === undefined || used.has('key')
    const wantsAwait = forced.has('mjs_await.ts') || used === undefined || used.has('await')
    const wantsIf    = forced.has('mjs_if.ts') || used === undefined || used.has('if') || wantsKey || wantsAwait
    // `_mjs_emit` : self-contained (aucune méthode du cœur ne l'appelle elle-même), détecté
    // DIRECTEMENT (µemit/@emit.NOM/@click.emit.NOM, cf. collectUsedFeatures) — aucun forçage.
    const wantsEmit  = forced.has('mjs_emit.ts') || used === undefined || used.has('emit')
    // `µ._mjs_fetchLazyCss` : AUCUN scan — signal de CONFIG pure (comme `wantsVt` pour
    // router/ujs), `this.cssMode` connu dès l'appel (pas besoin d'attendre
    // `this.lazyStyleUrls`, rempli PLUS TARD dans le pipeline, étape 2 — cf.
    // `finalizeLazyStyles`). `css: 'lazy'` sans aucune feuille partagée réellement
    // paresseuse au final n'écrirait pas `µ._cssLazy` : embarquer quand même est le seul
    // sens sûr (faux positif accepté, jamais l'inverse).
    const wantsLazyCss = forced.has('mjs_lazy_css.ts') || this.cssMode === 'lazy'
    // Échappement HTML (`µ._esc`, mjs_esc.ts) : détecté DIRECTEMENT (une interpolation dans un
    // `<@head>` ou dans le repli d'un `<@failed>` émet l'appel), OU joint D'OFFICE dans un build
    // de DÉVELOPPEMENT non nu — mjs_devinspect.ts/mjs_devpanel.ts l'appellent sans garde pour
    // leur propre affichage, et ces trois-là ne sont insérés qu'aux MÊMES conditions
    // (`!coreOnly && !isProd()`, cf. bundleRuntime). `!bare` ≡ `!coreOnly`, calculé
    // ici comme en fin de méthode.
    const wantsEsc = forced.has('mjs_esc.ts') || used === undefined || used.has('esc') || (!this.isProd() && !bare)
    // Hydratation SSR par adoption (`_mjs_hydrate` + les 3 approches, mjs_hydrate.ts) : AUCUN
    // scan — signal de CONFIG pure, comme `wantsLazyCss` juste au-dessus. Le bloc `render` dit
    // le mode de chaque page ; seuls `ssr:markers`/`ssr:positional`/`ssr:diff` adoptent le DOM
    // du serveur. `csr`/`prerender` n'ont rien à adopter, `ssr`/`ssr:replace` (défaut) jette la
    // photo serveur et reconstruit la vue : aucun des trois n'appelle ces méthodes. Un serveur
    // qui rend par l'API SANS bloc `render` (ou une page qui demande un mode d'hydratation par
    // en-tête HTTP sur une route configurée `ssr`) le réclame par `runtime: ['hydrate']` — sans
    // lui, le cœur avertit une fois et reconstruit la vue (cf. `_mjs_mount`, mjs_element.ts).
    const wantsHydrate = forced.has('mjs_hydrate.ts') || this.hydrateWanted()
    // `µ.Autoloader` : AUCUN scan — signal de MODE pur (cf. le bandeau de `CORE` en tête de
    // méthode). En 'split' il est DANS le cœur, cette valeur n'y est jamais consultée ; en
    // 'bundle' il n'entre que sur demande EXPLICITE (`runtime: ['autoloader']`).
    const wantsAutoloader = forced.has('mjs_autoloader.ts')
    // Cache de pages (LRUCache/_mjs_isPageCached/_mjs_destroyEvictedTree/_mjs_routeErrorCss) : AUCUN
    // scan — signal de config pure, comme `wantsVt`. `router`/`ujs` en dépendent tous les deux
    // (mjs_ujs.ts construit `new µ.LRUCache(10)` À SON CHARGEMENT, sans garde) ; `modal` est
    // inclus aussi (faux positif accepté sur LRUCache si 'modal' est seul). Les libellés
    // (_mjs_label/_mjs_labelLang) vivent dans le cœur (mjs_init.ts) : les modules cœur les lisent.
    const wantsPageCache = forced.has('mjs_page_cache.ts') || selected.has('mjs_router.ts') || selected.has('mjs_ujs.ts') || selected.has('mjs_modal.ts')
    // Crochets de cycle de vie (runes µmount/µawake/µsleep/µdestroy/µurlChange/µfailed nu, balises
    // globales qui s'attachent par `@_mjs_hook`) : détecté DIRECTEMENT, OU FORCÉ par un appelant
    // de l'API de destruction — `every` (µ.every appelle `_mjs_onDestroy`/`_mjs_onSleep`/`_mjs_onAwake` SANS
    // garde `typeof`), `interpolate` (le composant qui reçoit un interpolateur en devient le
    // propriétaire, `_mjs_attachInvalidator`), `smooth`/`socket` (option `owner`) et le cache de pages
    // (l'éviction appelle `_mjs_runDestroyCallbacks`). Chez ces quatre-là la garde `typeof` évite le
    // crash, pas la fuite : sans ce fichier, rien n'est plus défait à la destruction.
    // l'objet formulaire (mjs_form.ts) aussi : un composant léger y retire à sa destruction ses écouteurs posés sur l'arbre qui le contient
    const wantsLifecycle = forced.has('mjs_lifecycle.ts') || used === undefined || used.has('lifecycle') || wantsEvery || wantsInterpolate || selected.has('mjs_smooth.ts') || selected.has('mjs_socket.ts') || wantsPageCache || forced.has('mjs_form.ts') || used.has('form')
    // Contexte §/§§ : self-contained (jamais appelé par le cœur lui-même — les deux
    // compteurs qu'il touche, `_mjs_rctx_cache`/`µ._mjs_rctxEpoch`, restent lus/écrits par
    // connectedCallback/disconnectedCallback SANS passer par ce fichier), détecté DIRECTEMENT.
    const wantsContext = forced.has('mjs_context.ts') || used === undefined || used.has('context')
    // `µ.state` (mjs_state.ts) : la rune publique, détectée sur l'appel écrit par le projet (`.state` dans
    // le code compilé) — ET jointe d'office avec ceux du runtime qui l'appellent : le contexte §§
    // (sans garde), le store global (µ.nav, µ.res, µ._mjs_env), le routeur (µ.url) et les modules de
    // jeu/messagerie/connexion/lissage, qui en bâtissent un état réactif. Ils partent avec `used === undefined`
    // dans tous les cas où le fichier part lui-même.
    const MODULES_WITH_STATE = ['mjs_router.ts', 'mjs_smooth.ts', 'mjs_socket.ts', 'mjs_game.ts', 'mjs_chat.ts', 'mjs_lobby.ts', 'mjs_accounts.ts', 'mjs_interp.ts', 'mjs_predict.ts', 'mjs_lockstep.ts', 'mjs_store_globals.ts']
    // l'objet formulaire (mjs_form.ts) : la rune `µform(@)` écrite par le projet — détectée directement ; il bâtit un état réactif (µ.state)
    // et lit les règles en schémas standard, qu'il entraîne (et, par elles, le contrôle des types)
    const wantsForm  = forced.has('mjs_form.ts') || used === undefined || used.has('form')
    // les réponses du serveur rangées par formulaire (mjs_form_answers.ts) : une balise form écrite par l'application, un lecteur (<@@field>,
    // détecté par `µ._mjs_formView` qu'il écrit, ou µform) et la navigation qui envoie les formulaires — sans l'un des trois, rien à ranger
    // ni à lire (une case, un nombre, un éditeur du cœur ne lisent pas les réponses) ; il bâtit un état réactif (µ.state)
    const wantsFormAnswers = selected.has('mjs_ujs.ts') && (forced.has('mjs_form_answers.ts') || used === undefined || (used.has('form_tag') && (used.has('form_view') || used.has('form'))))
    const wantsState = forced.has('mjs_state.ts') || used === undefined || used.has('state') || wantsContext || wantsStoreGlobals || wantsForm || wantsFormAnswers || MODULES_WITH_STATE.some(f => selected.has(f))
    // le registre des dépendances de l'état partagé (mjs_runes.ts : `µ._mjs_registerUniversalDep`, `µ._mjs_notifyUniversalChange`,
    // `µ._mjs_cleanupUniversalDeps`) : ses seuls appelants sont `µ.state` (mjs_state.ts) et les stores (mjs_store.ts) — le cœur
    // n'appelle que le nettoyage, sous garde `typeof`. Il les suit, aucun scan à part
    const wantsRunes = forced.has('mjs_runes.ts') || used === undefined || wantsState || wantsStore
    // Variants de mise en page nommés (tail de _mjs_applyLayout) : détecté par la DÉCLARATION
    // (`<style name="…">` dans une source, fichier `<module>.<nom>.css` déposé dans le dossier de
    // sortie) ou par les mots `layout=`/`template=` — la demande seule peut venir d'une page que
    // le build ne lit pas, cf. collectUsedFeatures.
    const wantsLayoutVariant = forced.has('mjs_layout_variant.ts') || used === undefined || used.has('layout_variant')
    // Chemin LENT de destruction (transitions/@attach/@this=!/@flip) : détecté par les 5 SEULS
    // émetteurs compilateur de `hasDestroyHooks = true` — jamais de forçage nécessaire (aucun
    // autre module optionnel ne pose de transitions/teardowns lui-même ; `mjs_flip.ts`, seul
    // suspect, ne référence ni `_mjs_dying` ni `_mjs_destroyWithHooks`, vérifié).
    const wantsDestroyHooks = forced.has('mjs_destroy_hooks.ts') || used === undefined || used.has('destroy_hooks')
    // `µ._al` (alias COURT d'une balise) : appelée par le seul code émis d'un composant qui porte un
    // nom court, jamais par un autre module du runtime — détectée DIRECTEMENT, aucun forçage. Le nom
    // reste RÉSERVÉ au raccourcisseur même quand le module n'est pas du bundle (cf. CORE_HELPER_NAMES,
    // bundler/minify.ts) : rien ne doit pouvoir le donner à une propriété interne portée par µ.
    const wantsAlias = forced.has('mjs_alias.ts') || used === undefined || used.has('alias')
    // la liaison d'une <@@select> à une variable de règle (mjs_types_select.ts) : détectée DIRECTEMENT sur les appels `µ._mjs_tpick(` et
    // `µ._mjs_tshow(` que le compilateur n'écrit que pour une telle liste ; elle lit les types, qu'elle entraîne
    const wantsTypesSelect = forced.has('mjs_types_select.ts') || used === undefined || used.has('types_select')
    // la réponse d'un appel µajax contrôlée par `type: Reward[]` (mjs_types_ajax.ts) : détectée DIRECTEMENT sur `µ._mjs_tajax(`, que le
    // compilateur n'écrit que pour un tel appel ; elle lit les types, qu'elle entraîne
    const wantsTypesAjax = forced.has('mjs_types_ajax.ts') || used === undefined || used.has('types_ajax')
    // types et valeurs permises (mjs_types.ts) : appelé par le cœur (`_set`, mutations profondes,
    // stores) SEULEMENT derrière une règle posée par un composant qui écrit un `<vars>` — détecté
    // directement dans son code compilé, aucun forçage
    // les règles en schémas standard (mjs_rules.ts) : la rune `µrules(@)` écrite par le projet — détectée directement ; elle lit le contrôle
    // des types, qu'elle entraîne (un composant sans <vars> n'a que des règles vides)
    const wantsRules = forced.has('mjs_rules.ts') || used === undefined || used.has('rules') || wantsForm
    // le gestionnaire de l'appli (`µtypes.onError`) ou la µTypeError nommés suffisent : `µ.types` doit exister
    const wantsTypes = forced.has('mjs_types.ts') || used === undefined || used.has('types') || wantsRules || wantsTypesSelect || wantsTypesAjax || used.has(TYPES_HARD)
    // effets `*nom` (mjs_fx.ts, le moteur) et le fichier de chaque effet ÉCRIT dans un gabarit —
    // détectés directement dans le code compilé (`µ._mjs_fx(this, _mjs_fxn, "nom", …)`)
    const wantsFx = forced.has('mjs_fx.ts') || used === undefined || used.has('fx')
    const wantsFxFiles: Record<string, boolean> = {}
    for (const k of FX_KEYS) {
      const f = 'mjs_' + k + '.ts'
      wantsFxFiles[f] = forced.has(f) || used === undefined || used.has(k)
    }
    // ce qu'écrit et rend un champ lié à une variable de règle (mjs_types_bind.ts) : lu par la liaison d'une <@@select> à une variable de
    // règle et par le garde `*guard` (mjs_fx_guard.ts) — pour lui, seulement quand l'appli a des types : sans règle, il ne l'appelle pas
    const wantsTypesBind = wantsTypesSelect || (wantsTypes && !!wantsFxFiles['mjs_fx_guard.ts'])
    // le moteur qui joue les transitions (mjs_easing.ts : _mjs_whenLayouted, _mjs_playTransition, _mjs_runTransition, µ.anim) est celui du
    // module optionnel `easing`, que `runtime` le nomme ou non ; or le code émis pour `@in`/`@out`/`@transition` et le fichier des
    // transitions (mjs_fx_transition.ts) l'appellent, faute de quoi l'entrée échoue et la sortie est sautée : il suit ce fichier. Sur
    // un scan seulement (jamais sur des faits inconnus : la sélection par défaut le porte déjà, et `runtime: []` en API directe reste
    // un cœur nu)
    const wantsEasing = used !== undefined && wantsFxFiles['mjs_fx_transition.ts']
    // l'élément sous un point (mjs_element_at.ts) : le code écrit par le projet (`µ.elementAt(`) et les trois effets en
    // direct qui l'appellent (*follow, *heatmap, *cursors) — leurs fichiers l'entraînent, qu'ils soient au cœur ou
    // dans leur propre fichier en construction découpée
    const wantsElementAt = forced.has('mjs_element_at.ts') || used === undefined || used.has('element_at') || ['mjs_fx_follow.ts', 'mjs_fx_heatmap.ts', 'mjs_fx_cursors.ts'].some(f => wantsFxFiles[f])
    // coller une feuille dans l'ombre d'un composant (mjs_adopt_sheet.ts) : seul le code écrit par le projet (`µ.adoptSheet(`) l'appelle, aucun forçage
    const wantsAdoptSheet = forced.has('mjs_adopt_sheet.ts') || used === undefined || used.has('adopt_sheet')
    // copier un composant avec son état (mjs_clone.ts) : le code écrit par le projet (`µclone el`, `µ.clone(`) l'appelle, et la piste des enfants de *marquee,
    // dont la copie d'un composant est son miroir vivant — seulement si cette piste part dans ce build (cf. sortedEffect : une appli qui ne fait défiler que du
    // texte ne l'a pas) ; aucun forçage
    // le magasin qui se charge seul (mjs_load.ts) : seul le code écrit par le projet (`µload(url)`, `µ.load(`) l'appelle, aucun forçage ; il fait sa
    // requête par µ.ajax (emmené par le repérage, nommé par un avis quand une liste `runtime` l'oublie) et se pose APRÈS mjs_element.ts (il enveloppe
    // `_set` et `_mjs_setComputed` du prototype)
    const wantsLoad = forced.has('mjs_load.ts') || used === undefined || used.has('load')
    // la valeur dérivée qui attend (mjs_await_derived.ts) : seul le compilateur l'écrit, pour une dérivée dont l'expression attend ; posée
    // APRÈS mjs_element.ts (elle enveloppe `_mjs_invalidate` du prototype)
    const wantsAwaitDerived = forced.has('mjs_await_derived.ts') || used === undefined || used.has('await_derived')
    // l'avis seulement quand µload est vu ou demandé : sans relevé (appel direct), le module part par prudence, sans rien affirmer
    if ((forced.has('mjs_load.ts') || (used !== undefined && used.has('load'))) && !selected.has('mjs_ajax.ts')) this.lintPush(warnings, 'runtimeHint', t('bundler.index.runtime-hint-load'))
    const wantsClone = forced.has('mjs_clone.ts') || used === undefined || used.has('clone') || (!!wantsFxFiles['mjs_fx_marquee.ts'] && this.effectCalls('mjs_fx_marquee.ts', used, '_mjs_mirrorOf'))
    // la remise à zéro d'un formulaire, écrite une fois pour les modules de saisie du cœur (mjs_form_reset.ts) : détectée DIRECTEMENT sur l'appel
    // `µ._mjs_formReset(` que ces modules écrivent à leur montage — aucun forçage, aucune dépendance à `ujs`
    const wantsFormReset = forced.has('mjs_form_reset.ts') || used === undefined || used.has('form_reset')
    // le socle des composants associés au formulaire (mjs_form_associated.ts) : détecté DIRECTEMENT sur l'appel `µ._mjs_formClass(` que le
    // compilateur écrit pour un composant `@formAssociated` — aucun forçage
    const wantsFormAssociated = forced.has('mjs_form_associated.ts') || used === undefined || used.has('form_associated')
    // les calculs des graphiques (mjs_chart.ts) : détectés DIRECTEMENT sur `µ._mjs_chart` que les modules de graphiques du cœur écrivent — aucun
    // forçage, aucun nom dans `runtime` : une application sans graphique ne les reçoit jamais
    const wantsChart = used === undefined || used.has('chart')
    // les outils partagés des effets (mjs_fx_tool<nom>.ts, bundler/fx-tools.ts) : seulement ceux que le code des effets de la page appelle, tel
    // qu'il part dans ce build (le fichier trié en production, entier en développement : cf. effectSource), au cœur comme dans son propre
    // fichier (un effet nommé à l'exécution, `fx: $effet`, peut être n'importe lequel de ceux qui se nomment : tous les fichiers partent alors
    // en entier et les outils de ceux-là viennent) ; demandés par leur nom (`runtime: ['fx_toolbox']`), ils viennent avec ce qu'ils demandent
    // et avec le moteur des effets (µ._mjs_dom) ; en 'all', ils viennent tous
    const named      = used !== undefined && used.has(FX_NAMED)
    const asked      = FX_TOOL_KEYS.filter(k => forced.has('mjs_' + k + '.ts'))
    const inPage     = (k: string) => (named && FX_NAMEABLE_KEYS.includes(k)) || !!wantsFxFiles['mjs_' + k + '.ts']
    const called     = used === undefined ? undefined : this.fxToolsCalledBy(FX_KEYS.filter(inPage), used)
    const wantsTools = fxToolsWanted(inPage, FX_TOOLS, asked, called)
    const wantsByFile: Record<string, boolean> = {
      ...wantsFxFiles,
      ...Object.fromEntries(Object.keys(FX_TOOLS).map(k => ['mjs_' + k + '.ts', forced.has('mjs_' + k + '.ts') || used === undefined || wantsTools.has(k)])),
      'mjs_fx.ts':          wantsFx || Object.values(wantsFxFiles).some(Boolean) || asked.length > 0,
      'mjs_easing.ts':      wantsEasing,
      'mjs_autoloader.ts':  wantsAutoloader,
      'mjs_vt_presets.ts':  wantsVt,
      'mjs_nav_progress.ts': wantsNavProgress,
      'mjs_title.ts':       wantsTitle,
      'mjs_wake.ts':        wantsWake,
      'mjs_theme.ts':       wantsTheme,
      'mjs_store.ts':       wantsStore,
      'mjs_store_globals.ts': wantsStoreGlobals,
      'mjs_interpolate.ts': wantsInterpolate,
      'mjs_head.ts':        wantsHead,
      'mjs_body.ts':        wantsBody,
      'mjs_dynamic.ts':     wantsDynamic,
      'mjs_rare_runes.ts':  wantsRareRunes,
      'mjs_inspect.ts':     wantsInspect,
      'mjs_play.ts':        wantsPlay,
      'mjs_refuse.ts':      wantsRefuse,
      'mjs_slot_events.ts': wantsSlotEvents,
      'mjs_boundary.ts':    wantsBoundary,
      'mjs_element_at.ts':  wantsElementAt,
      'mjs_adopt_sheet.ts': wantsAdoptSheet,
      'mjs_clone.ts':       wantsClone,
      'mjs_load.ts':        wantsLoad,
      'mjs_await_derived.ts': wantsAwaitDerived,
      'mjs_form_reset.ts':  wantsFormReset,
      'mjs_form_associated.ts': wantsFormAssociated,
      'mjs_chart.ts':       wantsChart,
      'mjs_on.ts':          wantsOn,
      'mjs_alias.ts':       wantsAlias,
      'mjs_types.ts':       wantsTypes,
      'mjs_types_bind.ts':  wantsTypesBind,
      'mjs_types_select.ts': wantsTypesSelect,
      'mjs_types_ajax.ts':  wantsTypesAjax,
      'mjs_rules.ts':       wantsRules,
      'mjs_form.ts':        wantsForm,
      'mjs_form_answers.ts': wantsFormAnswers,
      'mjs_deep.ts':        wantsDeep,
      'mjs_esc.ts':         wantsEsc,
      'mjs_html.ts':        wantsHtml,
      'mjs_slots.ts':       wantsSlots,
      'mjs_effect.ts':      wantsEffect,
      'mjs_signals.ts':     wantsSignals,
      'mjs_every.ts':       wantsEvery,
      'mjs_ticker.ts':      wantsTicker,
      'mjs_failed.ts':      wantsFailed,
      'mjs_for.ts':         wantsFor,
      'mjs_for_nested.ts':  wantsForNested,
      'mjs_if.ts':          wantsIf,
      'mjs_key.ts':         wantsKey,
      'mjs_await.ts':       wantsAwait,
      'mjs_emit.ts':        wantsEmit,
      'mjs_lazy_css.ts':    wantsLazyCss,
      'mjs_hydrate.ts':     wantsHydrate,
      'mjs_page_cache.ts':  wantsPageCache,
      'mjs_context.ts':     wantsContext,
      'mjs_state.ts':       wantsState,
      'mjs_runes.ts':       wantsRunes,
      'mjs_lifecycle.ts':   wantsLifecycle,
      'mjs_layout_variant.ts': wantsLayoutVariant,
      'mjs_destroy_hooks.ts': wantsDestroyHooks,
    }
    const files = CANONICAL.filter(f => CORE.includes(f) || selected.has(f) || wantsByFile[f])
    // l'information du repérage se lit sur le cœur tel qu'il part : un module emmené par un autre (easing sous une transition, vault
    // sous la langue) compte comme gardé. Rien de laissé de côté, rien à dire ; `lint.runtimeHint: false` la coupe aussi
    if (landmark && typedLine('runtimeHint', '', this.lint) !== null) {
      const kept  = OPTIONAL_RUNTIME_MODULES.filter(m => files.includes(moduleFile(m)))
      // pourquoi chaque module repéré est gardé (cf. detectOptionalModules)
      const why = new Map<string, string>()
      if (!used!.has(OPAQUE_MU)) this.detectOptionalModules(used!, why)
      const reasons = kept.filter(m => why.has(m)).map(m => `${m} (${why.get(m)})`).join(', ')
      const leftOut = OPTIONAL_RUNTIME_MODULES.filter(m => m !== 'i18n' && !kept.includes(m))
      if (used!.has(OPAQUE_MU)) {
        // tout est gardé (cf. detectOptionalModules) : où µ est lu sans nom après un point, et comment l'éviter
        const sites = [...used!].filter(f => f.startsWith(OPAQUE_MU_AT)).map(f => f.slice(OPAQUE_MU_AT.length)).sort()
        infos.push(t('bundler.index.runtime-marker-access-opaque', { places: sites.length > 5 ? sites.slice(0, 5).join(', ') + ', …' : sites.join(', ') }))
      }
      else if (leftOut.length > 0 && kept.length > 0) {
        // un module gardé qui ne s'écrit dans une liste que par le préréglage du même nom, qui en emmène d'autres (chat, accounts et
        // lobby emmènent smooth) : collée, la liste rendrait un autre cœur — aucune n'est proposée, la ligne dit pourquoi
        const carried = expandRuntimePresets(kept).modules.filter(m => !(kept as readonly string[]).includes(m))
        if (carried.length > 0) {
          const prereglages = kept.filter(m => Object.hasOwn(RUNTIME_PRESETS, m) && RUNTIME_PRESETS[m].some(x => carried.includes(x)))
          infos.push(t('bundler.index.runtime-marker-no-list', { kept: kept.join(', '), left: leftOut.join(', '), presets: prereglages.join(', '), count: prereglages.length, carried: carried.join(', '), reasons: reasons }))
        }
        else {
          // la liste prête à coller : ce même cœur, écrit (les partenaires de chaque module y sont déjà)
          const list = '"runtime": [' + kept.map(m => `"${m}"`).join(', ') + ']'
          infos.push(t('bundler.index.runtime-marker-left', { kept: kept.join(', '), left: leftOut.join(', '), list: list, reasons: reasons }))
        }
      }
      // rien de gardé : aucune liste proposée, `"runtime": []` écrit serait un cœur nu, sans les outils de développement (cf. `bare`)
      else if (leftOut.length > 0) infos.push(t('bundler.index.runtime-marker-nothing-kept', { left: leftOut.join(', ') }))
      // schema gardé par le seul `µ.ajax` lu en entier (cf. detectOptionalModules) : où, et comment l'éviter
      if (!used!.has(OPAQUE_MU) && used!.has(OPAQUE_AJAX) && !this.detectOptionalModules(new Set([...used!].filter(f => f !== OPAQUE_AJAX))).has('schema')) {
        const sites = [...used!].filter(f => f.startsWith(OPAQUE_AJAX_AT)).map(f => f.slice(OPAQUE_AJAX_AT.length)).sort()
        infos.push(t('bundler.index.runtime-marker-ajax-integer', { places: sites.length > 5 ? sites.slice(0, 5).join(', ') + ', …' : sites.join(', ') }))
      }
    }
    return { files, warnings, infos, coreOnly: bare }
  }

  // --------------------------------------------------------------------------
  // detectOptionalModules(used) : les modules OPTIONNELS d'un projet sans clé `runtime` — ceux dont le code compilé se sert (signaux
  // `opt:<nom>`, features.ts), plus ce que la prudence garde : un usage qui ne laisse AUCUNE trace dans les sources (la navigation
  // d'une vue serveur, `@confirm` écrit dans son HTML, un toast, une modale ou une requête lancés par un script de la page) garde
  // ujs, router, ajax, modal, vault et journal dès que le projet a des vues serveur (cf. hasServerPages) ; un réglage de navigation
  // écrit (`anchorHistory`, `viewTransition`, `preload`) garde ujs. Puis les partenaires : router ne suit une adresse `#/…` changée
  // (lien tapé, `location.hash`, Précédent) que par l'écouteur `hashchange` de ujs ; ujs pilote la navigation par router et
  // ajax (sans eux l'interception reste inerte) et montre par modal la question de `@confirm` et les messages que le serveur
  // renvoie (sans lui, `window.confirm` et `alert`) — ajax et modal ne suivent ujs que si le projet navigue vers le serveur
  // (cf. navServer) : des routes `#/` seules n'en ont pas besoin, game/chat/accounts/lobby se greffent sur la connexion
  // (socket), interp/predict/lockstep observent une partie (game), lockstep tire sa graine de det ; un effet en direct
  // (*follow, *cursors, *react, *heatmap) emmène socket, où vivent ses aides (salon, connexion ouverte par `server:`) ; un
  // effet à courbe (*travel, *path, *flipcard) emmène easing, où se lit une courbe nommée (`bounce-out`) ; socket emmène schema :
  // un serveur MJS-WS qui déclare un schéma (`app.schema`) encode ses messages en binaire sans regarder ce que la page sait lire,
  // et l'écran qui les écoute par `sock.on` n'a rien à déclarer (le serveur pousse ses schémas) — sans schema, ces trames sont
  // illisibles ; `µ.ajax` lu en entier (rangé dans une variable, décomposé, passé à une fonction, cf. opaqueAjaxOffset) emmène schema : la méthode
  // appelée ne se lit pas, et binary décode sa réponse avec le codec de schema
  // --------------------------------------------------------------------------
  private detectOptionalModules(used: ReadonlySet<string>, why?: Map<string, string>): Set<string> {
    // un accès à µ que le relevé ne sait pas résoudre (indice calculé, déstructuration, µ passé à une fonction, cf. opaqueMuOffset) ne
    // dit pas quel module sert : tous restent, comme avec "runtime": "all"
    if (used.has(OPAQUE_MU)) return new Set(OPTIONAL_RUNTIME_MODULES.filter(m => m !== 'i18n'))
    const found = new Set<string>()
    // la première raison d'un module est la sienne : `pourquoi` la garde pour le message de la construction
    const keep  = (m: string, reason: string) => {
      found.add(m)
      if (why && !why.has(m)) why.set(m, reason)
    }
    for (const m of OPTIONAL_RUNTIME_MODULES) if (used.has(optionalSignal(m))) keep(m, t('bundler.index.reason-signal'))
    if (this.hasServerPages()) for (const m of SERVER_PAGE_MODULES) keep(m, t('bundler.index.reason-server-views'))
    if (this.anchorHistory || this.viewTransition !== undefined || this.preload !== undefined) keep('ujs', t('bundler.index.reason-setting'))
    if (SOCKET_EFFECTS.some(e => used.has(e))) keep('socket', t('bundler.index.reason-signal'))
    if (CURVE_EFFECTS.some(e => used.has(e))) keep('easing', t('bundler.index.reason-signal'))
    if (found.has('router')) keep('ujs', t('bundler.index.reason-follows', { module: 'router' }))
    if (found.has('ujs')) keep('router', t('bundler.index.reason-follows', { module: 'ujs' }))
    if (found.has('ujs') && this.navServer(used)) for (const m of ['ajax', 'modal']) keep(m, t('bundler.index.reason-server-nav'))
    if (['interp', 'predict', 'lockstep'].some(m => found.has(m))) keep('game', t('bundler.index.reason-follows', { module: ['interp', 'predict', 'lockstep'].filter(m => found.has(m)).join(', ') }))
    if (found.has('lockstep')) keep('det', t('bundler.index.reason-follows', { module: 'lockstep' }))
    if (['game', 'chat', 'accounts', 'lobby'].some(m => found.has(m))) keep('socket', t('bundler.index.reason-follows', { module: ['game', 'chat', 'accounts', 'lobby'].filter(m => found.has(m)).join(', ') }))
    if (found.has('socket') || used.has(OPAQUE_AJAX)) keep('schema', t('bundler.index.reason-follows', { module: found.has('socket') ? 'socket' : 'µ.ajax' }))
    // µload fait sa requête par µ.ajax
    if (used.has('load')) keep('ajax', t('bundler.index.reason-follows', { module: 'µload' }))
    found.delete('i18n')
    return found
  }

  // --------------------------------------------------------------------------
  // navServer(used) : le projet navigue-t-il vers le SERVEUR (requête ajax de ujs, `@confirm` et messages du serveur par la modale,
  // rideaux) ? Le relevé du code (NAV_SERVER : lien ou formulaire hors routes `#/…`, attributs et noms publics de ujs, `location.assign`…),
  // les vues serveur (cf. hasServerPages), un réglage de navigation écrit. Faits inconnus : oui. Un lien `/x` de la page hôte ou d'un
  // script extérieur reste invisible : à l'exécution, la navigation part alors par le navigateur (mjs_ujs.ts, µ._mjs_navNoAjax)
  // --------------------------------------------------------------------------
  private navServer(used: ReadonlySet<string> | undefined): boolean {
    if (used === undefined || used.has(NAV_SERVER)) return true
    return this.hasServerPages() || this.anchorHistory || this.viewTransition !== undefined || this.preload !== undefined
  }

  // --------------------------------------------------------------------------
  // hasServerPages() : le projet sert-il des pages que la construction ne lit jamais ? Un bloc `render` (pages rendues par le serveur
  // de rendu, reliées par la navigation), ou un dossier de vues d'un serveur à la racine du projet (dossier de mjs.config.json) —
  // `app/views` (Rails), `resources/views` (Laravel), `templates` (Django, Flask, Symfony), `views` (Express). Faux positif accepté :
  // les modules de page partent pour rien, comme avant
  // --------------------------------------------------------------------------
  private hasServerPages(): boolean {
    if (this.render !== undefined) return true
    return SERVER_VIEW_DIRS.some(d => {
      const p = join(this.projectDir, d)
      return existsSync(p) && statSync(p).isDirectory()
    })
  }

  // --------------------------------------------------------------------------
  // renderUsesHydration() : le projet déclare-t-il une PAGE rendue dans un mode qui ADOPTE le
  // DOM du serveur (cf. HYDRATING_MODES) ? Lit les modes du bloc `render` — `render.default` et
  // le `mode` de chaque route — sous leur forme CANONIQUE (`normalizeMode`, seule source de
  // vérité : `ssr` ≡ `ssr:replace`). Une route sans `mode` hérite de `render.default`, testé à
  // part : rien à dériver ici. Aucune lecture de disque, aucun scan de code — cette réponse ne
  // dépend que de la configuration, connue dès la construction du Bundler.
  // --------------------------------------------------------------------------
  private renderUsesHydration(): boolean {
    const render = this.render
    if (!render) return false
    const adopts = (mode: RenderMode | undefined): boolean => mode !== undefined && HYDRATING_MODES.has(normalizeMode(mode))
    if (adopts(render.default)) return true
    for (const route of Object.values(render.routes ?? {})) {
      if (adopts(route?.mode)) return true
    }
    return false
  }

  // --------------------------------------------------------------------------
  // hydrateWanted() : le moteur de reprise (mjs_hydrate.ts) part-il dans ce build ? Réglage pur : demandé par `runtime: [..., 'hydrate']` (un serveur qui rend par
  // l'API sans bloc `render`), ou une page rendue dans un mode qui adopte le DOM du serveur (renderUsesHydration). La décision du moteur et celle du code
  // d'état de départ des modules de saisie (coreResumeWanted) sont celle-ci, écrite une seule fois.
  // --------------------------------------------------------------------------
  private hydrateWanted(): boolean {
    return (Array.isArray(this.runtime) && this.runtime.includes('hydrate')) || this.renderUsesHydration()
  }

  // --------------------------------------------------------------------------
  // rendersOnServer() : cette construction PEUT-elle rendre côté serveur ? Celle d'un moteur de rendu (option interne `serverRender`), celle
  // d'un projet qui demande le moteur de reprise (hydrateWanted : `hydrate` dans une liste `runtime`, pour un serveur qui rend par l'API), ou
  // celle d'un projet dont le bloc `render` n'est pas tout en `csr` : le mode d'une route sans `mode` est `render.default`, sinon le mode de
  // repli (FALLBACK_MODE, `prerender` : render-routes.ts, pickMode), et une route peut écrire le sien. Au moindre doute, oui : un bloc
  // `render` sans `default` compte comme prérendu. Décide des morceaux du runtime qui ne servent qu'au rendu serveur (`<load-server>`,
  // mjs_load.ts : ce que lit le serveur, l'échec qui ne s'écrit pas dans la page ; la reprise de la page, elle, part dans tout client)
  // --------------------------------------------------------------------------
  private rendersOnServer(): boolean {
    if (this.serverRender || this.hydrateWanted()) return true
    const render = this.render
    const server = (mode: RenderMode | undefined): boolean => !!mode && normalizeMode(mode) !== 'csr'
    return !!render && (server(render.default || FALLBACK_MODE) || Object.values(render.routes ?? {}).some(route => server(route?.mode)))
  }

  // lecture seule de rendersOnServer() : un moteur de rendu ne reprend que la compilation d'une construction qui garde ce que le rendu
  // serveur relit (cf. server/render-compile-dir.ts)
  get canRenderOnServer(): boolean {
    return this.rendersOnServer()
  }

  // --------------------------------------------------------------------------
  // runtimeLabelGroups() : les groupes de libellés du manifeste (src/runtime-labels.ts) dont un
  // lecteur part dans ce build. modal/toast ↔ mjs_modal.ts ; router ↔ mjs_router.ts et mjs_ujs.ts
  // (le panneau 404 lit les libellés du routeur) ; ujs ↔ mjs_ujs.ts ; load ↔ mjs_load.ts (le texte de l'erreur d'une réponse qui n'est pas du JSON) ; ajax ↔ mjs_ajax.ts (le texte d'un délai dépassé) ; fx ↔ un fichier d'effet qui
  // écrit un texte (FX_LABEL_EFFECTS : garde, hors ligne, chargement, texte masqué, carte), dans le cœur comme à part ;
  // core ↔ un module cœur que le build emporte et qui a des libellés (CORE_LABEL_MODULES, cf. coreLabelModules),
  // ou un fichier du projet qui lit lui-même le groupe (`coreModules` indéfini).
  // `selectedFiles` contient aussi les effets partis dans leur propre fichier.
  // --------------------------------------------------------------------------
  private runtimeLabelGroups(selectedFiles: readonly string[], coreModules: ReadonlySet<string> | undefined, fxEffects: ReadonlySet<string>): Set<string> {
    const groups = new Set<string>()
    const has = (f: string) => selectedFiles.includes(f)
    if (has('mjs_modal.ts')) { groups.add('modal'); groups.add('toast') }
    if (has('mjs_router.ts') || has('mjs_ujs.ts')) groups.add('router')
    if (has('mjs_ujs.ts')) groups.add('ujs')
    if (has('mjs_load.ts')) groups.add('load')
    if (has('mjs_ajax.ts')) groups.add('ajax')
    if (fxLabelKeys(fxEffects).size > 0) groups.add('fx')
    if (coreModules === undefined || coreLabelKeys(coreModules).size > 0) groups.add('core')
    return groups
  }

  // --------------------------------------------------------------------------
  // coreLabelModules() : les modules cœur dont le manifeste pose les libellés par défaut (groupe `core`, cf.
  // CORE_LABEL_MODULES dans runtime-labels.ts) — ceux que CE build emporte : référencés par l'appli (<@@nom>,
  // <mjs-core-nom>), puis, jusqu'au point fixe, par les modules déjà emportés (<@@editor> pose <@@toolbar>).
  // resolveTagShortcuts() les a tous compilés sous la clé `core-<nom>` de manifestSources (`core-<nom>--<modèle>` pour un
  // modèle en fichier, qui lit les mêmes clés que son module) : aucun autre calcul de transitivité ici.
  // `undefined` = faits inconnus, le groupe part ENTIER : un fichier du PROJET lit lui-même le groupe `core` (la copie
  // éjectée d'un module cœur, qui garde ses `µ._mjs_label('core', …)`), et rien ne dit lesquelles de ses clés il lit.
  // Lecture rapide et mémoïsée de chaque source (cf. scanSource) ; les fichiers du catalogue cœur ne sont pas relus.
  // --------------------------------------------------------------------------
  private coreLabelModules(): Set<string> | undefined {
    const modules = new Set<string>()
    for (const [key, file] of this.manifestSources) {
      if (key.startsWith('core-')) {
        modules.add(key.slice(5).split('--')[0])
        continue
      }
      if (this.scanSource('coreLabelRead', file, false, (src) => REGEX_CORE_LABEL_READ.test(src))) return undefined
    }
    return modules
  }

  // --------------------------------------------------------------------------
  // collectUsedFeatures() (remplace l'ancien balayage TEXTUEL de sourceDir, supprimé) :
  // union des signaux compilés de TOUTES les unités du tour —
  // `this.pendingFeatures`, alimenté par CHAQUE unité fraîchement compilée (compileMjsCold/
  // compileScriptModuleCold/prepareExternalManifest, sur la sortie NON MINIFIÉE, cf.
  // src/bundler/features.ts) ET par chaque cache-hit CANDIDAT (`cached.features`
  // réinjecté par _compileMjsInner/_compileScriptModuleInner, jumeau de usedAnimations) —
  // PLUS le signal fichier variant déposé À LA MAIN dans outputDir (`<module>.<nom>.css`),
  // seule demande qui vienne d'un endroit que la construction ne compile JAMAIS.
  //
  // Le compilateur GÈNE ces symboles de façon stable (appel littéral, attribut posé, champ
  // de données) : les lire dans le CODE ÉMIS élimine tout faux positif de commentaire/chaîne
  // (`<!-- {for x in xs} -->`, `'µ.Store'`) SANS jamais risquer de faux négatif — un vrai
  // usage produit TOUJOURS la même forme compilée, quelle que soit l'écriture source (sigil
  // `µ`/`mjs`, {if}/{key} niché ou racine…). Appelée en PHASE B de compile(), une fois
  // TOUTES les unités compilées en mémoire (phase A) — jamais avant.
  // --------------------------------------------------------------------------
  private collectUsedFeatures(): Set<string> {
    const used = new Set(this.pendingFeatures)
    // variant déposé à la main (`<module>.<nom>.css`) : le runtime le réclame à l'URL du
    // dossier de sortie — noms seulement, aucun lien suivi, dossier absent = rien. Premier niveau seul (le runtime ne
    // lit jamais un sous-dossier) et `<module>` doit être une clé du manifeste : une feuille tierce
    // (`vendor/bootstrap.min.css`, `app.min.css`) n'est pas une variante
    if (!used.has('layout_variant') && existsSync(this.outputDir)) {
      const keys = new Set(Array.from(this.manifestSources.keys(), (k) => k.toLowerCase()))
      // une feuille qu'un build a écrite pour un `<style name>` (registre des sorties) n'est pas une demande : sa variante, si elle est
      // encore dans les sources, s'y déclare ; sinon la purge de fin de build la retire (cf. outputs.ts, pruneLayoutStyles)
      const built = new Set(outputs.layoutStylesNoted(this).keys())
      for (const name of readdirSync(this.outputDir)) {
        const m = REGEX_VARIANT_FILE.exec(name)
        if (m && keys.has(m[1].toLowerCase()) && !built.has(name)) { used.add('layout_variant'); break }
      }
    }
    // signal fichier `*.theme.mjs` : posé par compileThemeFiles() (phase A, AVANT cet
    // appel, cf. compile()) dans this.themeNames — aucun composant n'a besoin de LIRE le thème
    // pour que le projet en ait un à servir (µtheme doit pouvoir l'accepter, la feuille
    // d'application doit exister pour le recevoir).
    if (this.themeNames.length > 0) used.add('theme')
    // l'attente des textes traduits écrite dans la configuration (`i18n.placeholder`) : l'indicateur de chargement (son fichier d'effet, le moteur
    // et l'accroche du cœur), même si aucune page ne l'écrit
    const wait = this.i18nPlaceholder()
    if (wait?.mode === '*loader') {
      used.add(I18N_LOADER)
      used.add('fx')
      used.add('fx_loader')
    }
    // la silhouette des composants dont le code arrive (`effects.skeleton` ∋ 'components') : l'effet
    // qui la pose, et son moteur, même sans *skeleton écrit
    if (this.effectsConf?.skeleton?.includes('components')) {
      used.add('fx')
      used.add('fx_skeleton')
    }
    return used
  }

  // --------------------------------------------------------------------------
  // componentSkeletons() : la silhouette des composants dont le code arrive (µ._skels, au
  // manifeste) — pour chaque composant qui attend un contenu (un {await} dans son gabarit) quand
  // `effects.skeleton` cite 'components', et pour ceux dont une balise porte `*skeleton` dans un
  // gabarit du projet (`<@carte *skeleton>`), quels qu'ils soient. Un composant sans attente (mise en
  // page, cadre, en-tête) n'en a pas : il est rendu dès que son code arrive, et sa silhouette, dessinée
  // sans son style (il arrive avec ce code, dans sa racine), n'aurait pas sa place — un tiroir hors de
  // l'écran, une barre fixe s'y dessinaient dans le flux, puis la page sautait. Tirée de son gabarit en
  // forme compacte par componentSkeleton (la page la remet en HTML) ; un gabarit qui ne s'analyse pas
  // n'en a pas (le composant arrive nu, comme avant). Clés : le nom de la balise sans `mjs-`, en minuscules.
  // --------------------------------------------------------------------------
  private componentSkeletons(): Record<string, string> {
    const all  = !!this.effectsConf?.skeleton?.includes('components')
    // les demandes du tour, relevées par _compileMjsInner dans les sources qu'il lit (cf. pendingSkeletonTargets)
    const targeted = this.pendingSkeletonTargets
    if (!all && targeted.size === 0) return {}
    const out: Record<string, string> = {}
    for (const [key, f] of [...this.manifestSources.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      // une silhouette se tire d'un gabarit : un module .civet/.coffee/.js.mjs, une classe globale n'en ont pas
      if (!isComponentFile(f)) continue
      const name = key.toLowerCase()
      if (!all && !targeted.has(name)) continue
      const s = this.scanSource('skeleton', f, { shape: '', wait: false }, (src) => {
        try {
          const sections = extractSections(src)
          return componentSkeleton(sections.html, sections.htmlStartLine)
        }
        catch {
          return { shape: '', wait: false }   // un gabarit qui ne s'analyse pas n'en a pas : le composant arrive nu, comme avant
        }
      })
      if (s.shape && (s.wait || targeted.has(name))) out[name] = s.shape
    }
    return out
  }

  // --------------------------------------------------------------------------
  // collectTypedStores(files) : les stores typés du projet (cf. typedStoresOf), relevés AVANT toute
  // transpilation — chaque source n'est relue que si elle a changé depuis le tour précédent (cf. scanSource)
  // --------------------------------------------------------------------------
  private collectTypedStores(files: string[]): string[] {
    const out = new Set<string>()
    for (const f of files) {
      for (const s of this.scanSource('typedStores', f, [] as string[], typedStoresOf)) out.add(s)
    }
    return [...out].sort()
  }

  // --------------------------------------------------------------------------
  // scanSource(kind, file, fallback, scan) : ce qu'une lecture rapide tire d'une source (ses stores
  // typés, sa silhouette), mémoïsé d'un tour à l'autre par (mtimeNs, taille) — une source inchangée
  // n'est plus relue à chaque compile() de `mjs dev`. Même règle de fraîcheur que depDigest : un
  // fichier écrit à partir du début de CE tour est toujours relu. Illisible : `fallback`, jamais
  // mémoïsé. Seules les entrées servies ce tour-ci passent au suivant (cf. compile()) : un fichier
  // renommé ou supprimé ne reste pas en mémoire toute la session.
  // Sous `mjs build --cache`, les relevés de la construction qui a écrit le cache servent au tour qui le lit, pour une source dont la date précède cette écriture (cf. loadDiskCache) ; le texte d'une source n'est lu qu'une fois par construction (cf. sourceText).
  // --------------------------------------------------------------------------
  private sourceScans     = new Map<string, { mtimeNs: bigint; size: bigint; value: unknown; before?: bigint }>()
  private sourceScansPrev = new Map<string, { mtimeNs: bigint; size: bigint; value: unknown; before?: bigint }>()
  // celles que garde le cache sur disque, lues avec lui : `before`, la date de son écriture, que la date de la source doit précéder
  private diskScans       = new Map<string, { mtimeNs: bigint; size: bigint; value: unknown; before?: bigint }>()

  // sourceText(file, st) : le texte d'une source, lu une fois par construction (cf. BuildRun), que les lectures rapides et la compilation se partagent ; une
  // lecture rapide (`st` : date et taille relevées juste avant) ne reprend qu'un texte lu sous la même date et la même taille. Hors d'une construction : lu à chaque appel
  private sourceText(file: string, st?: { mtimeNs: bigint, size: bigint }): string {
    const texts = this.buildRunStorage.getStore()?.texts
    const kept  = texts?.get(file)
    if (kept !== undefined && (st === undefined || (kept.mtimeNs === st.mtimeNs && kept.size === st.size))) return kept.text
    const text = readFileSync(file, 'utf-8')
    texts?.set(file, { text, mtimeNs: st?.mtimeNs, size: st?.size })
    return text
  }

  private scanSource<T>(kind: string, file: string, fallback: T, scan: (src: string) => T): T {
    let st
    try {
      st = statSync(file, { bigint: true })
    }
    catch {
      return fallback
    }
    const key  = kind + '\0' + file
    const memo = this.sourceScans.get(key) ?? this.sourceScansPrev.get(key) ?? this.diskScans.get(key)
    if (memo && memo.mtimeNs === st.mtimeNs && memo.size === st.size && Number(st.mtimeNs / 1_000_000n) < this.compileStartMs && (memo.before === undefined || st.mtimeNs < memo.before)) {
      this.sourceScans.set(key, memo)
      return memo.value as T
    }
    let src = ''
    try {
      src = this.sourceText(file, st)
    }
    catch {
      return fallback
    }
    const value = scan(src)
    this.sourceScans.set(key, { mtimeNs: st.mtimeNs, size: st.size, value })
    return value
  }

  // --------------------------------------------------------------------------
  // bundleRuntime(used) : concatène les mjs_*.ts → mjs_core.js
  // --------------------------------------------------------------------------
  // `used` prend désormais la place du scan textuel : appelé par compile() en PHASE
  // B avec `this.collectUsedFeatures()` (union des signaux compilés de toutes les unités déjà
  // en mémoire, cf. son bandeau). Paramètre par défaut `new Set()` (jamais `undefined`, cf.
  // resolveRuntimeFiles où `undefined` a un sens DIFFÉRENT — « tout inclus », API directe) :
  // préserve le comportement historique d'un appel HORS pipeline complet (tests qui
  // construisent un cœur sans composant, cf. bundler-runtime-selection.test.ts/bundler-
  // compile-dedup-cycle.test.ts) — `collectUsedFeatures()` sur un `sourceDir` sans aucune
  // unité compilée rendait déjà un Set VIDE, jamais « tout ».
  // --------------------------------------------------------------------------
  async bundleRuntime(used: ReadonlySet<string> = new Set()): Promise<string> {
    // V2 — mjs_element_int / mjs_element_bigint retirés : µ.Element gère tout
    // via le dispatch direct `_mjs_effectsByVar` (plus de bitmask Int/BigInt).
    //
    // Sélection des modules (cœur + optionnels selon `runtime`, clé absente : ceux
    // que `used` repère ; rétrocompat `minimalRuntime` ≡ 'core'). mjs_flip reste en fin (patch
    // `µ.Element.prototype`, doit suivre mjs_element) ; mjs_debug est inséré
    // juste après, hors prod et hors cœur nu (splice ci-dessous).
    //
    // mjs_title.ts n'est plus BYTE-identique à l'historique en 'all'/'core' pour un projet SANS
    // aucun `@title`/`mjs-title` (il en sort désormais) — c'est le but recherché,
    // pas une régression. Un projet qui EN a au moins un reste identique à l'historique.
    const { files: selectedFiles, warnings: runtimeWarnings, infos: runtimeInfos, coreOnly } = this.resolveRuntimeFiles(used)
    for (const w of runtimeWarnings) this.buildWarn(w)
    for (const i of runtimeInfos) this.buildInfo(i)
    this.labelCoreModules  = this.coreLabelModules()
    this.labelCoreDropped  = new Set([...this.coreParts.dropped].filter(p => !this.coreParts.kept.has(p)))
    this.labelFxEffects    = new Set(selectedFiles.filter(f => /^mjs_fx_[a-z0-9_]+\.ts$/.test(f)).map(f => f.slice(7, -3)))
    this.labelGroups       = this.runtimeLabelGroups(selectedFiles, this.labelCoreModules, this.labelFxEffects)
    this.labelRuntimeFiles = new Set(selectedFiles)
    // les effets qui partent dans leur propre fichier (cf. compileFxChunks) sortent du cœur — leur
    // texte reste lu ci-dessous : variables de thème, garde du contrat
    const chunkFiles   = selectedFiles.filter(f => /^mjs_fx_[a-z0-9_]+\.ts$/.test(f) && this.fxChunked(f.slice(4, -3)))
    const orderedFiles = selectedFiles.filter(f => !chunkFiles.includes(f))

    // mjs_debug est un module d'INSPECTION dev-only : il wrappe
    // connect/disconnect (registre `µ.instances`), la télémétrie `µ.debugMode`
    // et pousse `devtoolsFormatters`, et porte les avertissements de développement
    // (prop à sens unique, @attach). En prod il n'apporte QUE du poids
    // (~1,5 Ko gzip) + ~200 ns par connect/disconnect, pour un outillage jamais
    // sollicité (aucun symbole cœur ne le référence : les `if (µ.debug)` du
    // cœur visent le BOOLÉEN de mjs_init, strippé par DCE). On ne l'inclut donc
    // qu'en build NON-prod (en cœur nu il est déjà absent). Insertion juste
    // avant mjs_flip pour rester APRÈS mjs_element (patch prototype).
    // mjs_devinspect (inspecteur d'objets générique) et mjs_devpanel (le panneau, qui s'en sert
    // pour ses onglets État/Contexte et pour `µconsole valeur`) suivent la MÊME règle et se suivent
    // immédiatement dans cet ordre : mjs_devpanel s'appuie sur le registre `µ.instances` de
    // mjs_debug ET sur `µ._mjs_diRender` de mjs_devinspect — il doit donc venir APRÈS les deux, et
    // jamais en prod. mjs_hotcss (rechargement CSS à chaud, `µ._hotCss` — appelé SEULEMENT par
    // le snippet HMR de `mjs dev`, server/hmr.ts) suit la MÊME règle : rien à échanger à chaud
    // dans un bundle qui ne sera jamais servi par `mjs dev`. Même règle pour mjs_hotswap (rechargement
    // à chaud des composants, `µ._hotSwap`), qui s'appuie sur le registre `µ.instances` de mjs_debug.
    // les effets de l'appli (avant ce qu'on ajoute pour le panneau) : leurs réglages partent avec lui,
    // ceux des effets qui ont leur propre fichier compris
    const appFiles = [...selectedFiles]
    if (!coreOnly && !this.isProd()) {
      const debugIdx = orderedFiles.indexOf('mjs_flip.ts')
      orderedFiles.splice(debugIdx >= 0 ? debugIdx : orderedFiles.length, 0, 'mjs_debug.ts', 'mjs_devinspect.ts', 'mjs_devpanel.ts', 'mjs_hotcss.ts', 'mjs_hotswap.ts')
      // « mises à jour » du panneau : l'éclair de *flash (µ._mjs_fxFlash), qui ne demande pas le
      // moteur des effets — seul, dans une appli sans effet ; *flash s'inscrit au moteur s'il est là
      if (!orderedFiles.includes('mjs_fx_flash.ts')) orderedFiles.splice(orderedFiles.indexOf('mjs_debug.ts'), 0, 'mjs_fx_flash.ts')
    }

    // Les fichiers runtime sont du TS sans syntaxe TS (issu de la migration
    // Coffee → TS) — du JS pur. On peut concaténer directement, esbuild
    // les passerait en mode ESM avec wrapping qui collisionne lors de la
    // concaténation. Le minifier en aval (esbuild minify) les avalera.
    const parts: string[] = []
    const missing: string[] = []
    // registre des variables de thème — recalculé à CHAQUE bundleRuntime() : ces fichiers sont
    // de toute façon lus en entier pour la concaténation ci-dessous, le scan ne coûte rien
    // de plus. C'est ce qui rend `$$surface`/`$$fg`/… légitimes sans redéclaration projet.
    this.frameworkVarData = []
    // les effets qui ont leur propre fichier : hors du cœur, mais au registre et à la garde du contrat
    const chunkTexts: string[] = []
    // les effets et les outils tels qu'ils partent, [fichier, texte] : la garde des outils les lit plus bas
    const fxModules: Array<[string, string]> = []
    for (const f of chunkFiles) {
      const path = join(this.runtimeDir, f)
      if (!existsSync(path)) { missing.push(f); continue }
      const src  = readFileSync(path, 'utf-8')
      const text = this.effectSource(f, src, used)
      chunkTexts.push(text)
      fxModules.push([f, text])
      this.scanFrameworkVars(f, src)
    }
    // les blocs du runtime gardés pour la seule appli qui s'en sert (cf. projectBlocks) : valeurs de départ, `strict`, mode dur et
    // µTypeError, signal en production, `type:` et forme appelable de µajax
    const prodSignal                      = this.isProd() && this.typesReport !== undefined
    const collectionsAsked                = this.collections || this.runtime === 'all' || (Array.isArray(this.runtime) && this.runtime.includes('collections'))
    const blocks: Record<string, boolean> = {
      'types-default': used.has(TYPES_DEFAULTS),
      'types-strict': used.has(TYPES_STRICT),
      'types-hard':    used.has(TYPES_HARD) || used.has('types_ajax') || this.typesMode === 'throw' || prodSignal,
      'types-signal': prodSignal,
      'types-ajax':   used.has('types_ajax'),
      // en développement, toujours là : un appel que le relevé n'a pas lu y marche, et l'avertit (`<ajax-call-notice>`)
      'ajax-call':   used.has(AJAX_CALL) || !this.isProd(),
      // l'enveloppe des objets de l'état (mjs_element.ts) : partie avec le réglage `proxy: false`, quel que soit le build — le développement
      // se comporte comme la production, un composant compilé à la volée trouve le même cœur
      'wrapper':    !this.withoutProxy,
      // les autres noms d'une variable (`<other-names>`, mjs_element.ts : `$sel = $rows[i]`, noté par le compilateur) : sans l'enveloppe
      // seulement ; en production, quand une unité en note un
      'other-names':  this.withoutProxy && (used.has(STATE_ALIAS) || !this.isProd()),
      // les liens vers les conteneurs (`<links>`, mjs_element.ts) : avec l'enveloppe, ou pour les enveloppes de `µ.state` et de `µ.Store`,
      // qui restent sous le réglage `proxy: false`
      'links':        !this.withoutProxy || used.has('state') || used.has('store'),
      'families':     used.has('state') || used.has('store'),
      // la référence faible propre aux familles de `µ.state` et de `µ.Store` dans le registre des détenteurs (`<claimant-families>`,
      // mjs_element.ts : `_mjsClaimRef`, `µ._mjs_claims`) : seuls mjs_state.ts et mjs_store.ts l'appellent, elle part avec eux
      'claimant-families': selectedFiles.includes('mjs_state.ts') || selectedFiles.includes('mjs_store.ts'),
      // le refus du mur des prototypes (`<wall>`, mjs_element.ts : `_mjsEnvReject`) : avec l'enveloppe, ou pour les enveloppes de `µ.state`
      // et de `µ.Store`, qui le partagent (`<families>`) et restent des Proxy sous le réglage `proxy: false`
      'wall':          !this.withoutProxy || used.has('state') || used.has('store'),
      // la part des collections de l'état (`<collections>` : clé objet d'une `Map` suivie, index des clés, oubli, mutateurs ; `<weak>` : enveloppe d'une
      // `WeakMap` ou d'un `WeakSet` dans un composant, carnet qui rend la vraie collection à µraw) : seulement si une unité de ce build, ou un fichier `.js`
      // qu'elle importe, nomme une de ces collections (cf. COLLECTIONS, WEAK_COLLECTIONS), ou si la configuration la demande (`collections: true`, ajoutée sans toucher
      // au repérage ; `runtime: 'all'`, ou `collections` dans la liste : une bibliothèque chargée à part en donne une à l'état) ; sans elle, les lignes `<no-collections>` et `<no-weak>` reprennent leur
      // texte : le cœur ne porte rien de ce suivi, ni le contrôle des collections suivies en entier (_mjsTracked, mjs_element.ts) ; µ.state et µ.Store y gardent
      // seulement l'enveloppe d'une `WeakMap` ou d'un `WeakSet`. Quel que soit le build, comme l'enveloppe : le développement se comporte comme la production, et
      // dit une fois qu'une collection arrive dans un cœur bâti sans sa part (µ._mjs_collMissing, mjs_init.ts) — un cœur complet seulement : `runtime: 'core'`
      // ou une liste sans module optionnel partent sans les avertissements du développement
      'collections':  used.has(COLLECTIONS) || collectionsAsked,
      'weak':      used.has(WEAK_COLLECTIONS) || collectionsAsked,
      // la reprise des props par un hôte pas encore connecté (`<shadow-before-host>`, mjs_element.ts) : au seul cœur bâti pour happy-dom
      // (réglage `happyDom`, posé par le harnais de test), qui connecte le contenu d'une ombre avant son hôte ; jamais dans un navigateur
      'shadow-before-host': this.happyDom,
      // la voie CSP des feuilles des composants légers (mjs_element.ts) : `µ._csp` n'est posé que par le manifeste d'une appli `csp: true`
      // (cf. manifest.ts), en développement comme en production
      'csp':          this.csp,
      // la note de la première vue d'un composant servi à la fin de son premier rendu (`<wait-view>`, mjs_element.ts) : seulement avec
      // la valeur dérivée qui attend (mjs_await_derived.ts, posé pour la même appli) ; sans elle, le cœur est celui d'avant, à l'octet
      'wait-view':  selectedFiles.includes('mjs_await_derived.ts'),
      // la note de la seule branche d'un `{await}`, à sa construction (`<wait-branch>`, mjs_await_derived.ts) : seulement avec le bloc
      // `{await}` (mjs_await.ts, seul à l'appeler) ; une valeur qui attend sans bloc `{await}` part sans elle
      'wait-branch': selectedFiles.includes('mjs_await.ts'),
      // la mise à jour fine (`<fine-grained>`, mjs_deep.ts, mjs_element.ts, mjs_for.ts, mjs_init.ts, mjs_hotswap.ts et mjs_debug.ts) : seulement si une
      // unité de ce build porte sa table ; sans elle, les lignes `<no-fine-grained>` reprennent leur texte et le cœur est celui d'avant, à l'octet. Une
      // table posée par un code compilé ailleurs (atelier de thème) reste lue par personne et l'écriture prend le chemin ordinaire
      'fine-grained':          used.has(FINE),
      // le carnet des objets gardés (`<ledger>`, mjs_init.ts, mjs_element.ts, mjs_store_globals.ts et mjs_state.ts) : seulement si une unité de ce build
      // range un objet du magasin ou d'un état de module là où une variable `$` peut le prendre (cf. STORE_HELD) ; sans lui, les lignes
      // `<no-ledger>` reprennent leur texte et le cœur est celui d'avant, à l'octet
      'ledger':       used.has(STORE_HELD),
      // composant retiré par son propre `µawake` : seul ce hook (`_mjs_hook('awake', …)`, relevé comme cycle de vie) joue du code de
      // l'appli pendant l'éveil ; les autres inscrits (µevery, suivi du formulaire) ne retirent rien
      'awake':        used.has('lifecycle') || !this.isProd() || this.runtime === 'all',
      // l'attribut `layout` / `template` d'un composant qui déclare la variable du même nom (`<layout-variable>`, mjs_element.ts : il reste
      // à sa variable) : en production, seulement si une unité de ce build en déclare une (cf. LAYOUT_VAR), ou si la clé `runtime` demande
      // le cœur entier ; sans lui, les lignes `<no-layout-variable>` reprennent leur texte (l'attribut choisit le modèle) et le cœur est
      // celui d'avant, à l'octet. Tout autre build le garde : un composant recompilé à chaud peut la déclarer
      'layout-variable': used.has(LAYOUT_VAR) || !this.isProd() || this.runtime === 'all',
      // les objets du milieu d'un chemin écrit (`<middle>`, mjs_deep.ts et mjs_element.ts) : seulement si une unité de ce build passe une prop
      // à un composant (cf. PROPS_PENDING : seul un enfant reçoit de nouveau un objet du parent, et compare son époque), ou monte un composant
      // dynamique (`<@module $comp item={…}>` : ses props passent par `µ._mjs_modSet`, mjs_dynamic.ts, sans `µ._mjs_pend` dans le code
      // compilé, cf. DYNAMIC_MODULE) ; toujours en développement, où un composant compilé à la volée peut en passer une. Après `fine-grained` et
      // `wrapper`, dont les blocs l'entourent ou qu'il entoure ; sans lui, les lignes `<no-middle>` reprennent leur texte et le cœur est
      // celui d'avant, à l'octet
      'middle':       used.has(PROPS_PENDING) || used.has(DYNAMIC_MODULE) || !this.isProd(),
      // la redite des liaisons (`<retell>`, mjs_element.ts : l'enfant qui reçoit de nouveau l'objet qu'il tient est prévenu quand même) :
      // avec `middle`, pour l'écriture par un nom dont la remontée se replie — que seule l'enveloppe connaît — et pour `µrefresh` ; sans
      // l'enveloppe (réglage `proxy: false`), une appli de production qui n'écrit ni la rune, ni `µ.state`, ni `µ.Store` n'en porte rien
      // (leurs enveloppes restent des Proxy et se replient par elle)
      'retell':       (used.has(PROPS_PENDING) || used.has(DYNAMIC_MODULE) || !this.isProd()) && (!this.withoutProxy || used.has(REFRESH_RUNE) || used.has('state') || used.has('store') || !this.isProd()),
      // les aides gardées du module `deep` (`<deep-guard>`, mjs_deep.ts) : seulement si une unité de ce build les appelle ; toujours en
      // développement, où un composant compilé à la volée peut les appeler
      'deep-guard':        used.has(DEEP_GUARD) || !this.isProd(),
      // celles du magasin (`<store-guard>`, `<store-key>`, mjs_store_globals.ts) : de même, chacune pour son appel
      'store-guard': used.has(STORE_GUARD) || !this.isProd(),
      'store-key':   used.has(STORE_KEY) || !this.isProd(),
      // la part de `on: view` réglable (`<visible>`, mjs_fx.ts et mjs_fx_transition.ts) : seulement si une unité de ce build écrit `visible`
      // sur un effet (cf. VIEW_PART) ; toujours en développement, où un composant recompilé à chaud peut l'écrire
      'visible':       used.has(VIEW_PART) || !this.isProd(),
      // l'élément du dernier gabarit de ligne copié, gardé d'un appel au suivant (`<line-copy>`, mjs_init.ts) : en production, seulement si
      // une unité de ce build copie une ligne à racine unique (cf. ROW_CLONE), ou si la clé `runtime` demande le cœur entier ; sans lui, la ligne
      // `<no-line-copy>` reprend son texte — la copie relit son gabarit à chaque appel — et le cœur est celui d'avant, à l'octet. Tout autre
      // build le garde : un composant recompilé à chaud peut copier une ligne
      'line-copy': used.has(ROW_CLONE) || !this.isProd() || this.runtime === 'all',
      // le carnet des listes marquées avec leurs lignes (`<raw-lines>`, mjs_init.ts, mjs_rare_runes.ts et mjs_for.ts : `µraw(liste, true)`) : en
      // production, seulement si une unité de ce build, ou un fichier `.js` qu'elle importe, appelle µraw avec un second argument ou d'une façon que
      // le relevé ne sait pas compter (cf. RAW_ROWS), ou si la clé `runtime` demande le cœur entier (`'all'`) ou nomme `rare_runes` (un code que la
      // construction ne lit pas peut l'écrire) ; sans lui, les lignes `<no-raw-lines>` reprennent leur texte — µraw à un seul argument, la
      // marque de la liste lue seule — et le cœur est celui d'avant, à l'octet. Après `fine-grained`, dont les blocs l'entourent. Tout autre build le garde :
      // un composant recompilé à chaud peut l'écrire
      'raw-lines': used.has(RAW_ROWS) || !this.isProd() || this.runtime === 'all' || (Array.isArray(this.runtime) && this.runtime.includes('rare_runes')),
      // le chargeur des messages de la console (`<msg-loader>`, mjs_init.ts) : au cœur hors production ; en production, il part dans son
      // propre fichier (cf. compileMessageFiles) et l'amorce du bloc `<no-msg-loader>` prend sa place
      'msg-loader':  !this.isProd(),
      // le programme qui traduit les noms du code de <@@code> (`<code-names>`, mjs_i18n.ts) : au cœur hors production, où un composant recompilé à
      // chaud peut employer <@@code> ; en production, il part dans son propre fichier (cf. compileCodeProgram), que le module demande quand il sert
      'code-names':     !this.isProd(),
      // la file des liens à précharger d'un composant, lue à l'image qui suit sa construction (`<preload-on>`, mjs_ujs.ts : les liens
      // `:preload="on"` écrits dans un bloc ou dans le gabarit d'un composant léger) : en production, seulement si une unité de ce build écrit
      // `:preload` (cf. PRELOAD_LINK), ou si la clé `runtime` demande le cœur entier (`'all'`) ou nomme `ujs` ; sans elle, les lignes
      // `<no-preload-on>` reprennent leur texte — la porte lue à la construction — et le cœur est celui d'avant, à l'octet. Tout autre
      // build la garde : un composant recompilé à chaud peut écrire `:preload`
      'preload-on':  used.has(PRELOAD_LINK) || !this.isProd() || this.runtime === 'all' || (Array.isArray(this.runtime) && this.runtime.includes('ujs'))
    }
    for (const f of orderedFiles) {
      const path = join(this.runtimeDir, f)
      if (!existsSync(path)) { missing.push(f); continue }
      // le texte de la règle de l'horloge, ou celui de la précision avec l'option (cf. projectPrecision) ; la précision ne sert que les valeurs
      // dérivées : en production, sans unité qui en a une (`µ._mjs_setComputed`), le texte de l'horloge, comme pour les blocs `<derived-values>`
      // le chemin `redraw` aussi avec la mise à jour fine : son changement de structure compilé passe par `rw` (à 0, mjs_deep.ts)
      const src  = projectBlocks(projectPrecision(readFileSync(path, 'utf-8'), this.derivedPrecise && (used.has(DERIVED_VALUES) || !this.isProd()), used.has(REFRESH_RUNE) || used.has(FINE) || !this.isProd()), blocks)
      const text = this.effectSource(f, src, used)
      parts.push(`// === ${f} ===\n${text}`)
      // un effet nommé par une variable peut être donné en objet `{ fx, s }` : ses réglages passent les plages du catalogue (cf. fxRanges),
      // que le moteur ne connaît pas — leur table, une seule fois, juste après lui, et seulement quand une page nomme un effet par une variable :
      // tous les effets qui se nomment partent alors (au cœur ou dans leur fichier), les transitions avec leur fichier
      if (f === 'mjs_fx.ts' && used.has(FX_NAMED)) parts.push(`// === plages du catalogue (effets nommés par une variable) ===\nµ._mjs_fxRanges = ${fxRangesSource(Object.keys(EFFECTS).filter(n => EFFECTS[n].transition ? appFiles.includes('mjs_fx_transition.ts') : FX_NAMEABLE_KEYS.includes('fx_' + n.replace(/-/g, '_'))))};`)
      if (FX_MODULE.test(f)) fxModules.push([f, text])
      this.scanFrameworkVars(f, src)
      // l'onglet « Effets » du panneau règle les effets posés : il lui faut les réglages (règle,
      // défaut) des effets dont le code part dans CE cœur — et d'eux seuls, rien sans effet
      if (f === 'mjs_devpanel.ts') {
        const fxNames = Object.keys(EFFECTS).filter(n => appFiles.includes(EFFECTS[n].transition ? 'mjs_fx_transition.ts' : 'mjs_fx_' + n.replace(/-/g, '_') + '.ts'))
        if (fxNames.length > 0) parts.push(`// === réglages des effets (panneau d'inspection) ===\nµ._mjs_fxCatalog = ${JSON.stringify(devCatalog(fxNames))};`)
      }
    }
    // la table des alias d'effets utilisés plusieurs fois : dans le cœur de l'appli, et là seulement si une pose y renvoie
    const aliasTable = this.aliasSource(used)
    if (aliasTable) parts.push(aliasTable)
    // Motif dominant de ce genre de bogue :
    // « erreur avalée → build vert ». Un `runtimeDir` introuvable/mal résolu
    // (ex. le bug URL.pathname corrigé dans locateRuntimeDir ci-dessus, ou
    // une config `runtimeDir` explicite fausse) faisait sauter CHAQUE fichier
    // via le `continue` ci-dessus, SANS qu'aucune erreur ne remonte :
    // `mjs_core.js` s'écrivait VIDE (ou partiel si un SEUL module manque),
    // le build se terminait « avec succès », et l'app entière était
    // mort-née au premier chargement (`µ` undefined pour TOUT composant, ou
    // `µ.Router`/`µ.ajax`/etc. manquants selon le module sauté). On ne
    // tolère plus le moindre fichier runtime absent.
    if (missing.length > 0) {
      throw new Error(t('bundler.index.runtime-not-found', { missing: missing.length, total: orderedFiles.length, dir: this.runtimeDir, list: missing.join(', ') }))
    }
    // lectures `µ.debug` mortes en prod : `define: { 'µ.debug': 'false' }` ne peut rien (µ est une
    // variable LOCALE du cœur, esbuild n'applique pas un define derrière une déclaration locale, cf.
    // minify.ts) ; en prod minifiée, chaque LECTURE `µ.debug` (jamais une écriture `µ.debug = …`, exclue par
    // le lookahead) devient l'identifiant libre `MJS_DEBUG`, que `minifyJs` reçoit en
    // `define: { MJS_DEBUG: 'false' }` → chaque `if (µ.debug)` part en DCE réel. Hors prod, minifié ou non,
    // rien ne change : les sources gardent `µ.debug`, la bascule console `µ.debug = true` reste vivante,
    // et les tests qui évaluent ces fichiers bruts n'ont rien à connaître
    const debugDead    = this.isProd() && this.shouldMinify()
    const withoutDebug = debugDead
      ? parts.join('\n').replace(/(?<![\w$.])µ\.debug(?![\w$])(?!\s*=[^=])/g, 'MJS_DEBUG')
      : parts.join('\n')
    // en production, les messages de la console ne portent plus leur texte français de secours : ils
    // sortent du fichier de leur langue (cf. compileMessageFiles)
    // le chargement d'avance des messages (bloc balisé de mjs_init.ts) ne reste au cœur que si le
    // réglage `messages: 'idle'` le demande, en production
    const withMessages = this.isProd() && this.messagesMode === 'idle' ? withoutDebug : withoutDebug.replace(/^\/\/ <msg-idle>\n[\s\S]*?^\/\/ <\/msg-idle>\n/m, '')
    // le code qui demande ensemble les sections d'un module (bloc balisé de mjs_i18n.ts, `@i18n 'a' 'b'`, et les lignes balisées de même que
    // `__i18nAskSection` porte pour lire les sections en plus et `__i18nBoot` pour son rejeu du démarrage) ne reste au cœur que si une unité
    // de ce build en écrit : sinon le cœur est identique, à l'octet, à celui d'avant ces blocs
    const withPacks  = used.has(I18N_PACKS) ? withMessages : withMessages.replace(/^\/\/ <i18n-packs>\n[\s\S]*?^\/\/ <\/i18n-packs>\n\n/m, '').replace(/^[ \t]*\/\/ <i18n-packs-read>\n[\s\S]*?^[ \t]*\/\/ <\/i18n-packs-read>\n/m, '').replace(/^[ \t]*\/\/ <i18n-packs-startup>\n[\s\S]*?^[ \t]*\/\/ <\/i18n-packs-startup>\n/m, '')
    // l'accroche de l'indicateur de chargement (`*loader`, bloc balisé de mjs_i18n.ts) : seulement si une unité de ce build, ou la configuration,
    // l'écrit ; sinon le cœur d'une appli traduite n'en porte pas un octet. Le rendu des barres grises (`*skeleton`) reste, lui, au cœur : le secours de `wait` s'en sert
    const withLoader  = used.has(I18N_LOADER) ? withPacks : withPacks.replace(/^\/\/ <i18n-loader>\n[\s\S]*?^\/\/ <\/i18n-loader>\n\n/m, '').replace(/^[ \t]*\/\/ <i18n-loader-call>\n[\s\S]*?^[ \t]*\/\/ <\/i18n-loader-call>\n/gm, '')
    // la file des boucles qui écrivent l'état (blocs balisés `<loops>` de mjs_init.ts, de `_mjs_invalidate`, mjs_element.ts, et de ses champs hors garde du rechargement à chaud, mjs_hotswap.ts) : seulement si le
    // compilateur a enveloppé une boucle dans une unité de ce build (generator/loop-batch.ts) ; sinon le cœur est identique, à l'octet, à celui d'avant
    const withLoops  = used.has(LOOPS) ? withLoader : withLoader.replace(/^[ \t]*\/\/ <loops>\n[\s\S]*?^[ \t]*\/\/ <\/loops>\n/gm, '')
    // les blocs balisés du cœur qu'une appli qui n'écrit pas la fonction ne paie pas — le texte reste celui d'avant, à l'octet, quand elle
    // l'écrit : la reprise d'une sortie en cours (`<transitions>` de mjs_if.ts, mjs_key.ts et mjs_for.ts) avec mjs_destroy_hooks.ts, seul
    // fichier qui pose `_mjs_dying` ; les réveils retenus des lignes (`<retained-wakes>`, mjs_for.ts) quand une unité marque les composants
    // d'une ligne peuplée après son insertion ou d'une branche de `{if}` de ligne (`_mjs_waitRow`) ; l'index des liaisons filtrées par valeur (`<filtered-bindings>`, mjs_for.ts) quand une unité en écrit
    // une ; la balise de `<@view>` (`<view-tag>`, mjs_init.ts) quand une unité en écrit une, ou avec le routeur ou les liens ; `matches` et
    // `animate` insensibles à une méthode du composant (`<native>`, mjs_element.ts) quand une unité les appelle ; la machinerie des valeurs
    // dérivées (`<derived-values>`, mjs_element.ts, mjs_init.ts et mjs_store_globals.ts : `_mjs_setComputed`, l'horloge et ses comptes) quand une
    // unité en a une (`µ._mjs_setComputed`) ; l'appel du moteur de reprise du DOM serveur (`<server-resume>`, mjs_element.ts) avec
    // mjs_hydrate.ts, seul fichier qui le pose. Un build de développement complet garde les liaisons filtrées, la balise de `<@view>` et les
    // aides natives : l'atelier de thème, compilé à la volée hors de ce build, et le panneau d'inspection (l'éclair de *flash) partagent ce
    // cœur. Tout build qui n'est pas de production garde la machinerie des valeurs dérivées, cœur nu compris : l'atelier de thème et le
    // journal d'erreurs, compilés à la volée, en ont, et leur page ne peut pas la joindre (l'horloge se compte dans `_set` et
    // `_mjs_notifyMutation`)
    const full         = !coreOnly && !this.isProd()
    const withoutBlock = (text: string, name: string): string => text.replace(new RegExp(`^[ \\t]*\\/\\/ <${name}>\\n[\\s\\S]*?^[ \\t]*\\/\\/ <\\/${name}>\\n`, 'gm'), '')
    let slim         = withLoops
    if (!selectedFiles.includes('mjs_destroy_hooks.ts')) slim = withoutBlock(slim, 'transitions')
    // le retour d'une sortie en cours (`<exit-reverse>`, mjs_for.ts et mjs_easing.ts) : seulement si une unité de ce build écrit `:in`, `:out`
    // ou `:transition` — les crochets de destruction joints pour `:attach`, `:this=!`, `:flip` ou un effet n'en emportent rien
    if (!selectedFiles.includes('mjs_destroy_hooks.ts') || !used.has(TRANSITION_DIRECTIVES)) slim = withoutBlock(slim, 'exit-reverse')
    // la passe en microtâche des `µeffect` (`<reffets-pass>`, `_mjs_invalidate` de mjs_element.ts) avec mjs_effect.ts, seul fichier qui inscrit un reffet
    if (!selectedFiles.includes('mjs_effect.ts')) slim = withoutBlock(slim, 'reffets-pass')
    // le choix des reffets au rendu demandé par un état partagé (`<reffets-state>` : mjs_element.ts, mjs_effect.ts, mjs_signals.ts, mjs_runes.ts, mjs_state.ts, mjs_store.ts) : seulement avec un reffet (mjs_effect.ts) et un état partagé (mjs_runes.ts, que suivent `µ.state` et les magasins), et pas quand tous les reffets doivent passer (`reffetsAll` : `reffets: "all"`, `proxy: false`) ; sinon le texte d'avant, gardé en commentaire (`<no-reffets-state>`), reprend sa place : le cœur est celui d'avant, à l'octet
    if (selectedFiles.includes('mjs_effect.ts') && selectedFiles.includes('mjs_runes.ts') && !this.reffetsAll) slim = withoutBlock(slim, 'no-reffets-state')
    else slim = withoutBlock(slim, 'reffets-state').replace(/^[ \t]*\/\/ <no-reffets-state>\n([\s\S]*?)^[ \t]*\/\/ <\/no-reffets-state>\n/gm, (_, body: string) => body.replace(/^([ \t]*)\/\/ ?/gm, '$1'))
    if (!used.has(RETAINED_WAKES)) slim = withoutBlock(slim, 'retained-wakes')
    // l'aide qui garde le nettoyage d'une attache (`<attach-keep>`, mjs_destroy_hooks.ts) : seulement si une unité de ce build a une
    // attache ; un build de développement complet la garde, pour une attache compilée à la volée hors de ce build
    if (!used.has(ATTACH_KEEP) && !full) slim = withoutBlock(slim, 'attach-keep')
    // les pages d'une table de routes chargées au repos et demandées par le routeur (`<routes-idle>`, mjs_router.ts, mjs_autoloader.ts)
    if (!used.has(ROUTES_IDLE)) slim = withoutBlock(slim, 'routes-idle')
    // les sections de traduction des pages préchargées au repos (`<page-sections>`, mjs_router.ts et mjs_i18n.ts) : seulement quand une page
    // part au repos et qu'un module déclare une section (`@i18n`) ; sinon le cœur est celui d'avant, à l'octet (cf. pageSections, manifest.ts)
    if (!used.has(ROUTES_IDLE) || !this.pendingChecks.some((c) => (c.checks.idlePages ?? []).length > 0) || !this.pendingChecks.some((c) => (c.checks.sections ?? []).length > 0)) slim = withoutBlock(slim, 'page-sections')
    // l'attente commune des files du repos (`<idle>`, mjs_autoloader.ts, et le compte des demandes en vol, mjs_ajax.ts) : avec les pages d'une table de routes au repos, ou avec un composant écrit seulement sous un `{if}` fermé sous blocks.preload "idle" (`µIdle` du manifeste)
    if (!used.has(ROUTES_IDLE) && !(this.blocksPreload === 'idle' && this.pendingComponentDeps.some(e => e.deps.some(d => d.startsWith('?'))))) slim = withoutBlock(slim, 'idle')
    // les props livrées aux composants d'une branche, d'un bloc `{key}` ou de la racine avant leur entrée dans la page (`<child-props>`,
    // mjs_element.ts, mjs_if.ts, mjs_key.ts, et la recherche des liens à précharger qui attend l'entrée du contenu retenu, mjs_ujs.ts) quand
    // une unité en livre
    if (!used.has(CHILD_PROPS) && !full) slim = withoutBlock(slim, 'child-props')
    // l'écouteur vide posé sur les balises d'un type qui peut retenir le défilement (`<cancelable-zones>`, mjs_element.ts, mjs_for.ts, mjs_hydrate.ts et
    // mjs_hotswap.ts) quand un composant de ce build garde touchstart, touchmove ou wheel non passif (cf. CANCELABLE_ZONES) ; un build de développement
    // complet le garde : un gestionnaire qui annule peut arriver par le rechargement à chaud, sans reconstruction du cœur
    if (!used.has(CANCELABLE_ZONES) && !full) slim = withoutBlock(slim, 'cancelable-zones')
    if (!used.has(FILTERED_BINDINGS) && !full) slim = withoutBlock(slim, 'filtered-bindings')
    if (!used.has(VIEW_TAG) && !selectedFiles.includes('mjs_router.ts') && !selectedFiles.includes('mjs_ujs.ts') && !full) slim = withoutBlock(slim, 'view-tag')
    // le suivi des vues par le routeur (bloc `<router-view>` de mjs_init.ts : une `<@view>` qui paraît ou sort de la page) : avec le routeur seulement
    if (!selectedFiles.includes('mjs_router.ts')) slim = withoutBlock(slim, 'router-view')
    if (!used.has(NATIVE_HELPERS) && !full) slim = withoutBlock(slim, 'native')
    // la classe étalée (`<spread-class>`, mjs_element.ts et mjs_dynamic.ts) : seulement si une unité de ce build étale sur un composant, sur
    // `<@module>` ou sur une balise ordinaire qui porte une classe écrite ; la classe seule de ces deux derniers (`<spread-class-only>`) et les
    // attributs qu'un étalement pose sur la balise d'un composant (`<spread-component>`) : chacun seulement si une unité de ce build en a besoin
    if (!used.has(SPREAD_CLASS) && !full) slim = withoutBlock(slim, 'spread-class')
    if (!used.has(SPREAD_TAG_CLASS) && !full) slim = withoutBlock(slim, 'spread-class-only')
    if (!used.has(SPREAD_COMPONENT) && !full) slim = withoutBlock(slim, 'spread-component')
    // l'attribut global calculé sur la balise d'un composant (`<attr-global>`, mjs_element.ts) : seulement si une unité de ce build en écrit un
    if (!used.has(GLOBAL_ATTR_COMPONENT) && !full) slim = withoutBlock(slim, 'attr-global')
    // les deux parties de mjs_dynamic.ts (`<dynamic-element>` : µ._updDynEl ; `<dynamic-module>` : µ._updModule et ses aides), qui ne se servent pas
    // l'une de l'autre : en production, chacune seulement si une unité de ce build l'appelle. Le module demandé par `runtime` (`'all'`, ou `'dynamic'`
    // dans la liste) les garde toutes deux, comme tout build qui n'est pas de production. Le bloc de la classe étalée qu'une partie retirée contient
    // part avec elle : `withoutBlock` va d'une marque ouvrante à la première marque fermante du même nom
    const fullDynamic = !this.isProd() || this.runtime === 'all' || (Array.isArray(this.runtime) && this.runtime.includes('dynamic'))
    if (!used.has(DYNAMIC_ELEMENT) && !fullDynamic) slim = withoutBlock(slim, 'dynamic-element')
    if (!used.has(DYNAMIC_MODULE) && !fullDynamic) slim = withoutBlock(slim, 'dynamic-module')
    if (!used.has(DERIVED_VALUES) && this.isProd()) slim = withoutBlock(slim, 'derived-values')
    // le choix gardé d'une `µderived` écrite (`<derived-choice>`) : en production, seulement si une unité de ce build en écrit une
    if (!used.has(DERIVED_CHOICE) && this.isProd()) slim = withoutBlock(slim, 'derived-choice')
    // `µrefresh` (`<refresh>`, mjs_element.ts ; `µrefresh($$x)`, mjs_store_globals.ts) : en production, seulement si une unité de ce build l'écrit ; le contrôle des valeurs
    // précises (`<derived-check>` : refaites et comparées quand elles servent leur dernier calcul) n'existe qu'hors production
    if (!used.has(REFRESH_RUNE) && this.isProd()) slim = withoutBlock(slim, 'refresh')
    if (this.isProd()) slim = withoutBlock(slim, 'derived-check')
    // l'avertissement d'un `µrefresh` ignoré pendant un rendu : en développement seulement, la garde reste
    if (this.isProd()) slim = withoutBlock(slim, 'refresh-notice')
    // `id:` de µafter / µevery (`<named-timers>`, mjs_every.ts) et minuterie posée hors de tout composant actif
    // (`<page-timers>`) : en production, seulement si un appel en a besoin (relevés appel par appel, cf. features.ts)
    if (!used.has(EVERY_ID) && this.isProd()) slim = withoutBlock(slim, 'named-timers')
    if (!used.has(EVERY_PAGE) && this.isProd()) slim = withoutBlock(slim, 'page-timers')
    // l'avertissement d'une minuterie que le relevé n'a pas vue (`<timers-notice>`, mjs_every.ts) : en développement
    // seulement ; ses drapeaux (`<timers-seen-page>`, `<timers-seen-id>`) disent ce que le relevé a vu
    if (this.isProd()) slim = withoutBlock(slim, 'timers-notice')
    // l'avis de deux formulaires au même id (mjs_form_answers.ts) : du développement seul, sa détection comprise
    if (this.isProd()) slim = withoutBlock(slim, 'forms-notice')
    if (!used.has(EVERY_PAGE)) slim = withoutBlock(slim, 'timers-seen-page')
    if (!used.has(EVERY_ID)) slim = withoutBlock(slim, 'timers-seen-id')
    // l'avertissement d'un appel de µ.ajax que le relevé n'a pas lu, et d'un ancien nom d'option (`<ajax-call-notice>`, mjs_ajax.ts) :
    // en développement seulement ; son drapeau (`<ajax-call-seen>`) dit ce que le relevé a vu
    if (this.isProd()) slim = withoutBlock(slim, 'ajax-call-notice')
    if (!used.has(AJAX_CALL)) slim = withoutBlock(slim, 'ajax-call-seen')
    // le reffet d'avant l'écran (`<reffet-before>`, mjs_effect.ts et mjs_element.ts) et celui d'un magasin (`<reffet-store>`, mjs_effect.ts) : en
    // production, seulement si une unité de ce build en écrit un — sinon le cœur est celui d'avant, à l'octet. Tout autre build les garde, comme
    // les valeurs dérivées
    if (!used.has(EFFECT_BEFORE) && this.isProd()) slim = withoutBlock(slim, 'reffet-before')
    if (!used.has(EFFECT_STORE) && this.isProd()) slim = withoutBlock(slim, 'reffet-store')
    // la racine des reffets lancés à la demande (`<reffet-root>`, mjs_effect.ts), la fin d'un magasin (`<store-fine-grained>`, mjs_store.ts et
    // mjs_effect.ts) et le gestionnaire de `<@window>` hors du calcul en cours (`<signals-free-handler>`, mjs_signals.ts) : en production, seulement
    // si une unité de ce build écrit `µeffect.root`, `.destroy(` ou un tel gestionnaire — sinon le cœur d'avant, à l'octet
    if (!used.has(EFFECT_ROOT) && this.isProd()) slim = withoutBlock(slim, 'reffet-root')
    if (!used.has(STORE_DESTROY) && this.isProd()) slim = withoutBlock(slim, 'store-fine-grained')
    if (!used.has(SIG_FREE) && this.isProd()) slim = withoutBlock(slim, 'signals-free-handler')
    // ce même gestionnaire laissé tel quel (`<free-handler-no-signals>`, mjs_element.ts) : seulement dans un cœur qui en a un, sans graphe des signaux ;
    // et, sans graphe, toujours dans un build de développement complet, que partage l'atelier de thème, compilé à la volée hors de ce build, qui en écrit un
    if ((!used.has(SIG_FREE) && !full) || selectedFiles.includes('mjs_signals.ts')) slim = withoutBlock(slim, 'free-handler-no-signals')
    if (!selectedFiles.includes('mjs_hydrate.ts')) slim = withoutBlock(slim, 'server-resume')
    // la clé de la réconciliation offerte à `@flip` (`<flip>`, mjs_for.ts) avec mjs_flip.ts, seul fichier qui la lit
    if (!selectedFiles.includes('mjs_flip.ts')) slim = withoutBlock(slim, 'flip')
    // les écritures branchées sur le graphe des signaux (`<signals>` : mjs_element.ts, mjs_store_globals.ts, mjs_store.ts, mjs_state.ts, mjs_form.ts) avec
    // mjs_signals.ts, seul fichier qui pose µ._mjs_sigWrite : une appli sans valeur dérivée ni reffet reçoit le cœur d'avant, à l'octet
    if (!selectedFiles.includes('mjs_signals.ts')) slim = withoutBlock(slim, 'signals')
    // la file des reffets du graphe qui ne sont pas d'un composant (`<signal-queue>`, mjs_signals.ts) : en production, seulement si une unité
    // appelle `µ._mjs_sigEffect`, `µ._mjs_sigRoot` ou `µ._mjs_sigDispose` (SIG_QUEUE, features.ts) ; les reffets des composants n'y passent pas
    else if (!used.has(SIG_QUEUE) && this.isProd()) slim = withoutBlock(slim, 'signal-queue')
    // l'attente d'une instance paresseuse (`<wake-up>`, mjs_element.ts et mjs_autoloader.ts) avec mjs_wake.ts, seul fichier qui la pose : une appli sans `@wake`
    // reçoit le cœur d'avant, à l'octet
    if (!selectedFiles.includes('mjs_wake.ts')) slim = withoutBlock(slim, 'wake-up')
    // les références `:this` d'une page mise en mémoire, gardées (`<page-cache>`, mjs_element.ts) avec mjs_page_cache.ts, seul fichier qui
    // parque une page : une appli sans routeur, navigation ni modale reçoit le cœur d'avant, à l'octet
    if (!selectedFiles.includes('mjs_page_cache.ts')) slim = withoutBlock(slim, 'page-cache')
    // l'écoute des signes d'intention et le passage à la vue de ce que l'utilisateur a fait dans la page du serveur (`<wake-intent>`,
    // mjs_wake.ts) : en production, seulement si une unité de ce build écrit `@wake=interaction`, ou si `runtime` demande le réveil (un
    // `mjs-wake` écrit à la main dans une page du serveur) ; une appli qui n'écrit que `@wake=view` n'en paie rien
    const noIntent = !used.has(WAKE_INTERACTION) && this.isProd() && this.runtime !== 'all' && !(Array.isArray(this.runtime) && this.runtime.includes('wake'))
    if (noIntent) slim = withoutBlock(slim, 'wake-intent')
    // ce que le visiteur a tapé dans la page du serveur avant le démarrage, que la liaison d'un champ écrit dans sa variable (`<server-input>`,
    // mjs_element.ts et mjs_wake.ts) : dans une construction qui peut rendre côté serveur (cf. rendersOnServer), en production seulement si une
    // unité lie un champ (FIELD_BIND) — une appli sans rendu serveur reçoit le cœur d'avant, à l'octet. La place d'un élément (`<server-places>`,
    // mjs_element.ts) la sert, comme le réveil paresseux ; la recherche d'une place et sa marque (`<field-places>`) la servent, comme le passage
    // à la vue de `@wake=interaction`
    const fieldInput = this.rendersOnServer() && (used.has(FIELD_BIND) || !this.isProd())
    const wake       = selectedFiles.includes('mjs_wake.ts')
    if (!fieldInput) slim = withoutBlock(slim, 'server-input')
    if (!fieldInput && !wake) slim = withoutBlock(slim, 'server-places')
    if (!fieldInput && !(wake && !noIntent)) slim = withoutBlock(slim, 'field-places')
    // les accroches des avertissements du développement (`<development>`, mjs_element.ts), que seul mjs_debug.ts lit : retirées de tout cœur
    // qui ne l'embarque pas (production, cœur nu), qui redevient celui d'avant elles, à l'octet
    if (!full) slim = withoutBlock(slim, 'development')
    // les options de `{await}` qu'aucune unité n'écrit (cf. AWAIT_KEEP, features.ts) : en production, mjs_await.ts et mjs_hydrate.ts redeviennent
    // ceux d'un cœur sans elles, à l'octet. Tout build qui n'est pas de production les garde, cœur nu compris, comme les valeurs dérivées : un
    // composant compilé à part, à la volée, y trouve celles qu'il emploie (sur un cœur qui ne les a pas, il le dit, cf. compileAwait)
    if (!used.has(AWAIT_KEEP) && this.isProd()) slim = withoutBlock(slim, 'wait-kept')
    if (!used.has(AWAIT_PENDING) && this.isProd()) slim = withoutBlock(slim, 'wait-pending')
    if (!used.has(AWAIT_SIGNAL) && this.isProd()) slim = withoutBlock(slim, 'wait-signal')
    // les morceaux du magasin qui se charge seul (mjs_load.ts) qu'une appli ne paie que s'ils servent : ce que lit le rendu serveur (`<load-server>`)
    // dans une construction qui rend côté serveur (cf. rendersOnServer) ; l'écoute du retour sur l'onglet et du réseau (`<load-review>`) quand une
    // unité écrit 'focus' ou 'online' (LOAD_REVIEW) ; l'oubli de toutes les adresses (`<load-forget>`) quand une unité écrit `µload.clear`
    // (LOAD_FORGOTTEN) ; l'aide de ses avertissements (`<load-notice>`) quand le niveau de console de production les
    // retire du code envoyé ('error', 'silent' : les appels µ.warn du runtime partent, cf. runtimeCallsCut) ; l'avertissement d'un appel écrit
    // hors du script et le code qui le surveille (`<load-dev>` : le gabarit, racine comprise, un µeffect, une aide du gabarit, une ligne de {for})
    // seulement en développement — aucune construction de production ne les emporte, minifiée ou non, à tout niveau de console
    if (selectedFiles.includes('mjs_load.ts')) {
      if (!this.rendersOnServer()) slim = withoutBlock(slim, 'load-server')
      if (!used.has(LOAD_REVIEW)) slim = withoutBlock(slim, 'load-review')
      if (!used.has(LOAD_FORGOTTEN)) slim = withoutBlock(slim, 'load-forget')
      if (this.tracesCut() && runtimeCallsCut(this.prodLogLevel()).includes('warn')) slim = withoutBlock(slim, 'load-notice')
      if (this.isProd()) slim = withoutBlock(slim, 'load-dev')
    }
    // les messages du développement de la valeur dérivée qui attend (`<wait-dev>`, mjs_await_derived.ts : lecture faite avant sa
    // première réponse, erreur que rien ne lit) : aucune construction de production ne les emporte
    if (selectedFiles.includes('mjs_await_derived.ts') && this.isProd()) slim = withoutBlock(slim, 'wait-dev')
    // son code serveur (`<wait-server>` : ce que lit le rendu, `µ._ssrAwait`, et l'échec qui ne s'écrit pas dans la page) : seulement dans une
    // construction qui peut rendre côté serveur (cf. rendersOnServer), comme `<load-server>` ; la reprise d'une page servie part dans tout client
    if (selectedFiles.includes('mjs_await_derived.ts') && !this.rendersOnServer()) slim = withoutBlock(slim, 'wait-server')
    // l'aide qui tait un chargement coupé par le départ de la page (`<page-start>`, mjs_init.ts) : seulement si un fichier
    // du cœur, ou un fichier d'effet à part, l'appelle (les chargeurs des composants, des langues, des effets, des feuilles et
    // des variantes à la demande, µajax pour une lecture restée sans réponse) ; leurs appels la cherchent avant de s'en servir. Lu sur le texte : un chargeur ajouté
    // demain la garde sans qu'on y pense
    // ce que le rendu serveur relit d'un composant (`<server-info>` : µ._ssrInfo, mjs_element.ts, et son enveloppe du variant appliqué,
    // mjs_layout_variant.ts) : en production, seulement dans une construction qui peut rendre côté serveur (cf. rendersOnServer) ; les moteurs
    // de rendu (server/renderToString.ts, server/render-browser.ts) bâtissent le leur, avec `serverRender`. Tout build qui n'est pas de
    // production le garde : un rendu serveur essayé sur un cœur de développement le lit
    if (this.isProd() && !this.rendersOnServer()) slim = withoutBlock(slim, 'server-info')
    // les racines observées avant le départ du chargeur, relues à ce départ (`<early-loader>`, mjs_autoloader.ts) : seul un cœur minifié s'en
    // passe, ses noms internes y sont raccourcis et un composant compilé à part, tel que `transpile` le rend, ne s'y branche pas ; tout autre
    // build les garde, production sans minification comprise
    if (this.shouldMinify()) slim = withoutBlock(slim, 'early-loader')
    // les aides d'écriture qu'aucune unité de ce build ne nomme (cf. ATTR_UPDATE, features.ts) : en production, chacune part si le cœur assemblé,
    // effets à part compris, ne s'en sert plus — lu sur le texte, sans ses lignes de commentaire, dans l'ordre où elles s'appellent (la mise à jour
    // d'un attribut appelle la valeur d'un <select> et le filtre). Un module du cœur qui s'en sert (balise dynamique, étalement, fenêtres, types
    // d'un <select>…) les garde sans qu'on y pense. Tout build qui n'est pas de production les garde, comme les valeurs dérivées (un composant
    // compilé à la volée, atelier de thème ou journal d'erreurs, s'en sert), et le cœur demandé tout entier (`runtime: 'all'`). En production, la
    // page du journal, servie par son jeton, joint celles qu'elle appelle et que ce cœur n'a plus (VIEWER_RUNTIME, server/viewer-page.ts)
    if (this.isProd() && this.runtime !== 'all') {
      // [bloc, signal du relevé des unités, nom de l'aide dans le texte du cœur, quel que soit son objet]
      const helpers: Array<[string, string, RegExp]> = [
        ['attr-upd',      ATTR_UPDATE,   /\._mjs_updAttr(?:Node)?\b/],
        ['attr-select',   ATTR_SELECT,   /\._mjs_selVal\b/],
        ['pending-props', PROPS_PENDING, /\._mjs_pend\b/],
        ['attr-filter',   ATTR_FILTER,   /\._mjs_(?:safeAttr|isExecUrlAttr|URL_ATTRS|DANGER_SCHEMES|ctrlCharRe|schemeRe)\b/],
        ['root-text',     ROOT_TEXT,     /\._mjs_updText\b/],
      ]
      const noComments = (text: string): string => text.replace(/^[ \t]*\/\/.*$/gm, '')
      const effects    = noComments(chunkTexts.join('\n'))
      for (const [name, signal, named] of helpers) {
        if (used.has(signal)) continue
        const without = withoutBlock(slim, name)
        if (!named.test(noComments(without)) && !named.test(effects)) slim = without
      }
      // les aides que plus rien ne nomme (cf. LONE_HELPERS, features.ts) : la même lecture du texte du cœur ; le signal de chacune est son
      // nom écrit où que ce soit dans le texte entier d'une unité, jamais le relevé des appels de la garde du contrat, qui met de côté ce
      // qu'il ne tient pas pour du code ; la clé `runtime` qui demande son module par son nom la garde aussi
      for (const [name, members, module] of LONE_HELPERS) {
        if (used.has(loneHelperSignal(name)) || (module !== undefined && Array.isArray(this.runtime) && this.runtime.includes(module))) continue
        const named   = new RegExp(`\\.(?:${members.join('|')})\\b`)
        const without = withoutBlock(slim, name)
        if (!named.test(noComments(without)) && !named.test(effects)) slim = without
      }
      // la défaite des attaches et des références d'un composant qui quitte la page (`<attached>`, mjs_element.ts, disconnectedCallback) : elle
      // part si aucune unité n'en pose (cf. ATTACHMENTS) et si le cœur assemblé sans elle, effets à part compris, ne nomme plus leur liste
      if (!used.has(ATTACHMENTS)) {
        const named   = /\._mjs_attachments\b/
        const without = withoutBlock(slim, 'attached')
        if (!named.test(noComments(without)) && !named.test(effects)) slim = without
      }
      // la copie d'avant d'une écriture que µinspect suit (`<snapshot>`, mjs_init.ts) : seul mjs_inspect.ts note les variables suivies, et il
      // pose sa propre copie, profonde ; sans lui, personne ne l'appelle
      if (!selectedFiles.includes('mjs_inspect.ts')) slim = withoutBlock(slim, 'snapshot')
    }
    // les deux aides de lecture des enveloppes (`<wrapper-helpers>`, mjs_init.ts) : sans l'enveloppe de l'état (réglage `proxy: false`),
    // elles partent si le cœur assemblé, effets à part compris, ne les nomme plus — µ.state et µ.Store, qui s'en servent, les gardent
    if (this.withoutProxy) {
      const withoutCommentLines = (text: string): string => text.replace(/^[ \t]*\/\/.*$/gm, '')
      const withoutHelpers      = withoutBlock(slim, 'wrapper-helpers')
      if (!/\._mjs_(?:readFn|fixed)\b/.test(withoutCommentLines([withoutHelpers, ...chunkTexts].join('\n')))) slim = withoutHelpers
    }
    // les clés qui atteignent un même objet, notées pour les prévenir toutes (`<shared-object>`, mjs_element.ts : `_mjs_wrapDeep` sans
    // l'enveloppe, et `_mjs_notifyMutationAliased`) : en production sans l'enveloppe de l'état (réglage `proxy: false`), elles partent si le
    // cœur assemblé, effets à part compris, ne lit plus ces notes ni n'appelle ces deux méthodes (mutations profondes, `µrefresh`, valeurs
    // dérivées, carnet) ; l'objet est alors rangé tel quel et seule la clé écrite est prévenue (les lignes `<no-shared-object>`). Tout autre
    // build garde le texte d'avant, à l'octet
    const withoutShared    = projectBlocks(slim, { 'shared-object': false })
    const sharedRead       = /\._mjs_(?:rootsByTarget|notifyMutationAliased|wrapDeep)\b/.test([withoutShared, ...chunkTexts].join('\n').replace(/^[ \t]*\/\/.*$/gm, ''))
    slim                 = this.isProd() && this.withoutProxy && !sharedRead ? withoutShared : projectBlocks(slim, { 'shared-object': true })
    const withoutPageStart = withoutBlock(slim, 'page-start')
    if (!/µ\._mjs_load(?:ing|Failed)\b/.test([withoutPageStart, ...chunkTexts].join('\n'))) slim = withoutPageStart
    const concatenated = this.isProd() ? stripMsgFallbacks(slim) : slim
    this.traceKeys     = traceKeysIn(concatenated)
    // GARDE DU CONTRAT — dernier mot avant que ce cœur parte sur disque : chaque symbole interne
    // que les unités de ce build APPELLENT doit exister dans le texte qu'on vient d'assembler.
    // Sur `concatenated`, donc AVANT minification, pour la raison de toujours : le minifieur
    // raccourcit les `_mjs_*`/`_upd*` et les rendrait invisibles des deux côtés.
    //
    // Ce que ça rattrape : la sélection ci-dessus repose sur `scanCompiledFeatures`, qui reconnaît
    // un module à un marqueur DANS le code compilé. Un marqueur qui cesse de correspondre (un
    // renommage interne, comme `._updList(` → `._mjs_updList(` en septembre 2026) rend « personne
    // n'en a besoin » — mot pour mot ce que rend « rien à embarquer ». Le module sort du cœur, le
    // build reste vert, et l'application meurt au premier clic. Neuf vues y sont restées deux
    // jours. On ne détecte pas l'erreur de scan (impossible depuis le scan lui-même) : on
    // vérifie le RÉSULTAT, et on refuse de finir.
    //
    // `pendingCoreCalls` est vide hors pipeline complet (bundleRuntime appelée seule, API directe
    // ou tests) : rien de réclamé, rien à vérifier, comportement historique intact.
    const missingSymbols = this.missingCoreSymbolsMemo(chunkTexts.length > 0 ? concatenated + '\n' + chunkTexts.join('\n') : concatenated, this.pendingCoreCalls)
    if (missingSymbols.length > 0) {
      throw new Error(t('bundler.index.contract-core-broken', { missing: missingSymbols.join(', '), modules: orderedFiles.length, core: this.runtime === 'core' }))
    }
    // outils des effets (cf. assertFxTools) : ceux que le cœur embarque, contre ce que les effets (au cœur ou à part) et les outils eux-mêmes appellent
    this.fxToolsEmbarked = new Set(FX_TOOL_KEYS.filter(k => orderedFiles.includes('mjs_' + k + '.ts')))
    this.journalInCore   = orderedFiles.includes('mjs_journal.ts')
    this.assertFxTools(fxModules)
    const minified = await minifyJs(concatenated, {
      force: this.shouldMinify(),
      filename: 'mjs_core.js',
      sourceMap: this.shouldEmitSourceMap(),
      mangleCache: this.mangleCache,
      logLevel: this.prodLogLevel(),
      dev: !this.isProd(),
      runtimeSource: this.isProd(),
      journal: this.journalInCore,
      define: debugDead ? { MJS_DEBUG: 'false' } : undefined,
    })
    // mode 'bundle' : le cœur ne devient JAMAIS un fichier sur disque — gardé en mémoire
    // (bundleVirtualSources), résolu par le plugin esbuild d'emitSingleFile() sous le
    // spécificateur virtuel STABLE 'mjs:core'. Stable = un cache-hit d'unité (CacheEntry.code)
    // reste valide quel que soit le CONTENU du cœur (plus de hash embarqué dans le texte des
    // unités, cf. bandeau de CacheEntry.embeds) — la carte de source suit en inline (cf.
    // emitSingleFile()) plutôt qu'en fichier `.map` séparé, ce cœur n'en ayant plus.
    if (this.jsMode === 'bundle') {
      this.bundleVirtualSources.set('mjs_core', this.withInlineSourceMap(minified.code, minified.map))
      return 'mjs:core'
    }
    const hashed = this.writeHashed('mjs_core', '.js', minified.code, minified.map, esbuiltText(minified))
    return hashed
  }

  // missingCoreSymbolsMemo() : la garde du contrat relit le cœur entier (blanchiment des commentaires et chaînes, ≈ 1 Mo) — près
  // d'une seconde par compile() en développement, même quand rien n'a bougé. Même texte et mêmes appels que le tour précédent :
  // même réponse, rendue sans relire
  private coreContractMemo: { text: string, calls: string, missing: string[] } | null = null

  private missingCoreSymbolsMemo(text: string, calls: Iterable<string>): string[] {
    const key = [...calls].sort().join('\n')
    const memo = this.coreContractMemo
    if (memo !== null && memo.calls === key && memo.text === text) return [...memo.missing]
    const missing = missingCoreSymbols(text, key === '' ? [] : key.split('\n'))
    this.coreContractMemo = { text, calls: key, missing: [...missing] }
    return missing
  }

  // --------------------------------------------------------------------------
  // scanFrameworkVars(f, src) : registre des variables de thème, source 3 — une DÉCLARATION
  // `--<varPrefix>-<nom>:` dans le SOURCE du runtime (mjs_init.ts pose --mjs-surface,
  // --mjs-fg… pour les thèmes clair/sombre embarqués, mjs_modal.ts/mjs_title.ts posent
  // les points de personnalisation de leurs propres composants). `var(--mjs-x)` est une
  // LECTURE, jamais capturée ici (aucun `:` ne suit jamais le nom dans cette forme). Scan
  // sur le SOURCE (pas le bundle minifié) : lignes réelles, doc = commentaire précédent
  // s'il y en a un, exploitables telles quelles par le registre.
  //
  // Un commentaire ne documente que la déclaration qui le suit IMMÉDIATEMENT, et RIEN
  // d'autre — ex. mjs_init.ts pose 8 variables sur une SEULE ligne de template literal
  // (`--mjs-surface:…;--mjs-fg:…;…`) ; sans ce garde, les 8 héritaient TOUTES du même
  // commentaire, situé au-dessus de la feuille entière et sans rapport avec 7 d'entre
  // elles. `doc` n'est donc jamais rempli pour la 2e déclaration d'une même ligne (ou
  // plus loin) — mieux vaut vide que faux.
  // --------------------------------------------------------------------------
  private scanFrameworkVars(f: string, src: string): void {
    const lines = src.split('\n')
    for (let li = 0; li < lines.length; li++) {
      const re = new RegExp(`--${escapeRegex(this.varPrefix)}-([A-Za-z_][A-Za-z0-9_-]*)\\s*:\\s*([^;{}]+)`, 'g')
      const prevLine = li > 0 ? lines[li - 1].trim() : ''
      let doc = prevLine.startsWith('//') ? prevLine.replace(/^\/+\s*/, '') : ''
      let m: RegExpExecArray | null
      while ((m = re.exec(lines[li])) !== null) {
        this.frameworkVarData.push({ file: f, line: li + 1, name: m[1], value: m[2].trim(), doc })
        doc = ''   // consommé par la 1re déclaration — la suivante (même ligne) n'hérite pas
      }
    }
  }

  // --------------------------------------------------------------------------
  // isProd() : définition CANONIQUE et UNIQUE de "build de prod" — utilisée
  // partout où ce choix compte (source maps, exposition window.µ, etc.).
  //
  // Résolution : `env` vaut 'prod' ou 'dev', et rien d'autre. En CLI c'est le DRAPEAU
  // qui le pose — `mjs build` construit en développement, `mjs build --prod` en production.
  // Aucune variable d'ambiance n'entre ici : un `NODE_ENV` qui traîne dans un shell ne doit
  // pas changer ce que produit un build (avant, `'auto'` le consultait).
  //
  // AVANT ce fix, 2 définitions DIVERGENTES
  // coexistaient : `shouldEmitSourceMap()` considérait `forceMinify || NODE_ENV`,
  // l'exposition de `window.µ` ne regardait QUE `NODE_ENV`. Unifiées ici.
  //
  // `minify` NE DÉCIDE PLUS de l'environnement. L'ancienne règle
  // (`minify: true` ⇒ prod) faisait qu'un projet local avec un simple `"minify": true`
  // dans mjs.config.json construisait un build de PRODUCTION sans le savoir : pas de
  // `window.µ`, pas de carte de source, et surtout aucun module d'inspection — le
  // panneau `Ctrl+Shift+Espace` n'existait pas dans le bundle, sans le moindre message.
  // C'est `env` qui porte ce choix maintenant, et `minify` ne fait que minifier.
  // --------------------------------------------------------------------------
  private isProd(): boolean {
    return this.envMode === 'prod'
  }

  // shouldMinify() : politique de minification, INDÉPENDANTE de l'environnement.
  // `'auto'` (défaut) suit `isProd()` — un build de dév n'est donc PLUS
  // minifié, et un `minify: true` posé pour alléger un bundle local ne fait plus passer
  // tout le projet en prod (ce qui retirait le panneau d'inspection sans rien demander).
  // PUBLIC : bundler/startup.ts assemble le fichier de page d'une route prérendue APRÈS ce
  // compile, et doit le minifier selon la MÊME politique (une seule définition). La règle elle-même
  // est `Bundler.minifies()` : le bandeau de cli.ts l'applique avant que le Bundler n'existe.
  shouldMinify(): boolean {
    return Bundler.minifies(this.minifyMode, this.envMode)
  }

  static minifies(mode: boolean | 'auto', env: 'dev' | 'prod'): boolean {
    return mode === 'auto' ? env === 'prod' : mode
  }

  // préfixe public d'une construction, tel que le constructeur le pose : celui donné, sinon dérivé du dossier de sortie tel qu'il est
  // donné (relatif ou absolu). Même normalisation que mjs.config.json : `'/'` seul → aucun préfixe, jamais `//a-xxxxx.js` (URL vers un
  // autre hôte) ; une adresse d'un autre hôte passée à l'API, absolue (`https://cdn…/m`) ou protocole-relative (`//cdn…/m`), garde son
  // `//` et ne perd que ses slashs finaux. Le moteur de rendu s'en sert pour savoir si la compilation d'une construction est la sienne
  // (cf. server/render-compile-dir.ts)
  static urlPrefixFor(opts: { urlPrefix?: string, outputDir?: string }): string {
    const prefix    = opts.urlPrefix ?? deriveUrlPrefix(opts.outputDir ?? 'public/modularjs')
    const otherHost = /^[a-z][a-z0-9+.-]*:\/\//i.test(prefix) || (opts.urlPrefix !== undefined && /^\/\/[^\/]/.test(prefix))
    return otherHost ? prefix.replace(/\/+$/, '') : normalizeUrlPrefix(prefix)
  }

  // oneByte() : le texte ARRÊTÉ d'un fichier JS d'une construction de production compactée, ses caractères au-delà de U+00FF écrits en
  // échappements quand le programme reste le même (cf. one-byte.ts) : le navigateur garde alors ce texte sur un octet par caractère au
  // lieu de deux. S'appelle sur le texte final (repères résolus), AVANT ce qui en dépend : empreinte du nom, écriture, carte de source.
  // En développement, ou en production laissée lisible (`"minify": false`), le texte est rendu tel quel.
  // Une bibliothèque `.js` n'y passe pas : elle est copiée telle quelle, à l'octet près. Les deux manifestes (bundler/manifest.ts) y passent aussi.
  // `readAsModule` : le texte rendu vient d'être lu par acorn en module, avec ce qu'accepte le contrôle ESM (cf. OneByteResult.readAsModule)
  private oneByte(code: string, map?: string): { code: string, map?: string, readAsModule?: boolean } {
    if (!this.isProd() || !this.shouldMinify()) return { code, map }
    const out = oneByteSource(code, map)
    return { code: out.code, map: out.map, readAsModule: out.readAsModule }
  }

  // currentLogLevel()/prodLogLevel() : niveau EFFECTIF de la console (clé `logLevel` de
  // mjs.config.json, cf. resolveLogLevel/config.ts — défauts dev 'log', prod 'error').
  // currentLogLevel() suit l'environnement RÉEL de CE build (émis au manifeste pour le
  // navigateur — cf. writeManifest — et gouverne buildWarn() ci-dessous). prodLogLevel()
  // vaut TOUJOURS le niveau de PROD, quel que soit l'environnement en cours : c'est lui qui
  // pilote la liste `pure` du minifieur en production (cf. tous les appels à minifyJs()). En
  // développement, minifié ou non, rien n'est retiré (`dev` de minifyJs) : minifier n'y fait que minifier.
  private currentLogLevel() {
    return resolveLogLevel(this.logLevel, this.isProd() ? 'prod' : 'dev')
  }

  private prodLogLevel() {
    return resolveLogLevel(this.logLevel, 'prod')
  }

  // buildWarn() : point de sortie UNIQUE des avertissements du bundler vers le terminal —
  // respecte le niveau du terminal (rien en dessous de 'warn') : celui que la clé fixe pour CET environnement,
  // sinon ses avertissements restent visibles, en production aussi (cf. resolveTerminalLogLevel, config.ts).
  // Remplace un `console.warn` direct
  // partout où le contexte a accès à `this` (compile-time — PAS la validation de
  // mjs.config.json elle-même, qui tourne avant que l'environnement dev/prod ne soit connu).
  // PUBLIC : cli.ts l'appelle aussi pour ses propres échos d'avertissements de build
  // (`stats.warnings`, purge d'orphelins) — même bundler, même niveau, un seul filtre.
  // Chaque ligne écrite est retenue pour ce dossier de sources : le prérendu ne la répète pas (cf. warningAlreadyWritten).
  buildWarn(message: string): void {
    if (!logLevelAllows(resolveTerminalLogLevel(this.logLevel, this.isProd() ? 'prod' : 'dev'), 'warn')) return
    printDiagnostic(message, this.colorsEnabled)
    const written = _writtenWarnings.get(this.sourceDir) ?? new Set<string>()
    written.add(message.trim())
    _writtenWarnings.set(this.sourceDir, written)
  }

  // une INFORMATION de construction (les modules optionnels laissés de côté) : visible au même niveau que les avertissements, sans
  // en être un — ni étiquette `[lint.…]`, ni ligne d'aide, ni place dans le bilan. Une fois tant qu'elle ne change pas : `mjs dev`
  // reconstruit le cœur à chaque passe
  private lastBuildInfo = ''
  buildInfo(message: string): void {
    if (message === this.lastBuildInfo) return
    this.lastBuildInfo = message
    if (logLevelAllows(resolveTerminalLogLevel(this.logLevel, this.isProd() ? 'prod' : 'dev'), 'warn')) console.log(message)
  }

  // une transition écrite avec un réglage sans nom (cf. compile(), étape 11) : le fichier qui l'écrit et ses partiels, où sa directive peut s'écrire
  private noteUnnamedSettings(names: string[] | undefined, file: string, partials: string[] | undefined): void {
    for (const name of names ?? []) {
      const files = this.unnamedSettingAnimations.get(name) ?? new Set<string>()
      for (const f of [file, ...(partials ?? [])]) files.add(f)
      this.unnamedSettingAnimations.set(name, files)
    }
  }

  // où s'écrivent `:in=*nom`, `:out=*nom` et `:transition=*nom` (avec leurs modificateurs) : « fichier (ligne N) », un par fichier. Une directive s'écrit dans l'ouverture
  // d'une balise (transpile-msg.ts : balise sur plusieurs lignes, `<` ou `>` dans une valeur ou dans une expression `{…}` du texte sans effet), hors commentaire HTML,
  // `<script>` et `<style>` : la ligne est celle où la directive est écrite, pas celle où la balise s'ouvre. Une vraie balise dans un `<pre>`, un `<code>` ou un `<@@code>`
  // est compilée, donc comptée ; un texte (exemple de code, chaîne du script, contenu d'un `<@@code>`, valeur d'un attribut) ne l'est pas. Un nom que seule une
  // expression cite (`µ.anim.fadde`) n'est écrit par aucune directive : aucun lieu à citer ; avec `unnamedOnly`, les seules directives écrites avec un réglage sans nom (`*toupie(down)`, jamais `*toupie(duration: 200ms)`)
  private transitionSites(name: string, files: string[], unnamedOnly = false): string[] {
    const written = new RegExp('\\B' + SIGN_RE + '(?:in|out|transition)(?:\\.\\w+)*\\s*=\\s*\\*' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w.-])(?:\\(((?:[^()\'"]|\'(?:[^\'\\\\]|\\\\.)*\'|"(?:[^"\\\\]|\\\\.)*")*)\\))?', 'g')
    const sites: string[] = []
    for (const file of files) {
      let content: string
      try { content = readFileSync(file, 'utf-8') } catch { continue }
      const text  = content.replace(/<!--(?:-?>|[\s\S]*?--!?>)|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>/gi, zone => zone.replace(/[^\n]/g, ' '))
      const spans = tagSpans(text, true)
      const found = new Set<number>()
      for (const m of text.matchAll(written)) {
        // m[1] : les réglages entre parenthèses, lus comme le générateur les lit
        if (unnamedOnly && !hasUnnamedSetting(m[1] ?? '')) continue
        const at  = m.index ?? 0
        const tag = spans.find(([start, end]) => at > start && at <= end)
        if (tag && !insideValue(text, tag[0], at)) found.add(text.slice(0, at).split('\n').length)
      }
      if (found.size === 0) continue
      const lines = [...found].sort((a, b) => a - b)
      const line  = lines.length === 1 ? t('bundler.transpile-msg.effect-line', { line: String(lines[0]) }) : lines.length <= 3 ? t('bundler.transpile-msg.effect-lines', { lines: lines.join(', ') }) : ''
      sites.push(file + line)
    }
    return sites
  }

  // le nom le plus proche de celui d'une transition inconnue (deux lettres au plus de différence, une seule mesure : celle du catalogue, où deux lettres interverties
  // comptent pour une) parmi les noms qu'une directive de transition accepte — une transition de la bibliothèque, un effet de l'appli, un effet qui se joue au chargement
  // (`*entree` pour `@in=*entreee`, jamais `*tilt`, que `@in` refuse) ; rien quand aucun n'approche
  private nearestEffectName(name: string): string {
    let nearest  = ''
    let distance = 3
    withProjectEffects(this.effectDefs, () => {
      for (const n of [...Object.keys(EFFECTS), ...Object.keys(this.effectDefs)]) {
        const spec = effectSpec(n)
        if (!spec || !(spec.transition || spec.custom || /'load'/.test(spec.settings.on?.rule ?? ''))) continue
        const d = typoDistance(name, n)
        if (d < distance) { distance = d; nearest = n }
      }
    })
    return nearest
  }

  // lintPush()/lintBuildWarn() : point d'entrée UNIQUE de l'étiquette `[lint.<type>]` côté
  // bundler — étiquette posée EN TEXTE (jamais de couleur ici, cf. printDiagnostic dans
  // buildWarn() ci-dessus et dans la relecture de stats.warnings, cli.ts), `null` si ce type
  // est coupé (`lint.<type>: false`, mjs.config.json) : l'appelant ne pousse alors rien.
  private lintPush(warnings: string[], type: LintType, message: string): void {
    const line = typedLine(type, message, this.lint)
    if (line !== null) warnings.push(line)
  }

  // runBuildChecks() : les contrôles de construction propUnknown, routeUnknown et i18nKeyUnknown (cf. bundler/build-checks.ts), sur les
  // relevés de tous les composants du tour, une fois le projet entier compilé. Relus ici : les modules qu'un composant importe, à toute
  // profondeur (un module qui lit ses attributs les fait compter pour lus, ou le sort du contrôle s'il les lit par un nom calculé), les
  // feuilles partagées de stylesheetsDir (un attribut qu'elles visent compte pour lu sur toute balise) et les feuilles de modèle déposées à
  // la main dans le dossier de sortie (ce qu'elles visent compte pour lu par leur composant)
  private runBuildChecks(warnings: string[], failed: boolean): void {
    const coreDir        = this.coreModulesDir + sep
    const readByFile     = new Map<string, ReturnType<typeof attributeReads> & { routes: boolean }>()
    const readAttributes = (file: string): ReturnType<typeof attributeReads> & { routes: boolean } => {
      let cached = readByFile.get(file)
      if (!cached) {
        let text = ''
        try {
          text = this.sourceText(file)
        }
        catch {
          // un module disparu depuis sa compilation : rien à lire, la construction le dit ailleurs
        }
        cached = { ...attributeReads(text), routes: nameRoutes(text, /\.[cm]?[jt]s$/i.test(file)) }
        readByFile.set(file, cached)
      }
      return cached
    }
    const control  = this.lint?.propUnknown !== false
    const targeted = new Set<string>(control ? this.sharedSheetTargets() : [])
    const dropped  = control ? this.droppedVariantTargets(new Set(this.pendingChecks.map((c) => c.moduleName.toLowerCase()))) : new Map<string, string[]>()
    // la table de routes du projet ne se connaît pas : construction en échec, composant sans relevé, module importé qui nomme `routes`
    let incompleteRoutes = failed || this.checksIncomplete
    const components = this.pendingChecks.map((c) => {
      const core = resolve(c.file).startsWith(coreDir)
      let props  = c.checks.props
      if (!core) {
        if (control) for (const n of c.checks.targets ?? []) targeted.add(n)
        for (const dep of c.deps) {
          if (!/\.(?:civet|coffee|[cm]?js|ts)$/i.test(dep)) continue
          const read = readAttributes(dep)
          if (read.routes) incompleteRoutes = true
          if (!control) continue
          for (const n of read.targets) targeted.add(n)
          if (props !== null) props = read.free ? null : [...props, ...read.names]
        }
        const models = control ? dropped.get(c.moduleName.toLowerCase()) : undefined
        if (props !== null && models) props = [...props, ...models]
      }
      return { file: c.file, moduleName: c.moduleName, core, checks: props === c.checks.props ? c.checks : { ...c.checks, props } }
    })
    const lines = checkProject({
      components,
      targets:     targeted,
      dictionary:  this.i18nDefault,
      lint:        this.lint,
      incompleteRoutes,
      preloadExcept: this.routesPreloadExcept,
    })
    warnings.push(...lines)
  }

  // sharedSheetTargets() : les attributs que visent les feuilles partagées du projet (stylesheetsDir, à toute profondeur) — `[nom]`,
  // `[nom=…]`, `attr(nom)` ; un dossier absent n'en vise aucun, un dossier ou une feuille illisibles (droits, lien cassé) sont passés : un
  // avertissement de plus vaut mieux qu'une construction arrêtée
  private sharedSheetTargets(): string[] {
    const out = [] as string[]
    const see = (dir: string): void => {
      let entries: Dirent[] = []
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      }
      catch {
        // dossier illisible : rien n'y est visé
      }
      for (const e of entries) {
        const path = join(dir, e.name)
        if (e.isDirectory()) see(path)
        else if (/\.(?:sass|scss|css)$/i.test(e.name)) {
          try {
            out.push(...styleTargets(readFileSync(path, 'utf-8')))
          }
          catch {
            // feuille illisible : rien n'y est visé
          }
        }
      }
    }
    see(this.stylesheetsDir)
    return out
  }

  // droppedVariantTargets() : par composant, les attributs que visent ses feuilles de modèle déposées à la main dans le dossier de sortie
  // (`<module>.<nom>.css`, premier niveau, cf. collectUsedFeatures) — le runtime les charge pour `layout="<nom>"`, elles lisent ses
  // attributs comme son propre style ; `modules` : les noms du projet (en minuscules), seuls lus. Un dossier absent, une feuille illisible : rien
  private droppedVariantTargets(modules: ReadonlySet<string>): Map<string, string[]> {
    const out             = new Map<string, string[]>()
    let entries: Dirent[] = []
    try {
      entries = readdirSync(this.outputDir, { withFileTypes: true })
    }
    catch {
      // dossier de sortie absent ou illisible : aucune feuille déposée
    }
    for (const e of entries) {
      const m    = e.isDirectory() ? null : REGEX_VARIANT_FILE.exec(e.name)
      const name = m ? m[1].toLowerCase() : null
      if (name === null || !modules.has(name)) continue
      try {
        out.set(name, [...(out.get(name) ?? []), ...styleTargets(readFileSync(join(this.outputDir, e.name), 'utf-8'))])
      }
      catch {
        // feuille illisible (lien cassé) : rien n'y est visé
      }
    }
    return out
  }

  private lintBuildWarn(type: LintType, message: string): void {
    const line = typedLine(type, message, this.lint)
    if (line !== null) this.buildWarn(line)
  }

  // shouldEmitSourceMap() : gouverné par la clé `sourceMap` de mjs.config.json.
  // Défaut `'dev'` : la carte est émise là où elle sert — poser un point d'arrêt sur SA
  // ligne de `.mjs` pendant qu'on développe — et absente de la prod, où elle publierait
  // la forme lisible du source. `'prod'` pour l'ancien comportement, `'always'` les deux,
  // `'never'` aucune. PUBLIC pour la même raison que shouldMinify() ci-dessus.
  shouldEmitSourceMap(): boolean {
    const m = this.sourceMapMode
    return m === 'always' || (m === 'prod' && this.isProd()) || (m === 'dev' && !this.isProd())
  }

  // --------------------------------------------------------------------------
  // shortModuleName(filePath) : basename sans le préfixe du dossier ancêtre
  // s'il y est. Convention V1 :
  //   `<sourceDir>/tuto/11/11-1/tuto-snippets-card.mjs`  → `snippets-card`
  //   `<sourceDir>/tuto/tuto.mjs`                       → `tuto`  (cas root)
  //   `<sourceDir>/doc/doc-architecture.mjs`            → `architecture`
  //   `<sourceDir>/foo/bar.mjs`                         → `bar` (pas de préfixe)
  //
  // Le tag custom element devient `mjs-<shortName>`, et l'entrée manifest
  // utilise le shortName comme clé. L'autoloader (qui fait
  // `µ.paths[tag.replace('mjs-', '')]`) trouve donc le composant.
  // --------------------------------------------------------------------------
  private shortModuleName(filePath: string): string {
    const base = pageAwareBaseName(filePath)
    // Dossier parent direct (premier segment au-dessous de sourceDir)
    const rel = filePath.replace(this.sourceDir + '/', '')
    const topDir = rel.split('/')[0]
    // Cas root : le fichier est `<topDir>.mjs` lui-même → on garde tel quel
    if (base === topDir) return base
    // Si le basename commence par `<topDir>-`, strip ce préfixe
    if (base.startsWith(topDir + '-')) return base.slice(topDir.length + 1)
    return base
  }

  // --------------------------------------------------------------------------
  // modelsWithShortAliases() : les modèles en fichier publiés aussi sous l'alias court de leur
  // composant — `doc/doc-carte.mjs` s'écrit `<@carte>`, et `<@carte layout="compacte">` doit prendre
  // la balise de `doc/doc-carte.compacte.mjs` (son alias `carte--compacte`) comme `<@doc-carte …>`.
  // Rien sous un alias réservé, qu'un autre composant porte aussi (ambigu) ou qui est le nom d'un vrai
  // composant (c'est lui que la balise désigne) ; rien pour un modèle dont l'alias ne suit pas celui
  // de son composant (rangé dans un autre dossier), sa balise ne mènerait nulle part
  // --------------------------------------------------------------------------
  private modelsWithShortAliases(files: string[], models: Record<string, string[]>): Record<string, string[]> {
    this.modelAliasKeys = new Set()
    if (Object.keys(models).length === 0) return models
    const byBase  = new Map<string, string[]>()
    const byShort = new Map<string, string[]>()
    const shortOf = new Map<string, string>()
    for (const f of files) {
      let base  = ''
      let short = ''
      try {
        base  = pageAwareBaseName(f)
        short = this.shortModuleName(f)
      }
      catch {
        continue   // nom de fichier refusé : sa compilation le dit
      }
      shortOf.set(f, short)
      byBase.set(base, [...(byBase.get(base) ?? []), f])
      byShort.set(short, [...(byShort.get(short) ?? []), f])
    }
    const out = { ...models }
    for (const [base, names] of Object.entries(models)) {
      const own = byBase.get(base)
      if (own?.length !== 1) continue
      const alias = shortOf.get(own[0])!
      if (alias === base || byBase.has(alias) || byShort.get(alias)!.length > 1 || this.isReservedShortcutName(alias)) continue
      const kept = names.filter(name => {
        const model = byBase.get(`${base}--${name}`)
        const tag   = `${alias}--${name}`
        return model?.length === 1 && shortOf.get(model[0]) === tag && !byBase.has(tag) && byShort.get(tag)!.length === 1
      })
      if (kept.length === 0) continue
      out[alias] = kept
      this.modelAliasKeys.add(alias)
    }
    return out
  }

  // variants — alimente pendingLayoutNames pour UN module tout juste compilé
  // (froid OU cache-hit, cf. les deux appels dans _compileMjsInner) : basename ET alias
  // court (mêmes clés que manifestSources/manifestNames), en minuscules. Aucune entrée si
  // le module ne déclare AUCUN variant — c'est ce vide qui, plus tard, dit à
  // resolveTagShortcuts de ne rien vérifier (repli historique du fichier CSS à la main).
  private registerLayoutNames(filePath: string, moduleNameOverride: string | undefined, layoutCss: Record<string, string> | undefined): void {
    const names = Object.keys(layoutCss ?? {})
    if (names.length === 0) return
    const moduleName = moduleNameOverride ?? pageAwareBaseName(filePath)
    const shortName  = moduleNameOverride ?? this.shortModuleName(filePath)
    for (const key of new Set([moduleName.toLowerCase(), shortName.toLowerCase()])) {
      const set = this.pendingLayoutNames.get(key) ?? new Set<string>()
      for (const n of names) set.add(n)
      this.pendingLayoutNames.set(key, set)
    }
  }

  // --------------------------------------------------------------------------
  // Un ALIAS COURT (shortModuleName, ci-dessus) qui retombe sur une des
  // 12 réservées ou le préfixe `core-` n'est JAMAIS publiable — même règle que
  // pour un basename (resolveTagShortcuts), mais un basename est le nom de
  // fichier réel (non négociable, erreur dure) alors qu'un alias n'est qu'un
  // confort (cède en silence + avertissement). Utilisée ICI (aliasTag,
  // _compileMjsInner juste plus bas — pour ne jamais émettre
  // `customElements.define('mjs-<réservé>', …)`) ET dans resolveTagShortcuts
  // (manifeste + pool de résolution manifestNames) — SEULE source de vérité.
  // --------------------------------------------------------------------------
  // `mjs-` — le préfixe appartient au framework, et il l'est
  // DÉJÀ à deux endroits : le tag d'un composant est toujours `mjs-<basename>`, et tout
  // attribut `mjs-*` est ignoré comme prop. Un fichier `mjs-carte.mjs` produirait le tag
  // `<mjs-mjs-carte>` et pourrait entrer en collision avec une variable du framework. La
  // règle bouche ce trou plutôt que d'ajouter une comparaison de listes.
  private isReservedShortcutName(name: string): boolean {
    const lower = name.toLowerCase()
    return AT_RESERVED_NAMES.includes(lower) || lower.startsWith('core-') || lower.startsWith('mjs-')
  }

  // --------------------------------------------------------------------------
  // notePoisonedAlias() : un prétendant de plus sur un alias court AMBIGU (claimShortName,
  // kind 'poisoned'). On garde le BASENAME de chaque rival — c'est ce que l'auteur devra
  // écrire (`<mjs-doc-carte>`), pas le chemin du fichier. Sans doublon, ordre de compilation.
  // --------------------------------------------------------------------------
  private notePoisonedAlias(key: string, file: string): void {
    const names = this.poisonedAliasSources.get(key) ?? []
    const name  = pageAwareBaseName(file)
    if (!names.includes(name)) names.push(name)
    this.poisonedAliasSources.set(key, names)
  }

  // --------------------------------------------------------------------------
  // compileMjs() : .mjs → JS via transpiler V2.
  //
  // Wrappé dans `withState()` pour isoler le `CompilerState` par fichier →
  // permet `Promise.all([compileMjs(f1), compileMjs(f2), ...])` sans race
  // condition sur le state du generator.
  // --------------------------------------------------------------------------
  // `moduleNameOverride` : réservé aux modules cœur (resolveTagShortcuts),
  // compilés depuis `coreModulesDir` sous le nom PLAT `<nom>` (tag mjs-<nom>,
  // plus de préfixe `core-`) plutôt que le basename réel du fichier
  // catalogue. `undefined` en usage normal (composant projet) → comportement
  // inchangé (basename du fichier).
  async compileMjs(filePath: string, moduleNameOverride?: string): Promise<string> {
    // déjà compilé dans cette construction (demandé après la fin de sa compilation : cité par un parent qui démarre tard, repris par la
    // boucle des composants) : la même sortie, sans le recompiler ; gardée avant que la dédup ne l'oublie, jamais après un échec
    const done = this.buildRunStorage.getStore()?.doneComponents
    const key  = `${filePath}\0${moduleNameOverride ?? ''}`
    return done?.get(key) ?? this.compileWithDedup(filePath, () => (withState(() => this._compileMjsInner(filePath, moduleNameOverride)) as Promise<string>).then(path => { done?.set(key, path); return path }))
  }

  // Dédup des compiles concurrents +
  // détection de cycle, PARTAGÉES entre `.mjs` (compileMjs) et `.civet`/
  // `.coffee` (compileScriptModule) : un `.mjs` peut `@import`/`µasset()` un
  // `.civet`, qui peut lui-même référencer un `.mjs`, donc un cycle peut
  // traverser les deux — une dédup séparée par type ne le détecterait pas.
  //
  // Deux problèmes distincts, avant ce fix :
  //   1. COURSE : `compileMjs` n'avait AUCUNE dédup (contrairement à
  //      compileScriptModule, qui en avait déjà une) — le parallelMap
  //      principal ET une résolution `µasset()`/`@import` imbriquée pouvaient
  //      compiler le MÊME fichier CHACUN DE LEUR CÔTÉ → deux hashes pour le
  //      même fichier → le second écrase le premier sur disque → le `.mjs`
  //      qui avait la 1ʳᵉ résolution garde une référence à un fichier
  //      supprimé → import 404 au chargement, build vert.
  //   2. CYCLE : `@import`/`µasset()` circulaire (A → B → A). Sans dédup,
  //      chaque appel relance un compile INDÉPENDANT → récursion infinie
  //      (stack overflow). Avec seulement une dédup NAÏVE (l'ancienne
  //      approche de compileScriptModule) : la 2ᵉ demande pour A retourne la
  //      promesse DÉJÀ EN VOL de la 1ʳᵉ — qui ne peut JAMAIS résoudre
  //      puisqu'elle attend elle-même cette même chaîne → interblocage
  //      SILENCIEUX, build qui ne se termine jamais, sans aucun message.
  //
  // Fix : `AsyncLocalStorage` (même outil déjà utilisé par
  // generator/state.ts `withState`, pour la même famille de besoin — isoler
  // un contexte à travers une chaîne d'`await` imbriqués) trace la CHAÎNE de
  // résolution en cours. Si le fichier demandé y figure déjà, c'est un
  // cycle : throw immédiat et explicite (nommant la boucle) plutôt
  // que récursion ou interblocage. Sinon, dédup normale via Map d'in-flight,
  // et le registre des attentes (`compileWaits`) dit à l'instant où elle se ferme
  // une boucle entre deux fichiers chacun top-level ; le timeout reste le filet
  // de tout autre blocage.
  private compileChainStorage = new AsyncLocalStorage<string[]>()
  private compileInFlight: Map<string, Promise<string>> = new Map()
  // qui attend qui : un fichier → les fichiers dont sa compilation attend la fin, chaque demande imbriquée comptant jusqu'à ce que
  // la compilation demandée finisse. La chaîne ci-dessus ne voit que les demandes imbriquées d'UNE même racine : deux fichiers
  // atteints chacun seul par le scan (chacun sa propre racine) qui se demandent l'un l'autre n'y figurent pas — ce registre, lui,
  // les voit dès que la boucle se ferme
  private compileWaits: Map<string, Set<string>> = new Map()

  // `asker` attend la fin de `promise`, la compilation de `target`
  private noteCompileWait(asker: string | undefined, target: string, promise: Promise<string>): void {
    if (asker === undefined) return
    const waits = this.compileWaits.get(asker) ?? new Set<string>()
    this.compileWaits.set(asker, waits)
    waits.add(target)
    const release = (): void => { waits.delete(target) }
    promise.then(release, release)
  }

  // chemin d'attentes de `from` jusqu'à `to` (inclus), ou null : `from` attend-il, de proche en proche, la fin de `to` ?
  private compileWaitPath(from: string, to: string): string[] | null {
    const seen = new Set<string>()
    const walk = (node: string, path: string[]): string[] | null => {
      if (node === to) return path
      if (seen.has(node)) return null
      seen.add(node)
      for (const next of this.compileWaits.get(node) ?? []) {
        const found = walk(next, [...path, next])
        if (found) return found
      }
      return null
    }
    return walk(from, [from])
  }

  // la boucle en clair : chemins relatifs à sourceDir, tournée pour commencer par le plus petit (le même texte quel que soit
  // le fichier qui la ferme en premier), refermée sur son point de départ. `ring` : la boucle, premier et dernier identiques
  private cycleChain(ring: string[]): string {
    const names = ring.slice(0, -1).map(f => {
      const rel = relative(this.sourceDir, f)
      return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) ? rel.split(sep).join('/') : f
    })
    const first  = names.reduce((best, n, i) => n < names[best] ? i : best, 0)
    const turned = [...names.slice(first), ...names.slice(0, first)]
    return [...turned, turned[0]].join(' → ')
  }

  private compileWithDedup(filePath: string, run: () => Promise<string>): Promise<string> {
    const chain = this.compileChainStorage.getStore() ?? []
    if (chain.includes(filePath)) {
      throw new Error(t('bundler.index.cycle-import-detected', { chain: this.cycleChain([...chain.slice(chain.indexOf(filePath)), filePath]) }))
    }
    // le fichier dont la compilation fait cette demande (le dernier de la chaîne) ; aucun pour une demande de racine
    const asker    = chain[chain.length - 1]
    const existing = this.compileInFlight.get(filePath)
    if (existing) {
      // La compilation demandée attend-elle déjà, de proche en proche, celle qui la demande ? Alors la boucle se ferme ICI :
      // deux fichiers CHACUN indépendamment top-level (donc chacun avec sa PROPRE chaîne racine, invisible à l'autre) qui se
      // référencent mutuellement via @import/µasset. Ex. `a.civet` et `b.civet` sont TOUS DEUX découverts par le scan principal
      // ET s'importent l'un l'autre : la promesse "en vol" de `a` finirait par attendre celle de `b`, qui elle-même attend celle
      // de `a` — aucune des deux ne pourrait jamais résoudre. L'erreur nomme la boucle sur-le-champ, la construction s'arrête.
      if (asker !== undefined) {
        const back = this.compileWaitPath(filePath, asker)
        if (back) throw new Error(t('bundler.index.cycle-import-detected', { chain: this.cycleChain([asker, ...back]) }))
      }
      this.noteCompileWait(asker, filePath, existing)
      // Cas résiduel NON couvert par la détection de boucle ci-dessus : tout autre blocage d'une compilation déjà en vol.
      // Sans limite de temps, cet interblocage serait SILENCIEUX et ÉTERNEL (exactement le symptôme originel qu'on corrige).
      // Un timeout transforme le hang muet en échec explicite et borné, nommant la chaîne en cause.
      const timeoutMs = this.dedupWaitTimeoutMs
      let timer: ReturnType<typeof setTimeout> | undefined
      // le délai retient la boucle d'événements : dans un interblocage plus rien d'autre ne l'occupe, et un délai
      // qui ne la retiendrait pas laisserait le processus finir seul, code 0, sans un mot
      const timeout = new Promise<string>((_, reject) => {
        timer = setTimeout(() => reject(new Error(t('bundler.index.compilation-blocked', {
          file: filePath, timeout: timeoutMs, chain: [...chain, filePath].join(' → '),
        }))), timeoutMs)
      })
      return Promise.race([existing, timeout]).finally(() => { if (timer) clearTimeout(timer) })
    }
    const promise = this.compileChainStorage.run([...chain, filePath], run)
      .finally(() => {
        this.compileInFlight.delete(filePath)
        this.compileWaits.delete(filePath)
      })
    this.compileInFlight.set(filePath, promise)
    this.noteCompileWait(asker, filePath, promise)
    // l'erreur garde le fichier où elle est née, le plus profond (le module importé, pas le composant qui l'importe) : citée une
    // fois, à son nom (cf. pushCompileError)
    promise.catch((e) => { if (e !== null && typeof e === 'object' && !this.compileErrorFiles.has(e)) this.compileErrorFiles.set(e, filePath) })
    return promise
  }

  // l'erreur d'un fichier qui ne compile pas ; née dans un fichier qu'il importe, elle remonte aussi par lui et par chaque fichier qui
  // l'importe : citée une fois par construction, au nom du fichier où elle est née, suivie des fichiers qu'elle empêche de
  // construire (« importé par panier.mjs, caisse.mjs »)
  // `mjs check` : le composant dont une erreur de cette construction est la première faute (cf. nextFaults)
  failedComponentOf(error: Error): string | undefined {
    return this.componentFailures.get(error)
  }

  // `mjs check` : les fautes qui suivent la première d'un composant en échec (`first`, celle de cette construction). Chaque passe
  // relit le composant, la faute d'avant corrigée (cf. FaultFix) : seule la transpilation tourne, ici même, console coupée (ses
  // avertissements sont ceux de la construction, déjà dits), sans rien écrire ni rien enregistrer. La première passe relit le
  // fichier tel quel : sa faute doit être celle de la construction. La liste s'arrête à une passe sans faute (`complete`), à une
  // faute sans correction, déjà vue ou dont le texte n'est pas à sa place (`unread` : une faute de syntaxe arrête la lecture du
  // fichier), ou à `max` fautes (`limit`). `at` : la place de la première faute, quand sa correction la donne
  async nextFaults(filePath: string, first: Error, max: number): Promise<{ at: { line: number, column: number } | null, next: { message: string, line: number | null, column: number | null }[], stop: 'complete' | 'unread' | 'limit', passes: number }> {
    const moduleName = pageAwareBaseName(filePath)
    const seen       = new Set<string>()
    const next       = [] as { message: string, line: number | null, column: number | null }[]
    const output     = { log: console.log, info: console.info, warn: console.warn, error: console.error }
    let content      = this.mjsSource(filePath)
    let at           = null as { line: number, column: number } | null
    let passes       = 0
    const done       = (stop: 'complete' | 'unread' | 'limit') => ({ at, next, stop, passes })
    console.log      = console.info = console.warn = console.error = () => {}
    try {
      while (true) {
        const { msg } = await this.coldTranspileMsg(filePath, moduleName, undefined, content)
        let fault     = null as unknown
        passes++
        try {
          await transpileFromMsg(msg)
        }
        catch (e) {
          fault = e ?? new Error(String(e))
        }
        const message = fault === null ? null : t('bundler.index.error-file', { file: filePath, reason: (fault as any)?.message ?? String(fault) })
        if (passes === 1 && message !== first.message) return done('unread')
        if (message === null) return done('complete')
        if (seen.has(message)) return done('unread')
        seen.add(message)
        if (passes > 1) next.push({ message, line: null, column: null })
        const fix   = FaultFix.of(fault)
        const fixed = fix === null ? null : FaultFix.apply(content, fix)
        if (fixed === null) return done('unread')
        if (passes === 1) at = { line: fixed.line, column: fixed.column }
        else Object.assign(next[next.length - 1], { line: fixed.line, column: fixed.column })
        if (next.length + 1 >= max) return done('limit')
        content = fixed.content
      }
    }
    finally {
      Object.assign(console, output)
    }
  }

  private pushCompileError(errors: Error[], file: string, reason: any): void {
    const origin     = reason !== null && typeof reason === 'object' ? this.compileErrorFiles.get(reason) : undefined
    const reasonText = reason?.message ?? reason
    if (origin === undefined) {
      errors.push(new Error(t('bundler.index.error-file', { file, reason: reasonText })))
      return
    }
    // même fichier d'origine, même texte : la même erreur, quel que soit le chemin par lequel elle arrive
    const cited = this.buildRunStorage.getStore()?.citedErrors ?? new Map<string, CitedError>()
    const key   = `${origin}\n${reasonText}`
    let entry   = cited.get(key)
    if (!entry) {
      entry = { error: new Error(t('bundler.index.error-file', { file: origin, reason: reasonText })), importers: [] }
      cited.set(key, entry)
      errors.push(entry.error)
    }
    if (file === origin || entry.importers.includes(file)) return
    entry.importers.push(file)
    entry.importers.sort()
    entry.error.message = t('bundler.index.error-file-imported', { file: origin, reason: reasonText, importers: entry.importers.map(f => relative(this.sourceDir, f)).join(', ') })
  }

  // --------------------------------------------------------------------------
  // cachedUnitStillOnDisk(file, cached) : ceinture + bretelles d'un cache-hit CANDIDAT (hash déjà
  // vérifié par l'appelant, cf. _compileMjsInner/_compileScriptModuleInner) — le SUPPORT du
  // contenu mis en cache doit encore exister. Mode 'split' (historique) : un vrai FICHIER sur
  // disque (cleanup concurrent, suppression manuelle — cachedDiskPath). Mode 'bundle' : RIEN
  // n'est jamais écrit sur disque pour une unité (cf. emitSingleFile()) — c'est `cached.code`,
  // en RAM, qui fait foi ; son absence (entrée posée par un compile ANTÉRIEUR en mode 'split',
  // ou par une instance qui vient de changer de mode) est le seul signe de péremption possible.
  // --------------------------------------------------------------------------
  private cachedUnitStillOnDisk(file: string, cached: CacheEntry): boolean {
    if (this.jsMode === 'bundle') return cached.code !== undefined
    if (existsSync(join(this.outputDir, basename(cached.hashedPath)))) return true
    // cache sur disque : un dossier de sortie neuf reprend l'unité gardée sous `files/` (cf. restoreOwned)
    return this.diskCacheDir !== '' && this.ownedNames(file, cached).every(n => existsSync(join(this.outputDir, n)) || existsSync(join(this.diskCacheDir, 'files', n)))
  }

  private async _compileMjsInner(filePath: string, moduleNameOverride?: string): Promise<string> {
    const cacheKey = filePath
    const cached = this.cache.get(cacheKey)
    const content = this.mjsSource(filePath)

    // mode split SEULEMENT (coût nul en mode 'bundle', gate ICI plutôt
    // que dans extractViewCssNames). Scanne la source BRUTE (juste lue ci-dessus), AVANT
    // transpile — donc valable aussi bien en cache-hit qu'en fresh-compile SANS plomberie
    // de cache supplémentaire (contrairement à sharedCssNames/usedAnimations : `content`
    // est relu à chaque appel, cache hit ou pas, ce scan l'est donc aussi).
    if (this.cssMode === 'split') {
      for (const name of extractViewCssNames(content)) this.viewRequestedSheets.add(name)
    }
    // les silhouettes demandées (`<@carte *skeleton>`) : même source brute, même raison (cache-hit ou non)
    for (const name of skeletonTargetsOf(content)) this.pendingSkeletonTargets.add(name)

    // Override : moduleName ET shortName IDENTIQUES (jamais d'aliasTag
    // parasite pour un module cœur, cf. `aliasTag: shortName !== moduleName`
    // plus bas — un alias court 'tst' concurrencerait un composant projet homonyme).
    const moduleName = moduleNameOverride ?? pageAwareBaseName(filePath)  // tag enregistré = full basename, marqueur .page retiré

    // Cache key : SHA-256 du contenu + hash concaténé des partials inclus.
    // Plus robuste que `mtime` (insensible à `touch`, aux copies préservant
    // mtime, aux checkouts git, aux rebuilds cross-machine). Invalide
    // automatiquement quand un partial change.
    //
    // PLUS de sel du cœur/CSS split dans ce hash (la sortie compilée en mémoire
    // n'embarque plus qu'un REPÈRE, identique d'un tour à l'autre tant que le SOURCE ne
    // change pas) : un cache-hit ICI n'est donc qu'un CANDIDAT — sa validité réelle (cœur/
    // feuilles split ACTUELS) ne se décide qu'en phase C (cf. compile(), `CacheEntry.embeds`).
    // Sans ce sel, un composant en cache hit garderait une sortie disque référençant un cœur
    // supprimé → 404 : c'est désormais `embeds` (comparé en phase C), pas le hash, qui l'évite.
    //
    // Stratégie : si on a un cache hit, on connaît les partials précédents
    // → on peut calculer le hash sans transpile. Si pas de cache, on calcule
    // après le transpile (qui découvre les partials).
    if (cached) {
      const expectedHash = this.hashWithDeps(content + this.modelsSalt(), [
        ...(cached.includedPartials ?? []),
        ...(cached.importedModules ?? []),
        ...(cached.typesDeps ?? []),
        ...(cached.effectsDeps ?? []),
      ])
      // Un nom d'animation que ce composant pose ou cite et dont le statut a changé depuis sa compilation (un effet ajouté à un `*.effects.mjs` ou retiré) : le
      // composant se recompile, il ne le fait pas seul (son empreinte ne suit les fichiers d'effets que s'il en posait un). Un nom dont le statut ne change pas
      // (un alias de l'appli que son script cite à chaque tour) ne recompile rien : on compare au statut du nom quand le composant s'est compilé
      const statusChanged = (cached.usedAnimations ?? []).some(a => Object.hasOwn(this.effectDefs, a) !== (cached.appAnimations ?? []).includes(a))
      // Ceinture + bretelles : le hit exige aussi que le fichier de sortie
      // existe encore sur disque (cleanup concurrent, suppression manuelle) — cf.
      // cachedUnitStillOnDisk() pour la contrepartie mode 'bundle' (rien sur disque,
      // c'est `cached.code` en RAM qui fait foi).
      if (cached.hash === expectedHash && this.cachedUnitStillOnDisk(filePath, cached) && !statusChanged) {
        // Cache hit CANDIDAT : il faut quand même réinjecter les animations détectées
        // pour ce fichier, sinon `compileUsedAnimations` (qui s'appuie sur le
        // Set partagé `this.usedAnimations`) ne verra que les fichiers
        // recompilés ce tour-ci → bundle anim manquant après une rebuild
        // incrémentale (HMR du watcher).
        for (const v of cached.fontSizes ?? []) this.pendingFontSizes.add(v)
        for (const a of cached.usedAnimations ?? []) this.usedAnimations.add(a)
        this.noteUnnamedSettings(cached.unnamedSettingAnimations, filePath, cached.includedPartials)
        // Même hygiène pour les anims DÉFINIES
        // dynamiquement, sinon un cache hit fait réapparaître
        // le faux "manquant" spin/todoSend/todoReceive au build incrémental.
        for (const a of cached.definedAnimations ?? []) this.definedAnimations.add(a)
        // (crash-si-feuille-absente) — même hygiène : un
        // composant en cache hit doit rester compté dans validateSharedSheets(),
        // sinon une feuille @css qui disparaît du disque APRÈS le 1ᵉʳ compile
        // (mais que ce composant précis n'a pas été retouché, donc jamais
        // recompilé) échapperait à la détection au build incrémental.
        for (const c of cached.sharedCssNames ?? []) this.requestedSharedSheets.add(c)
        // signaux compilés : même hygiène que usedAnimations, jumeau côté
        // collectUsedFeatures() — sinon un composant inchangé disparaîtrait des briques du
        // cœur détectées au rebuild incrémental.
        for (const f of cached.features ?? []) this.pendingFeatures.add(f)
        if (this.isProd() && cached.features?.includes('inspect') && this.isAppFile(filePath)) this.prodInspectFiles.add(relative(this.projectDir, filePath))
        // ses fichiers d'effets : même hygiène (ses dépendances directes, préchargées avec lui)
        this.pendingFxDeps.set(moduleName, this.fxChunkKeys(cached.features ?? []))
        // symboles du CONTRAT : même hygiène, même raison (cf. CacheEntry.coreCalls).
        for (const c of cached.coreCalls ?? []) this.pendingCoreCalls.add(c)
        // registre des variables de thème — même hygiène : un composant en cache hit doit
        // rester compté dans computeVarRegistry(), sinon ses variables $$ (déclarées OU
        // lus) disparaîtraient du registre à chaque fichier NON touché par ce compile.
        // variants — même hygiène que ci-dessus, pour les satellites de variant :
        // un cache hit doit les RÉÉCRIRE lui aussi (writeIfChanged, jumeau exact du chemin froid
        // plus bas), sinon un ménage manuel du dossier de sortie pendant `mjs dev`
        // (Bundler.watch() réutilise la MÊME instance toute la session, contrairement à
        // `mjs build` qui repart d'un cache froid à chaque process) laisse le variant
        // manquante jusqu'à ce que ce composant précis soit retouché.
        for (const layoutName of Object.keys(cached.layoutCss ?? {})) {
          if (!cached.layoutCss![layoutName]) continue   // modèle du HTML seul (µlayout) : aucun style
          this.writeLayoutCss(join(this.outputDir, `${moduleName}.${layoutName}.css`), cached.layoutCss![layoutName])
        }
        // variants — jumeau exact du chemin froid plus bas, même raison que
        // pendingVarData juste en dessous : le croisement layout="x" a besoin des
        // variants de CE module même s'il n'a pas été recompilé ce tour-ci.
        this.registerLayoutNames(filePath, moduleNameOverride, cached.layoutCss)
        // Même hygiène, et c'est la plus coûteuse à rater : resolveTagShortcuts()
        // ne compile un module cœur que si QUELQU'UN le réclame CE tour-ci. Un composant
        // en cache hit ne repassait pas par _compileMjsInner, donc ne redéposait aucune
        // référence : au premier rebuild incrémental de `mjs dev`, <@@switch>/<@@checkbox>/
        // <@@radio>… quittaient `µ.paths` et leur balise 404ait en silence (écran blanc)
        // jusqu'au redémarrage. Invisible en `mjs build` (cache froid par process)
        for (const ref of cached.tagRefs ?? []) {
          this.pendingTagRefs.push({ file: filePath, name: ref.name, kind: ref.kind, layoutLiteral: ref.layoutLiteral, ...(ref.attrs ? { attrs: ref.attrs } : {}) })
        }
        // règles des stores : même hygiène, sinon un conflit avec un composant inchangé passerait
        for (const [store, text] of Object.entries(cached.storeTypes ?? {})) this.pendingStoreTypes.push({ store, text, file: filePath })
        // ses avertissements de section : même hygiène, sinon ils ne se disent qu'au tour qui le compile
        for (const w of cached.sectionWarnings ?? []) this.pendingSectionWarnings.push(t('bundler.index.error-file-detail', { file: filePath, detail: w }))
        // jumeau exact du bloc tagRefs ci-dessus, même raison (cache-hit qui ne
        // repasse pas par _compileMjsInner) — `content` est déjà lu inconditionnellement
        // en tête de méthode, le scan @import (masqué <pre>/<code>) reste donc bon marché
        // même sur un cache-hit (aucun besoin de le mettre lui aussi en cache).
        this.pendingComponentDeps.push({ moduleName, deps: [...(cached.componentDeps ?? []), ...this.directImportDepKeys(content)] })
        this.pendingVarData.push({
          file: filePath,
          moduleName,
          baseCss: cached.baseCss ?? '',
          layoutCss: cached.layoutCss ?? {},
          themeVars: cached.themeVars ?? [],
          varsRead: cached.varsRead ?? [],
          posed: scanPosedVars(content, this.varPrefix),
        })
        // relevé des contrôles de construction : même hygiène, sinon un composant inchangé ne serait plus croisé
        if (cached.checks) this.pendingChecks.push({ file: filePath, moduleName, checks: cached.checks, deps: cached.importedModules ?? [] })
        else this.checksIncomplete = true
        // PLUS de `emittedThisCompile.add`/`cacheHitsThisCompile++` ICI : ce cache-hit
        // n'est encore qu'un CANDIDAT (phase A) — sa confirmation (embeds identiques) ou son
        // invalidation (embeds différents, recompilation au chemin froid) se décide en phase
        // C (cf. compile()), seul endroit où ces deux compteurs sont mis à jour pour cette
        // unité désormais. Rend le REPÈRE, jamais le chemin final (pas encore sûr, cf. § 4 de
        // la conception : un composant froid qui embarquerait le chemin RÉEL d'un module en
        // cache-hit se retrouverait faux si ce module se révèle périmé en phase C).
        this.pendingUnits.set(moduleName, { kind: 'cached', file: filePath, stem: moduleName, cached })
        return this.placeholderPath(moduleName, '.js')
      }
    }

    return this.compileMjsCold(filePath, moduleName, moduleNameOverride, { silent: false })
  }

  // --------------------------------------------------------------------------
  // compileMjsCold() : chemin FROID de compilation d'un composant .mjs — extrait de
  // _compileMjsInner pour être réutilisé par la phase C de compile() quand un cache-hit
  // CANDIDAT se révèle PÉRIMÉ (cœur/feuilles split changés) et doit être recompilé APRÈS la
  // phase A. `opts.silent = true` = ne PAS re-pousser les métadonnées déjà hydratées en phase
  // A (tagRefs, componentDeps, varData, fichiers variants, warnings de section, reverse-map
  // des deps) — un composant périmé a DÉJÀ été vu une fois (cache-hit candidat), les
  // redéposer doublonnerait `this.pending*`. Rend le REPÈRE de l'unité (jamais le chemin
  // final, inconnu à ce stade) et l'enregistre en attente d'émission topologique (cf.
  // compile()) — plus aucun `writeHashed()`/`this.cache.set()` ici.
  // --------------------------------------------------------------------------
  // le message de transpilation d'un composant : le même pour sa compilation (compileMjsCold) et pour les passes de `mjs check`
  // (nextFaults), qui relisent une source corrigée
  private async coldTranspileMsg(filePath: string, moduleName: string, moduleNameOverride: string | undefined, content: string): Promise<{ msg: TranspileMsg, assetSources: string[] }> {
    // un module du cœur : fichier du catalogue, jamais une copie posée dans le projet
    const coreModule = resolve(filePath).startsWith(this.coreModulesDir + sep)
    // un module du cœur n'a jamais d'alias court, son nom court est sa clé `core-<nom>` : la recompilation d'une unité périmée
    // (`--cache`) ne passe que cette clé, et le nom tiré du fichier (`checkbox.mjs` → `<mjs-checkbox>`) lui ajoute un alias
    // qu'une construction complète ne lui donne pas
    const shortName = moduleNameOverride ?? (coreModule ? moduleName : this.shortModuleName(filePath))
    // Un alias réservé/core- (isReservedShortcutName) ne doit JAMAIS être
    // enregistré comme custom element : voir aussi le repli côté manifeste dans
    // resolveTagShortcuts (le composant reste joignable par son nom complet SEULEMENT).
    const aliasReserved = shortName !== moduleName && this.isReservedShortcutName(shortName)

    // Pre-résolution des µasset() littéraux côté master (le worker n'a pas
    // accès au disque). Les références dynamiques `µasset(expr)` ne sont
    // pas couvertes ici — le worker recevra MISSING_MJS_ASSET et le master
    // les rattrape via `resolveMagicAssets` en post-compile. Ses sections se lisent dans la langue de script que reçoit le transpileur
    const { dict: preResolvedAssets, assetSources, images: preResolvedImages } = await this.preResolveAssets(this.withClassImports(content), dirname(filePath), coreModule ? 'civet' : this.defaultScriptLang)

    // Le message de transpilation, identique quel que soit le chemin : le corps exécuté
    // est le même (transpile-msg.ts), dans un thread ou ici même.
    const msg: TranspileMsg = {
      type: 'transpile',
      id: 0,
      content,
      moduleName,
      // déduit du VRAI nom de fichier (moduleName ci-dessus l'a déjà perdu, cf.
      // pageAwareBaseName) : seul point où la garde de compilation (transpiler/index.ts,
      // TranspileOpts.isPageModule) sait si CE fichier a le droit de porter <routes>/@routes/<@view>.
      isPageModule: isPageFile(filePath),
      // le nom du fichier tel qu'écrit (`accueil.page.mjs`) : les positions des fautes le citent
      sourceFileName: basename(filePath),
      // un module du cœur se compile dans la langue de son fichier, le Civet (scripts, bloc `module`, gabarit et gestionnaires),
      // quel que soit le réglage du projet : `defaultScriptLang` et `templateLang` ne valent que pour les fichiers du projet, une
      // appli écrite en js, coffee ou ts emploie les modules du cœur comme une appli en Civet
      defaultScriptLang: coreModule ? 'civet' : this.defaultScriptLang,
      templateLang: coreModule ? 'civet' : this.templateLang,
      sigil: this.sigil,
      contextAlias: this.contextAlias,
      varPrefix: this.varPrefix,
      // un module du cœur (fichier du catalogue) n'est jamais signalé : son nombre de variables d'état est l'affaire du framework,
      // pas de l'appli qui l'emploie ; une copie éjectée dans le projet est un composant du projet, soumise au seuil
      maxStateVars: coreModule ? 0 : this.maxStateVars,
      a11y: this.a11y,
      ujsForm: this.ujsForm,
      lint: this.lint,
      colorsEnabled: this.colorsEnabled,
      lang: getMessagesLang(),
      baseDir: dirname(filePath),
      sourceDir: this.sourceDir,
      aliasTag: shortName !== moduleName && !aliasReserved ? `mjs-${shortName}` : undefined,
      dirInject: `${this.urlPrefix}/`,
      preResolvedAssets,
      preResolvedImages,
      typeDefs: this.typeDefs,
      classes: this.classes,
      // sans les alias que ModularJS livre tels quels : chaque thread les connaît déjà (cf. effectDefsToWire)
      effectDefsWire: effectDefsToWire(this.effectDefs),
      typesText: !this.isProd() || (this.typesReport === undefined ? false : 'names'),
      devWarnings: !this.isProd(),
      // empreintes que seul le mode veille compare d'un tour à l'autre (cf. watch(), dataEqualExceptBaseCss) : hors veille, l'ouvrier ne les calcule pas
      watchHashes: this.cssOnlyTracking,
      serverRendered: this.rendersOnServer(),
      skeleton: this.effectsConf?.skeleton,
      guard: this.effectsConf?.guard,
      typedStores: this.typedStores,
      models: this.componentModels,
      derived: this.derived,
      derivedPrecise: this.derivedPrecise,
      reffetsAll: this.reffetsAll,
      routesPreload: this.routesPreload,
      routesPreloadExcept: this.routesPreloadExcept,
      proxy: !this.withoutProxy,
      // les tailles du texte d'un module du cœur restent écrites : la conversion ne vaut que pour les sources de l'appli
      responsiveFontSize: coreModule ? undefined : this.fontSizeSettings,
    }
    return { msg, assetSources }
  }

  private async compileMjsCold(filePath: string, moduleName: string, moduleNameOverride: string | undefined, opts: { silent: boolean }): Promise<string> {
    this.diskCounts.cold++
    const content = this.mjsSource(filePath)
    const { msg, assetSources } = await this.coldTranspileMsg(filePath, moduleName, moduleNameOverride, content)
    // Sous le seuil (`inlineTranspile`), on appelle transpile() ICI : `ensureWorkerPool` n'est
    // même pas touché, donc aucun thread n'est démarré pour un petit projet. Au-dessus, submit
    // au pool : transpile() en parallèle dans un thread séparé → 66% du temps de compilation
    // hors du thread principal. Un `throw` remonte pareil des deux côtés (stats.errors).
    const { output, data, sourceMap: transpileMap } = this.inlineTranspile
      ? await transpileFromMsg(msg) as { output: string; data: TranspileDataLike; sourceMap?: string }
      : await (await this.ensureWorkerPool()).submit<{ output: string; data: TranspileDataLike; sourceMap?: string }>(msg)
    // Motif dominant de ce genre de bogue (« erreur
    // avalée → build vert ») : `processIncludes` (macros.ts, `<@include>`)
    // ne faisait qu'un `console.error` DANS LE WORKER pour un partial
    // introuvable / une inclusion circulaire — jamais remonté dans
    // `stats.errors`, `mjs build` continuait de rapporter un succès (exit 0)
    // alors que le composant est réellement INCOMPLET. Un pipeline CI qui ne
    // grep pas les logs bruts (juste le code de sortie) ne voyait JAMAIS le
    // problème. Fix : throw ici — remonté par le caller (parallelMap) dans
    // `stats.errors`, même sévérité que les autres cas « asset introuvable »
    // de ce volet.
    this.lintPrintedByTranspiles += data.lintPrinted ?? 0
    if (data.derivedClasses) this.derivedClasses.set(filePath, data.derivedClasses)
    if (data.macroErrors.length > 0) {
      throw new Error(t('bundler.index.error-file-detail', { file: filePath, detail: data.macroErrors.join(' ; ') }))
    }
    // `opts.silent` (recompilation d'un cache-hit périmé en phase C) : toutes les
    // métadonnées ci-dessous ont DÉJÀ été poussées dans this.pending* au premier passage
    // (cache-hit CANDIDAT, phase A) — les repousser doublonnerait tagRefs/componentDeps/
    // varData/warnings, et réécrirait pour rien les satellites de variant.
    // le relevé des contrôles de construction de ce composant : ses modules importés s'y ajoutent plus bas, une fois connus
    let scan: { file: string; moduleName: string; checks: BuildChecks; deps: string[] } | null = null
    if (!opts.silent) {
      // Non fatal (contrairement
      // à macroErrors) : accumulé pour fusion dans stats.warnings en fin de compile().
      for (const w of data.sectionWarnings) {
        this.pendingSectionWarnings.push(t('bundler.index.error-file-detail', { file: filePath, detail: w }))
      }
      // Accumulé pour résolution en post-passe (resolveTagShortcuts,
      // APRÈS le manifeste complet) : un seul fichier ne connaît pas les autres.
      for (const ref of data.tagRefs ?? []) {
        this.pendingTagRefs.push({ file: filePath, name: ref.name, kind: ref.kind, layoutLiteral: ref.layoutLiteral, ...(ref.attrs ? { attrs: ref.attrs } : {}) })
      }
      for (const [store, text] of Object.entries((data.storeTypes ?? {}) as Record<string, string>)) this.pendingStoreTypes.push({ store, text, file: filePath })
      // jumeau exact du bloc tagRefs ci-dessus — dépendances directes de CE composant
      // (balises du gabarit + modules `@import`-és), résolues contre le manifeste
      // APRÈS resolveTagShortcuts() par buildManifestDeps() (writeManifest, µ_DEPS).
      this.pendingComponentDeps.push({ moduleName, deps: [...(data.componentDeps ?? []), ...this.directImportDepKeys(content)] })
      // variants (`<style name="…">`) : chaque bloc part dans un
      // fichier satellite STABLE `<mod>.<nom>.css`, exactement le chemin que le runtime
      // construit lui-même (`${this._mjs_dir}${this._mjs_modName}.${name}.css`, cf.
      // template.ts + mjs_element.ts) — `moduleName` est ICI la MÊME valeur EXACTE que
      // `[[MOD_NAME]]`/`_mjs_modName` (basename complet, pas shortName). Le satellite écrit est
      // noté au registre des sorties : la purge de fin de build le retire quand sa variante quitte
      // les sources (resté, il passerait pour un fichier déposé À LA MAIN et garderait le module des
      // variantes au cœur). Un fichier déposé à la main n'y est jamais noté : jamais retiré.
      for (const layoutName of Object.keys(data.layoutCss ?? {})) {
        if (!data.layoutCss![layoutName]) continue   // modèle du HTML seul (µlayout) : aucun style
        this.writeLayoutCss(join(this.outputDir, `${moduleName}.${layoutName}.css`), data.layoutCss![layoutName])
      }
      // variants — jumeau exact du chemin cache-hit plus haut.
      this.registerLayoutNames(filePath, moduleNameOverride, data.layoutCss)
      // registre des variables de thème — accumulé pour computeVarRegistry() en fin de
      // compile() (jumeau exact de pendingTagRefs ci-dessus, même raison : un seul
      // fichier ne connaît pas les autres composants du projet).
      this.pendingVarData.push({
        file: filePath,
        moduleName,
        baseCss: data.baseCss,
        layoutCss: data.layoutCss ?? {},
        themeVars: data.themeVars ?? [],
        varsRead: data.varsRead ?? [],
        posed: scanPosedVars(content, this.varPrefix),
      })
      // relevé des contrôles de construction, croisé en fin de compile() (un seul fichier ne connaît pas les autres)
      if (data.checks) {
        scan = { file: filePath, moduleName, checks: data.checks, deps: [] }
        this.pendingChecks.push(scan)
      }
      else this.checksIncomplete = true
    }
    // Accumule les animations utilisées via @transition.X / @in.X / @out.X — les appels directs
    // `µ.anim.X` du script s'y ajoutent plus bas, relevés sur `resolved`
    const fileAnims = new Set<string>(data.usedAnimations)
    // (crash-si-feuille-absente) — accumule les feuilles @css
    // référencées par CE fichier (jumeau de fileAnims/usedAnimations juste
    // au-dessus) ; validateSharedSheets() (appelée en fin de compile(), étape 2c)
    // fait échouer le build si l'une d'elles n'a aucun fichier sur disque.
    const fileSharedCssNames = data.sharedCssNames ?? []
    for (const c of fileSharedCssNames) this.requestedSharedSheets.add(c)
    // Extraction des modules `.civet`/`.coffee` importés via `@import` —
    // ils ne sont PAS détectés par le worker (qui ne voit que les partials
    // `<@include>`) mais doivent être tracked pour que le watcher invalide
    // les .mjs parents quand le module change. Bug type : éditer le .civet
    // change son hash → le .mjs garde une référence figée à l'ancien hash
    // → import 404 au prochain chargement.
    // Même fix que preResolveAssets,
    // cf. `extractImportMatches` : masquage `<pre>`/`<code>` + regex qui ne
    // peut plus enjamber les lignes.
    const importedModules = this.importedModulesOf(content, false)
    // ÉCART SOLDÉ : ferme la TRANSITIVE des @import (pas seulement les
    // imports DIRECTS de ce fichier) — cf. `collectTransitiveImportClosure`,
    // mécanisme partagé avec `_compileScriptModuleInner`. Un import direct qui
    // lui-même @import-e un 3e fichier doit propager le sel jusqu'ici.
    const absentNeighbors: MissingNeighbor[] = []
    const transitiveImportedModules = this.collectTransitiveImportClosure(importedModules, absentNeighbors)
    // Fusionne les SOURCES des µasset()
    // littéraux (remontées par preResolveAssets) avec les @import (fermeture
    // transitive), dédupliquées : toutes ces deps alimentent le hash de cache
    // ET le reverse-map, pour que le watcher invalide le parent quand N'IMPORTE
    // laquelle change, à N'IMPORTE quelle profondeur de la chaîne @import.
    // un .js cité par µimport/µasset entraîne aussi ses voisins importés par chemin relatif (cf.
    // rewriteRelativeJsImports) ; un module .civet/.coffee cité de même (µimport charge un module compilé) entraîne
    // ses propres @import : fermés comme les @import, pour qu'un voisin ou un maillon modifié invalide ce parent
    const jsAssetDeps = this.collectTransitiveImportClosure(assetSources.filter(p => MODULE_OR_JS_RE.test(p)), absentNeighbors)
    const trackedDeps = [...new Set([...transitiveImportedModules, ...assetSources, ...jsAssetDeps])]
    if (scan) scan.deps = trackedDeps
    // un .js cité qui importe un voisin absent : le build réussit (l'import reste tel quel), mais le dit, avec
    // le composant (préfixe du message) et le chemin — repris du cache à chaque tour, comme les autres avertissements
    const neighborWarnings = this.missingNeighborWarnings(absentNeighbors)
    if (!opts.silent) for (const w of neighborWarnings) this.pendingSectionWarnings.push(t('bundler.index.error-file-detail', { file: filePath, detail: w }))
    // un composant qui cite une règle nommée dépend des fichiers *.types.mjs : une règle changée
    // le recompile (hash), et le watcher le sait (reverse-map ci-dessous)
    const typesDeps = data.usesNamedTypes ? [...this.typesFiles] : []
    // … et un composant qui pose un effet de l'appli dépend des fichiers *.effects.mjs
    const effectsDeps = data.usesProjectEffects ? [...this.effectsFiles, ...this.effectImageSources] : []
    // Mise à jour du reverse-map "dep → parents" : chaque partial inclus, module
    // @import-é OU asset µasset() de ce fichier voit son entrée enrichie avec ce
    // parent. Permet au watcher d'invalider et recompiler les parents à tout changement.
    if (!opts.silent) this.updatePartialDependents(filePath, [...data.includedPartials, ...trackedDeps, ...typesDeps, ...effectsDeps])
    // un µasset au nom calculé : les fichiers et le dossier de son motif, en dépendances (cf. notePatternDeps)
    const patternDeps = new Set<string>()
    const resolved    = this.lazyModuleImports(await this.resolveMagicAssets(output, patternDeps, content, patternDeps))
    if (!opts.silent) this.notePatternDeps(filePath, patternDeps)
    // Définitions (µanim.create/crossfade, nom en littéral) : exclues du faux "manquant" par
    // compileUsedAnimations(), cf. extractAnimationsFromAstCombined. Sur `resolved`, PAS `output` : `output`
    // brut contient encore le marqueur non résolu `µ.asset('mjs_core.js')` en
    // tête d'import (résolu par resolveMagicAssets juste au-dessus) — un JS
    // syntaxiquement INVALIDE (`from <expr>` au lieu de `from <string>`), qui
    // fait échouer acorn.parse à coup sûr, pour CHAQUE fichier compilé.
    // `extractAnimationsFromAst` encaisse ça via son fallback regex
    // (silencieux) ; cette méthode-ci n'en a délibérément PAS (cf. son propre
    // commentaire) — sur `output`, elle ne détecterait donc JAMAIS rien.
    // usage (`µ.anim.X` / `window.µ.anim.X`) ET définitions, en une passe acorn sur `resolved` (JS valide) : sur `output`, le parse
    // échouait à chaque fois et le repli par motif lisait le texte — un `µ.anim.x` écrit dans une chaîne ou un commentaire comptait
    // comme un usage (faux avertissement, animation embarquée pour rien)
    const scriptAnims = this.extractAnimationsFromAstCombined(resolved)
    for (const name of scriptAnims.used) fileAnims.add(name)
    for (const a of fileAnims) this.usedAnimations.add(a)
    this.noteUnnamedSettings(data.unnamedSettingAnimations, filePath, data.includedPartials)
    for (const v of data.fontSizes ?? []) this.pendingFontSizes.add(v)
    const fileAppAnims = [...fileAnims].filter(a => Object.hasOwn(this.effectDefs, a))
    const fileDefinedAnims = new Set<string>(scriptAnims.defined)
    for (const a of fileDefinedAnims) this.definedAnimations.add(a)
    // mode split : les feuilles DÉCLARÉES par ce module (fileSharedCssNames, cf. plus
    // haut) reçoivent ICI le REPÈRE de leur propre stem (emitSplitStyles() tourne désormais en
    // phase C, APRÈS les composants — cf. prependSplitCssImports()). `resolved` en mode
    // 'bundle' : AUCUN changement, chemin historique intact.
    const withSplitCss = this.cssMode === 'split' ? this.prependSplitCssImports(resolved, fileSharedCssNames) : resolved
    // signaux compilés (SCAN_KEYS) : sur la sortie NON MINIFIÉE (le minifieur mangle
    // les propriétés _mjs_*/_upd* via mangleCache, les marqueurs y deviennent invisibles),
    // APRÈS résolution des assets/imports split (repères compris — aucun marqueur recherché
    // ne s'y trouve). Alimente collectUsedFeatures() en phase B de compile().
    const features = [...scanCompiledFeatures(withSplitCss, data, this.aliasTable.map(n => this.effectDefs[n].fixed ?? {}))]
    // les collections que nomme le code de l'unité (`Map`, `Set`, `WeakMap`, `WeakSet`, cf. scanCollections) : la part des collections de l'état n'entre au
    // cœur qu'avec elles (blocs `<collections>` et `<weak>`, cf. bundleRuntime)
    features.push(...scanCollections(withSplitCss))
    // un fichier `.js` importé (`@import`, `µimport`, ses voisins) part tel quel : ses minuteries et ses reffets sont relevés à part (cf.
    // jsSignals), sinon le niveau de la page, les noms qu'il emploie et la racine qu'il ouvre manqueraient au cœur de production
    for (const f of this.jsSignals(trackedDeps)) if (!features.includes(f)) features.push(f)
    // un accès à µ que le relevé ne sait pas résoudre : situé dans la source, pour l'information du repérage (cf. resolveRuntimeFiles)
    if (features.includes(OPAQUE_MU)) features.push(opaqueMuSignal(relative(this.projectDir, filePath), opaqueMuSourceLine(content)))
    if (features.includes(OPAQUE_AJAX)) features.push(opaqueAjaxSignal(relative(this.projectDir, filePath), opaqueAjaxSourceLine(content)))
    for (const f of features) this.pendingFeatures.add(f)
    if (this.isProd() && features.includes('inspect') && this.isAppFile(filePath)) this.prodInspectFiles.add(relative(this.projectDir, filePath))
    // le code de ses effets, un fichier par effet (cf. fxChunked) : importé en tête, il arrive avec
    // le composant — REPÈRE résolu en phase C, comme celui d'une feuille split
    const fxDeps = this.fxChunkKeys(features)
    this.pendingFxDeps.set(moduleName, fxDeps)
    const withFx = fxDeps.length > 0 ? fxDeps.map(k => `import '${this.placeholderPath(k, '.js')}';\n`).join('') + withSplitCss : withSplitCss
    // symboles du CONTRAT appelés par cette unité (core-contract.ts) — même texte, même moment,
    // mêmes raisons que les signaux ci-dessus : non minifié, après résolution des assets.
    const coreCalls = [...collectCoreCalls(withSplitCss)]
    for (const c of coreCalls) this.pendingCoreCalls.add(c)
    // `deps` = stems dont ce code contient le repère (cœur, feuilles split, AUTRES unités
    // @import/µasset-ées) — calculé sur le code NON MINIFIÉ : un repère est un CHEMIN
    // LITTÉRAL dans un import, jamais touché par le mangling (qui ne renomme que des
    // propriétés `_mjs_*`/`_upd*') — pas besoin d'attendre la minification (différée
    // plus bas) pour le connaître, l'émission topologique de compile() les résout dans
    // l'ordre de leurs dépendances.
    const deps = this.extractPlaceholderDeps(withFx)
    // même sel qu'avant, mais SANS coreHashedPath/cssSalt (retirés du hash lui-même,
    // cf. bandeau de _compileMjsInner) : hash = contenu SOURCE + deps, un point c'est tout.
    const hash = this.hashWithDeps(content + this.modelsSalt(), [...data.includedPartials, ...trackedDeps, ...typesDeps, ...effectsDeps])
    // ce fichier vient d'être RECOMPILÉ (cache miss/périmé) : il fait donc partie du "lot" de
    // changements de ce compile(). S'il n'a QUE son CSS de différent vs la dernière fois →
    // éligible "css-only" ; sinon (ou 1ʳᵉ apparition, rien à comparer) → disqualifie tout le
    // lot. Comportement inchangé (indépendant du cœur/des chemins finaux) — et indépendant
    // de la minification, donc calculé ICI, pas dans la tâche différée plus bas.
    if (!opts.silent && this.cssOnlyTracking) {
      const prevData = this.lastComponentData.get(filePath)
      if (prevData && dataEqualExceptBaseCss(prevData, data)) {
        const scopedCss = computeScopedCss(data)
        this.cssOnlyComponents[data.tagName] = scopedCss
        if (data.aliasTag && data.aliasTag !== data.tagName) this.cssOnlyComponents[data.aliasTag] = scopedCss
        // Réémission attendue d'un lot css-only (baseCss entre dans le hash du
        // fichier) — exemptée du filet central de writeHashed (cf. compile()).
        this.cssOnlyAllowedWrites.add(`${moduleName}.js`)
        // repris dans un échange à chaud (tour en erreur ou tour reporté avant celui-ci) seulement si son script ne fait que déclarer
        if (data.hotScript?.pure) this.noteHotComponent(data, moduleName)
        else this.hotDisqualified = true
      } else {
        this.cssOnlyDisqualified = true
        // à chaud : un composant déjà connu dont la nature ne change pas (crochets de vie, règles, slots…), dont le script ne fait que
        // déclarer et dont les variables gardent leur valeur de départ (cf. hotScriptSafe) ; sinon rechargement complet
        if (prevData && typeof data.hotHash === 'string' && data.hotHash === prevData.hotHash && hotScriptSafe(prevData, data)) this.noteHotComponent(data, moduleName)
        else this.hotDisqualified = true
      }
      this.lastComponentData.set(filePath, data)
    }
    // noms portés par nom sur une instance (état, props écrites sur un enfant, méthodes) : sur la
    // sortie NON MINIFIÉE, comme les signaux compilés ci-dessus — réservés avant toute
    // minification du tour (cf. reserveInstanceNames()), inutiles sans minification
    const reservedNames = this.shouldMinify() ? collectInstanceNames(withFx) : []
    // Minification DIFFÉRÉE (cf. bandeau de `pendingMinifyTasks`) : `minifyJs` ne tourne
    // plus ICI, en parallèle avec les autres unités de la phase A — seul
    // `flushPendingMinifyTasks()` l'appelle, dans l'ordre trié par stem.
    this.pendingMinifyTasks.push({
      stem: moduleName,
      file: filePath,
      names: reservedNames,
      uses: this.mangleTrailOn() ? mangledProps(withFx) : undefined,
      props: this.shouldMinify() ? propertyNames(withFx) : undefined,
      minify: async names => {
        return minifyJs(this.isProd() ? stripMsgFallbacks(withFx) : withFx, {
          force: this.shouldMinify(),
          filename: basename(filePath),
          sourceMap: this.shouldEmitSourceMap(),
          mangleCache: names ?? this.mangleCache,
          logLevel: this.prodLogLevel(),
          dev: !this.isProd(),
        })
      },
      finish: minified => {
        // carte de source ÉCRITE. Deux cas, une seule règle : ce qui est écrit
        // doit pointer le `.mjs`, jamais un état intermédiaire.
        //   • sans minification (le cas du développement) : la carte du transpileur EST
        //     celle du fichier écrit, au décalage près des imports ajoutés en tête (feuilles
        //     du mode `css: 'split'`, fichiers d'effets) ;
        //   • avec esbuild : sa carte parle du texte que NOUS lui avons donné — on la
        //     recompose par-dessus la nôtre pour retomber sur le `.mjs`.
        const emitMap = this.shouldEmitSourceMap()
        let writtenMap = minified.map
        if (emitMap && transpileMap) {
          const prefixLines = withFx.length - resolved.length > 0
            ? withFx.slice(0, withFx.length - resolved.length).split('\n').length - 1
            : 0
          const aligned = shiftGeneratedPosition(transpileMap, prefixLines, 0)
          writtenMap = minified.map ? chainOverMap(minified.map, aligned) : aligned
        }
        // PLUS de writeHashed()/this.cache.set() ICI : le chemin final n'existe pas
        // encore (le cœur/les feuilles split ne sont connus qu'en phase C). L'unité part
        // en attente d'émission topologique.
        this.pendingUnits.set(moduleName, {
          kind: 'cold',
          file: filePath,
          stem: moduleName,
          ext: '.js',
          code: minified.code,
          map: writtenMap,
          deps,
          features,
          cacheFields: {
            hash,
            usedAnimations: [...fileAnims],
            appAnimations: fileAppAnims,
            ...(data.unnamedSettingAnimations?.length ? { unnamedSettingAnimations: data.unnamedSettingAnimations } : {}),
            ...(data.fontSizes?.length ? { fontSizes: data.fontSizes } : {}),
            definedAnimations: [...fileDefinedAnims],
            sharedCssNames: [...fileSharedCssNames],
            includedPartials: [...data.includedPartials],
            importedModules: [...trackedDeps],
            typesDeps,
            effectsDeps,
            storeTypes: { ...(data.storeTypes ?? {}) },
            sectionWarnings: [...data.sectionWarnings, ...neighborWarnings],
            baseCss: data.baseCss,
            layoutCss: data.layoutCss ?? {},
            themeVars: data.themeVars ?? [],
            varsRead: data.varsRead ?? [],
            checks: data.checks,
            tagRefs: (data.tagRefs ?? []).map(r => ({ name: r.name, kind: r.kind, layoutLiteral: r.layoutLiteral, ...(r.attrs ? { attrs: r.attrs } : {}) })),
            componentDeps: [...(data.componentDeps ?? [])],
            reservedNames,
            coreCalls,
            // lue ICI, au moment où ce code vient d'être minifié (cf. CacheEntry.mangleGen)
            mangleGen: this.mangleGeneration,
          },
        })
      },
    })
    return this.placeholderPath(moduleName, '.js')
  }

  // --------------------------------------------------------------------------
  // hashWithDeps : SHA-256 contenu source + concat des contenus des deps
  // (partials inclus). 16 chars suffisent pour la collision en pratique (la
  // clé n'est pas utilisée comme identifiant cryptographique, juste pour
  // détecter un changement de contenu).
  // --------------------------------------------------------------------------
  // les modèles en fichier, dans l'empreinte de chaque composant (vide sans modèle : rien ne change
  // pour un projet qui n'en a pas) — un modèle ajouté ou retiré change la balise qu'écrit un parent
  private modelsSalt(): string {
    const { dev, core } = this.componentModels
    const models = Object.keys(dev).length + Object.keys(core).length > 0 ? '\0models:' + JSON.stringify(this.componentModels) : ''
    // les stores typés aussi : un store qui prend une règle ailleurs garde les champs liés à lui ; et le
    // garde d'office muet (`effects.guard: false`), qui change ce que le composant pose
    return models + (this.typedStores.length > 0 ? '\0typedStores:' + this.typedStores.join(',') : '') + (this.effectsConf?.guard === false ? '\0guard:silent' : '') + (this.aliasTable.length > 0 ? '\0alias:' + this.aliasTable.join(',') : '')
  }

  private hashWithDeps(content: string, deps: string[]): string {
    const h = createHash('sha256')
    h.update(content)
    // Tri pour stabilité — l'ordre de découverte des partials peut varier
    // entre exécutions, mais le hash doit être déterministe.
    for (const dep of [...deps].sort()) {
      try {
        h.update('\0')  // séparateur pour éviter collision content||dep
        h.update(this.depDigest(dep))
      } catch {
        // Dep introuvable (renommée/supprimée) : on inclut le path lui-même
        // pour invalider quand même.
        h.update(dep)
      }
    }
    return h.digest('hex').slice(0, 16)
  }

  // --------------------------------------------------------------------------
  // depDigest : SHA-256 du CONTENU d'une dépendance, mémoïsé par chemin et validé par
  // (mtimeNs, size) — PLUS la position par rapport à `compileStartMs` (l'instant où CE
  // compile() a commencé, figé une fois pour tout le tour, cf. son affectation) : un fichier
  // dont le mtime tombe À ou APRÈS cet instant n'est JAMAIS servi depuis le mémo, quels que
  // soient (mtimeNs, size). Sans cette garde, (mtimeNs, size) SEULS peuvent mentir : deux
  // écritures RÉELLES survenant PENDANT le même tour (un fichier resauvegardé alors que le
  // build tourne encore) peuvent tomber sur la même paire — `touch -d`, ou simplement la
  // granularité grossière de certains systèmes de fichiers (FAT32, deux secondes) — et le
  // mémo rendrait alors le digest de l'ANCIEN contenu (mécanisme cassé, prouvé par collision
  // forcée). Un fichier édité AVANT le début du tour, lui, n'a aucune raison de changer une
  // fois le tour lancé : rien dans compile() ne réécrit les sources qu'il lit. C'est
  // exactement le cas le plus courant en `mjs dev`/watch (le fichier qui vient de déclencher
  // CE tour a été écrit avant que `compile()` ne soit invoqué) — la mémoïsation y reste donc
  // pleinement active : un partial partagé par 30 composants est relu une seule fois par tour,
  // pas 30, même s'il vient d'être modifié à l'instant.
  // Sous `mjs build --cache`, l'empreinte que gardait la construction qui a écrit le cache sert aussi au tour qui le lit (cf. loadDiskCache), aux mêmes (mtimeNs, taille), pour un fichier dont la date précède l'écriture du cache.
  // Limite, écrite dans la doc du cache (même règle que webpack et esbuild) : un fichier réécrit à même taille et même date ANTÉRIEURE à cette écriture (rsync --times, archive restaurée) n'y est pas relu ; `--cache=verify` le voit.
  // --------------------------------------------------------------------------
  private compileStartMs = Date.now()
  private depDigestCache = new Map<string, { mtimeNs: bigint; size: bigint; digest: Buffer; before?: bigint }>()
  // celles que garde le cache sur disque, lues avec lui : `before`, la date de son écriture, que la date du fichier doit précéder
  private diskDigests    = new Map<string, { mtimeNs: bigint; size: bigint; digest: Buffer; before?: bigint }>()

  private depDigest(dep: string): Buffer {
    const st       = statSync(dep, { bigint: true })
    const mtimeMs  = Number(st.mtimeNs / 1_000_000n)
    const cached   = this.depDigestCache.get(dep) ?? this.diskDigests.get(dep)
    if(cached && cached.mtimeNs === st.mtimeNs && cached.size === st.size && mtimeMs < this.compileStartMs && (cached.before === undefined || st.mtimeNs < cached.before)) {
      this.depDigestCache.set(dep, cached)
      return cached.digest
    }
    const digest = createHash('sha256').update(readFileSync(dep)).digest()
    this.depDigestCache.set(dep, { mtimeNs: st.mtimeNs, size: st.size, digest })
    return digest
  }

  // --------------------------------------------------------------------------
  // collectTransitiveImportClosure : ferme récursivement l'ensemble des
  // modules `@import`-és — PAS seulement profondeur 1 (bogue réel vérifié :
  // A @import B, B @import C ; seul C change → B recompile et change de hash,
  // mais A ne relisait jusqu'ici QUE le contenu ACTUEL de B au moment du
  // hash — s'il faisait un cache-hit périmé sur SON PROPRE stamp stocké, la
  // propagation s'arrêtait à B et A rendait une valeur figée, silencieusement).
  //
  // Factorisée ICI (mécanisme PARTAGÉ, un seul point de vérité) : appelée par
  // `_compileMjsInner` (composants .mjs, `trackedDeps`) ET par
  // `_compileScriptModuleInner` (modules autonomes .civet/.coffee,
  // `importedModules`) — même extraction (`extractImportMatches`), même
  // résolution de chemin (`resolve(this.sourceDir, p)`) que l'existant en
  // profondeur 1, juste itérée sur le contenu de CHAQUE dépendance à son tour.
  //
  // `visited` coupe les cycles : un cycle A↔B via @import est déjà REJETÉ
  // ailleurs (compileWithDedup, détection dédiée) — ici on doit juste ne
  // jamais boucler ni jeter, `visited` (BFS) suffit.
  //
  // Pas de mémoïsation inter-appels : les fichiers changent PENDANT un build
  // incrémental (watcher) — un cache basé sur le path seul rouvrirait
  // exactement le bug qu'on corrige (contenu périmé). Le seul motif déjà en
  // place ici est le dédoublonnage par `visited` À L'INTÉRIEUR d'un même
  // appel, ce qui suffit à ne jamais relire deux fois le même fichier pour
  // une closure donnée.
  // --------------------------------------------------------------------------
  // confineImportedPath() — même garde que <@include>/les liens : un
  // `@import`/`µimport` relatif (`../dehors/x.civet`) résolvait n'importe où hors sourceDir,
  // SANS garde — content lu (hashWithDeps/depDigest) pour un fichier hors du projet, avant même
  // que resolveOneAsset (préresolution des assets, confinement déjà en place) ne refuse la
  // référence pour de bon. Confinement LEXICAL seul ici : ce chemin ne sert JAMAIS à publier du
  // contenu (juste au hash de cache et au reverse-map du watcher) — hors racine → ignoré.
  // `asset` : le chemin vient d'un `µasset(…)`, dont le fichier peut vivre dans un dossier de assetDirs quand sourceDir ne le porte pas
  // importedModulesOf() : chemins réels des modules que `src` importe — `@import nom 'chemin'` (cf. extractImportMatches) et, avec
  // `muImports`, les `µimport('chemin')` / `µimport 'chemin'` hors des blocs de code affichés ; adresses externes ignorées, chemins
  // confinés au projet (cf. confineImportedPath). Seul relevé des deux émetteurs et de la compilation des modules : le suivi des
  // dépendances ne peut plus diverger d'un mode à l'autre
  private importedModulesOf(src: string, muImports = true, moduleLang = ''): string[] {
    const paths = extractImportMatches(src, moduleLang).map(im => im[1])
    if (muImports) {
      const mask = maskCodeBlocks(src)
      for (const im of mask.matchAll(MU_IMPORT_CALL_RE)) paths.push(im[1])
      for (const im of mask.matchAll(MU_IMPORT_BARE_RE)) paths.push(im[1])
    }
    for (const name of classesCitedBy(src, this.classes)) paths.push(this.classes[name])
    const importedModules: string[] = []
    for (const p of paths) {
      if (/^https?:\/\//.test(p)) continue
      const abs = this.confineImportedPath(p)
      if (abs) importedModules.push(abs)
    }
    return importedModules
  }

  // recompileScriptModuleCold() : unité `.civet` / `.coffee` périmée, recompilée au chemin froid (cf. emitPendingUnits, emitSingleFile)
  private async recompileScriptModuleCold(file: string, stem: string): Promise<void> {
    const ext = isClassFile(file) ? '.civet.mjs' as const : moduleExtOf(file)!
    const src = await this.readScriptModule(file)
    await this.compileScriptModuleCold(file, ext, stem, this.importedModulesOf(src, true, ext.slice(1)), src)
  }

  private confineImportedPath(p: string, asset = false): string | null {
    const root = resolve(this.sourceDir)
    const abs  = resolve(this.sourceDir, p)
    if (asset && this.assetDirs.length > 0) {
      const found = this.locateAsset(p)
      if (found) return found.source
    }
    if (abs !== root && !abs.startsWith(root + sep)) return null
    return abs
  }

  private collectTransitiveImportClosure(seedPaths: string[], missing?: MissingNeighbor[]): string[] {
    const visited = new Set<string>()
    const queue = [...seedPaths]
    // les .js atteints par la citation d'un module (ou par leurs voisins) : un voisin absent n'est dit qu'au module qui les cite
    const viaModule = new Set<string>()
    while (queue.length > 0) {
      const depPath = queue.shift()!
      if (visited.has(depPath)) continue
      visited.add(depPath)
      let depSrc: string
      try {
        depSrc = readFileSync(depPath, 'utf-8')
      } catch {
        continue  // dep introuvable : hashWithDeps gère déjà ce cas (hash du path lui-même)
      }
      for (const im of extractImportMatches(depSrc, moduleLangOf(depPath))) {
        const p = im[1]
        if (/^https?:\/\//.test(p)) continue
        const resolved = this.confineImportedPath(p)
        if (resolved && !visited.has(resolved)) queue.push(resolved)
      }
      // Même fermeture pour la forme NUE `µimport('X')`/`mjsimport('X')`
      // (appel direct, sans `@import name 'chemin'`) : sans ce volet, un module
      // .civet/.coffee @import-é qui appelle lui-même µimport() sur un asset
      // voit sa cible absente de `visited` — hash + reverse-map watch jamais
      // mis à jour quand cet asset change (cf. commentaire de MU_IMPORT_CALL_RE).
      for (const im of maskCodeBlocks(depSrc).matchAll(MU_IMPORT_CALL_RE)) {
        const p = im[1]
        if (/^https?:\/\//.test(p)) continue
        const resolved = this.confineImportedPath(p)
        if (resolved && !visited.has(resolved)) queue.push(resolved)
      }
      // Même fermeture pour la forme nue sans parenthèses
      for (const im of maskCodeBlocks(depSrc).matchAll(MU_IMPORT_BARE_RE)) {
        const p = im[1]
        if (/^https?:\/\//.test(p)) continue
        const resolved = this.confineImportedPath(p)
        if (resolved && !visited.has(resolved)) queue.push(resolved)
      }
      // un module de script qui cite un fichier par `µasset('chemin')` porte son empreinte dans son nom publié (cf.
      // _compileScriptModuleInner) : ce fichier entre dans la fermeture de son importeur, sinon l'importeur reste en
      // cache sur l'ancien nom quand le fichier cité change. Un module ou un .js cité est parcouru à son tour (ses
      // propres citations, ses voisins) ; une image ou un son n'est pas lu, il n'a rien à suivre
      if (moduleExtOf(depPath) !== null) {
        for (const am of depSrc.matchAll(ASSET_RE)) {
          if (/^https?:\/\//.test(am[4])) continue
          const resolved = this.confineImportedPath(am[4], true)
          if (!resolved || visited.has(resolved)) continue
          if (MODULE_OR_JS_RE.test(resolved)) { if (!seedPaths.includes(resolved)) viaModule.add(resolved); queue.push(resolved) }
          else visited.add(resolved)
        }
      }
      // .js copié tel quel : ses voisins importés par chemin relatif entrent dans son nom publié (cf.
      // rewriteRelativeJsImports) — un voisin modifié doit invalider le parent, à toute profondeur
      if (depPath.toLowerCase().endsWith('.js')) {
        const root = resolve(this.sourceDir)
        for (const s of this.importsOfJs(depPath, depSrc)) {
          const abs = resolve(dirname(depPath), s.value)
          // un voisin sous la racine qui n'existe pas : rapporté à l'appelant, qui sait quel composant cite ce .js
          if (missing && !viaModule.has(depPath) && abs.startsWith(root + sep) && !existsSync(abs)) missing.push({ from: depPath, spec: s.value, abs })
          if (viaModule.has(depPath) && !seedPaths.includes(abs)) viaModule.add(abs)
          if (abs.startsWith(root + sep) && !visited.has(abs)) queue.push(abs)
        }
      }
    }
    return [...visited]
  }

  // --------------------------------------------------------------------------
  // extractAnimationsFromAst : parse le JS compilé et extrait les noms
  // d'animations référencées via `µ.anim.X` ou `window.µ.anim.X`.
  //
  // Remplace l'ancienne regex `µ\??\.anim\??\.([a-zA-Z0-9_]+)` qui matchait :
  //   - dans les strings : `µ.log('µ.anim.fade utilisé')` → faux positif
  //   - dans les commentaires : `// voir µ.anim.fade` → faux positif
  //   - dans les template literals : idem
  //
  // Et qui ratait :
  //   - les alias : `const a = µ.anim; a.fade(...)` (mais pas pris en charge ici
  //     non plus — l'alias casse aussi en V1, c'est une convention user)
  //
  // L'analyse AST est cleanly insensible au contexte string/comment et fournit
  // des résultats fiables. Si le code ne parse pas (esoteric Civet runtime
  // output), on retombe sur la regex en safety.
  // --------------------------------------------------------------------------
  private extractAnimationsFromAst(js: string): string[] {
    const anims = new Set<string>()
    let ast: acorn.Node
    try {
      ast = acorn.parse(js, { ecmaVersion: 'latest', sourceType: 'module' })
    } catch {
      // Fallback regex si parse échoue
      const matches = unescapeMu(js).match(/(?:window\.)?µ\??\.anim\??\.([a-zA-Z0-9_]+)/g) ?? []
      for (const m of matches) {
        const name = m.match(/anim\??\.([a-zA-Z0-9_]+)/)?.[1]
        if (name) anims.add(name)
      }
      return [...anims]
    }

    // isMuIdentifier/isAnimNode : fonctions module-level ci-dessus (partagées
    // avec extractAnimationsFromAstCombined, cf. leur commentaire).
    walk.simple(ast, {
      MemberExpression(node: any) {
        // node = `<anim>.X` → on veut node.object être `µ.anim`
        if (node.property?.type !== 'Identifier') return
        if (isAnimNode(node.object)) {
          anims.add(node.property.name)
        }
      },
    })

    return [...anims]
  }

  // --------------------------------------------------------------------------
  // extractAnimationsFromAstCombined : UNE SEULE passe acorn pour usage (µ.anim.X) ET
  // définition (µ.anim.create/crossfade('X')) sur le MÊME texte, pour les appelants qui lisent les deux
  // sur un texte IDENTIQUE : un module
  // .civet/.coffee autonome, et le composant .mjs sur `resolved` (son `output` brut, marqueur µasset
  // non résolu, échouait au parse et retombait sur le repli par motif, qui lit aussi les chaînes).
  // --------------------------------------------------------------------------
  private extractAnimationsFromAstCombined(js: string): { used: string[]; defined: string[] } {
    const used = new Set<string>()
    const defined = new Set<string>()
    let ast: acorn.Node
    try {
      ast = acorn.parse(js, { ecmaVersion: 'latest', sourceType: 'module' })
    } catch {
      // même repli qu'extractAnimationsFromAst (usage) ; aucune définition sur un parse échoué :
      // au pire un faux « manquant » pour ce fichier précis, un avertissement, jamais un arrêt.
      const matches = unescapeMu(js).match(/(?:window\.)?µ\??\.anim\??\.([a-zA-Z0-9_]+)/g) ?? []
      for (const m of matches) {
        const name = m.match(/anim\??\.([a-zA-Z0-9_]+)/)?.[1]
        if (name) used.add(name)
      }
      return { used: [...used], defined: [] }
    }
    walk.simple(ast, {
      MemberExpression(node: any) {
        if (node.property?.type !== 'Identifier') return
        if (isAnimNode(node.object)) used.add(node.property.name)
      },
      CallExpression(node: any) {
        const callee = node.callee
        if (!callee || callee.type !== 'MemberExpression') return
        if (callee.property?.type !== 'Identifier') return
        const method = callee.property.name
        if (method !== 'create' && method !== 'crossfade') return
        if (!isAnimNode(callee.object)) return
        const name = literalName(node.arguments?.[0])
        if (name === null) return
        if (method === 'create') defined.add(name)
        else { defined.add(`${name}Send`); defined.add(`${name}Receive`) }
      },
    })
    return { used: [...used], defined: [...defined] }
  }

  // --------------------------------------------------------------------------
  // updatePartialDependents : remplace les entrées du reverse-map pour ce
  // parent (on retire les vieilles deps puis on ajoute les nouvelles).
  // --------------------------------------------------------------------------
  private updatePartialDependents(parent: string, partials: string[]): void {
    // Retire `parent` de toutes les anciennes entrées (au cas où une @include
    // a été supprimée du fichier).
    for (const set of this.partialDependents.values()) set.delete(parent)
    // Ajoute `parent` aux entrées des partials actuellement inclus.
    for (const partial of partials) {
      if (this.diskCacheDir !== '') this.depStateRead(partial)
      let set = this.partialDependents.get(partial)
      if (!set) { set = new Set(); this.partialDependents.set(partial, set) }
      set.add(parent)
    }
  }

  // --------------------------------------------------------------------------
  // compileScriptModule() : .civet|.coffee → .js via adapter approprié.
  // Wrappé dans `withState()` comme compileMjs pour isolation parallèle.
  //
  // Dédup + détection de cycle : cf. le commentaire détaillé de
  // `compileWithDedup`/`compileMjs` — MÊME mécanisme partagé (un `.mjs` peut
  // référencer ce `.civet`, qui peut lui-même référencer un `.mjs`, donc un
  // cycle peut traverser les deux types de fichiers).
  // --------------------------------------------------------------------------
  async compileScriptModule(filePath: string, ext: ModuleExt): Promise<string> {
    // déjà compilé dans cette construction (importé par un composant, puis repris avec les autres modules) : le même résultat,
    // jamais une seconde compilation qui redirait ses avertissements et ses erreurs ; une compilation en vol qu'elle reçoit d'une
    // construction simultanée lui compte aussi
    const build = this.buildRunStorage.getStore()
    const key   = resolve(filePath)
    const run   = this.compileWithDedup(filePath, () => build?.moduleCompiles.get(key) ?? withState(() => this._compileScriptModuleInner(filePath, ext)) as Promise<string>)
    if (build && !build.moduleCompiles.has(key)) build.moduleCompiles.set(key, run)
    return run
  }

  // --------------------------------------------------------------------------
  // moduleStem(file, ext) : le stem d'un module autonome (.civet/.coffee) — la clé de son unité, de sa place au manifeste et de
  // son nom publié (`<stem>-<empreinte>.js`). C'est son nom de fichier ; quand deux modules du projet portent le même nom dans
  // deux dossiers (`a/outil.module.civet`, `b/outil.module.civet`), chacun prend son dossier devant (`a_outil.module`) : sinon
  // l'un reçoit le code de l'autre et leurs sorties s'écrasent. Calculé à chaque compile() sur l'ensemble des modules
  // (assignModuleStems), jamais selon l'ordre où ils se compilent : mêmes fichiers, mêmes noms.
  // --------------------------------------------------------------------------
  private moduleStems: Map<string, string> = new Map()
  /** modules au nom refusé (cf. MODULE_STEM_RE) : chemin → nom ; un composant qui les importe échoue sur la même erreur */
  private refusedModuleStems: Map<string, string> = new Map()

  private moduleStem(file: string, ext: string): string {
    return this.moduleStems.get(resolve(file)) ?? basename(file, ext === JS_MODULE_EXT ? '.mjs' : ext)
  }

  /** le dossier d'un module sous sourceDir, séparateurs remplacés par `_` ; vide pour un module posé directement dans sourceDir */
  private moduleDir(file: string): string {
    return relative(this.sourceDir, dirname(file)).split(sep).filter(s => s !== '' && s !== '.').join('_')
  }

  // nom publié d'un module : il devient une adresse (`<prefix>/<stem>-<empreinte>.js`) lue dans un import — un `#` ou un `?` y
  // coupait l'adresse (404, tout le graphe de la page tombait), une espace cassait les repères internes ; `mjs_` est l'espace des
  // unités internes (`mjs_core`…) : un module `mjs_core.civet` prenait la place du cœur chez ses importeurs
  private static readonly MODULE_STEM_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u

  private assignModuleStems(files: string[]): { file: string, stem: string }[] {
    const cmp    = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0
    const byName = new Map<string, string[]>()
    for (const f of files) {
      const name = moduleBaseName(f)
      const l    = byName.get(name)
      if (l) l.push(f)
      else byName.set(name, [f])
    }
    const stems = new Map<string, string>()
    const taken = new Set<string>()
    // garde son nom : le module de nom unique, et, parmi des homonymes, celui qui est posé directement dans sourceDir
    for (const [name, l] of byName) {
      const guard = l.length === 1 ? l[0] : [...l].sort(cmp).find(f => this.moduleDir(f) === '')
      if (guard === undefined) continue
      stems.set(resolve(guard), name)
      taken.add(name)
    }
    for (const [name, l] of [...byName].sort(([a], [b]) => cmp(a, b))) {
      for (const f of [...l].sort(cmp)) {
        if (stems.has(resolve(f))) continue
        const dir = this.moduleDir(f)
        let stem = dir === '' ? name : `${dir}_${name}`
        if (taken.has(stem)) stem = `${stem}_${createHash('md5').update(relative(this.sourceDir, f)).digest('hex').slice(0, 4)}`
        const start = stem
        for (let n = 2; taken.has(stem); n++) stem = `${start}_${n}`
        taken.add(stem)
        stems.set(resolve(f), stem)
      }
    }
    const refuses: { file: string, stem: string }[] = []
    for (const f of [...files].sort(cmp)) {
      const stem = stems.get(resolve(f))
      if (stem !== undefined && (!Bundler.MODULE_STEM_RE.test(stem) || stem.startsWith('mjs_'))) {
        refuses.push({ file: f, stem })
        stems.delete(resolve(f))
      }
    }
    this.moduleStems = stems
    this.refusedModuleStems = new Map(refuses.map(r => [resolve(r.file), r.stem]))
    return refuses
  }

  private async _compileScriptModuleInner(filePath: string, ext: ModuleExt): Promise<string> {
    const refusedStem = this.refusedModuleStems.get(resolve(filePath))
    if (refusedStem !== undefined) throw new Error(t('bundler.index.module-name-invalid', { file: filePath, name: refusedStem }))
    const cacheKey = filePath
    const cached = this.cache.get(cacheKey)
    const src = await this.readScriptModule(filePath)
    // une ligne `#!` ne serait plus en tête après la compilation (µ importé, `@import` réécrits) : un module .js.mjs se charge
    // comme un module, jamais comme un script lancé — refusée, le message montre les deux écritures permises
    if (ext === JS_MODULE_EXT && src.startsWith('#!')) throw new Error(t('bundler.index.js-mjs-hashbang', { file: basename(filePath), name: basename(filePath, '.mjs') }))
    const baseName = this.moduleStem(filePath, ext)
    // PLUS de sel du cœur dans ce hash (cf. bandeau jumeau de _compileMjsInner) : la
    // sortie compilée en mémoire n'embarque plus qu'un REPÈRE, identique d'un tour à l'autre
    // tant que le SOURCE ne change pas. Un cache-hit ICI n'est qu'un CANDIDAT, confirmé ou
    // périmé en phase C (cf. compile(), `CacheEntry.embeds`). Historique du bug que ce sel
    // corrigeait avant ce mécanisme : le hash de cache n'était calculé QUE sur `src`, sans sel du
    // core — or `autoImportMu()` plus bas embarque en dur
    // `import { µ } from '<coreHashedPath>'` dans la sortie compilée. En watch,
    // rebuild du runtime → nouveau mjs_core-<hash>, ANCIEN supprimé ; un module
    // .civet/.coffee dont le SOURCE n'a pas changé faisait un cache hit (même
    // stamp) → renvoyait un hashedPath dont le fichier sur disque pointe encore
    // l'ANCIEN core, disparu → 404 généralisé au chargement, jusqu'à toucher
    // manuellement le fichier. Ceinture + bretelles (même garde que _compileMjsInner) :
    // exige AUSSI que le fichier de sortie existe encore sur disque.
    // ÉCART SOLDÉ : le stamp est salé AVEC la fermeture TRANSITIVE des
    // modules `@import`-és — pas seulement les imports DIRECTS de ce fichier
    // (limite corrigée : A @import B, B @import C, seul C change → sans la
    // fermeture, B recompile et change de hash, mais A cache-hit sur SON
    // PROPRE stamp figé référençait encore l'ANCIEN hash de B, silencieusement).
    // MIROIR exact de `_compileMjsInner`/`trackedDeps` — même ingrédient
    // (contenu brut de chaque dépendance, relu par `hashWithDeps`, pas un
    // mtime/taille) et même résolution de chemin (`resolve(this.sourceDir,
    // p)`, IDENTIQUE à celle de `resolveOneAsset` — `join(this.sourceDir,
    // logicalPath)` — donc aucun risque de diverger de ce que `resolveMagicAssets`
    // résout réellement plus bas), la fermeture elle-même factorisée dans
    // `collectTransitiveImportClosure` (mécanisme PARTAGÉ avec les composants
    // .mjs). Extraction directe via `extractImportMatches(src)`, la même
    // fonction que côté composants (regex + masquage `<pre>`/`<code>`),
    // appliquée ici sur le SOURCE brut du module (pas sur `dir.pendingAutoImports`,
    // pour ne pas dupliquer la logique de directives.ts) ; la fermeture
    // récursive relit ensuite chaque dépendance à son tour. Un chemin `@import`
    // introuvable n'est PAS re-throw ici : `hashWithDeps` retombe sur son propre
    // filet (hash du path lui-même si `readFileSync` échoue, cf. son commentaire)
    // — l'erreur claire existante reste celle levée plus bas par `resolveMagicAssets`
    // (MISSING_MJS_ASSET) au moment de la résolution réelle.
    //
    // Stratégie ceinture + bretelles identique à `_compileMjsInner` : sur un
    // cache hit potentiel, on réutilise `cached.importedModules` (la fermeture
    // TRANSITIVE CONNUE au tour précédent) plutôt que de re-scanner `src` — si
    // un NOUVEL `@import` a été ajouté, le texte de `src` a changé, donc le
    // hash change de toute façon via le contenu ; si SEUL un module de la
    // chaîne (direct OU transitif) a changé, son contenu relu par
    // `hashWithDeps` diffère → hash différent → cache miss, recompilation,
    // nouvelle fermeture (et nouveau hash) propagés.
    // `µimport('X')` / `µimport 'X'` DIRECTS compris (cf. importedModulesOf) : sans eux, la cible n'entrait ni dans
    // `importedModules` (seed de `collectTransitiveImportClosure` plus bas) ni dans le cache hit de CE module — édition de
    // l'asset jamais répercutée
    const importedModules = this.importedModulesOf(src, true, moduleLang(ext))
    if (cached) {
      const expectedHash = this.hashWithDeps(src, [...(cached.importedModules ?? []), ...(cached.typesDeps ?? [])])
      // classe : son module côté serveur (`node/<Classe>.js`, nom fixe) doit pouvoir être servi (cf. nodeClassServable)
      if (cached.hash === expectedHash && this.cachedUnitStillOnDisk(filePath, cached) && (!isClassFile(filePath) || this.nodeClassServable(filePath, cached))) {
        // classe : son module côté serveur, gardé en place (ou remis par restoreOwned), reste noté au registre des sorties
        if (isClassFile(filePath)) this.noteNodeClass(filePath)
        // Cache hit CANDIDAT : réinjecte les animations détectées pour ce module — même
        // hygiène que _compileMjsInner (cf. son commentaire ci-dessus) : sinon
        // un module autonome inchangé disparaît du Set partagé `usedAnimations`
        // au prochain rebuild incrémental (watcher) qui ne le recompile pas.
        for (const a of cached.usedAnimations ?? []) this.usedAnimations.add(a)
        // Même hygiène pour les anims DÉFINIES
        // dynamiquement, cf. le commentaire jumeau de _compileMjsInner.
        for (const a of cached.definedAnimations ?? []) this.definedAnimations.add(a)
        // signaux compilés : même hygiène que usedAnimations (cf. _compileMjsInner).
        for (const f of cached.features ?? []) this.pendingFeatures.add(f)
        // symboles du CONTRAT : même hygiène (cf. CacheEntry.coreCalls).
        for (const c of cached.coreCalls ?? []) this.pendingCoreCalls.add(c)
        // ses avertissements (un voisin .js absent d'un fichier qu'il cite) : redits, comme ceux d'un composant resté en cache
        this.pendingModuleWarnings.set(filePath, (cached.sectionWarnings ?? []).map(w => t('bundler.index.error-file-detail', { file: filePath, detail: w })))
        // PLUS de `emittedThisCompile.add`/`cacheHitsThisCompile++` ICI : confirmé ou
        // invalidé seulement en phase C (cf. _compileMjsInner, même raisonnement). Rend le
        // REPÈRE, jamais le chemin final.
        this.pendingUnits.set(baseName, { kind: 'cached', file: filePath, stem: baseName, cached })
        return this.placeholderPath(baseName, '.js')
      }
    }
    return this.compileScriptModuleCold(filePath, ext, baseName, importedModules, src)
  }

  // --------------------------------------------------------------------------
  // scriptModuleWork() : la partie PURE de la compilation d'un module .civet/.coffee autonome ou d'une classe (pré-passe, Civet,
  // analyses), du texte lu jusqu'aux animations relevées. De l'état du Bundler, elle ne lit que le message (cf. compileScriptModuleCold,
  // qui le remplit) et n'y écrit rien ; ses deux effets, une ligne d'avertissement et la sortie pour Node d'une classe, passent par
  // `effects` au moment où ils se produisent. Dans le fil principal sous le seuil, dans un ouvrier au-dessus (cf. scriptModuleFromMsg)
  // --------------------------------------------------------------------------
  private async scriptModuleWork(msg: ScriptModuleMsg, effects: ScriptModuleEffects): Promise<ScriptModuleWork> {
    const { filePath, ext, src } = msg
    // Apply MJS sugar (µ. routing, runes µ$X, µ.inspect) AVANT compile langage.
    // Permet aux modules user d'utiliser µ$X = ... etc.
    const { applyMjsSugarToScript, writesInFunctions, singletonsDeclares, lintNoRawImport, lintEffectOldName, lintSplitRune, sigilAliasCode, parseModuleAst, sourceLineOf } = await import('../transpiler/index.js')
    const { extractDirectives } = await import('../transpiler/directives.js')
    const { tokenize } = await import('../lexer/index.js')
    // Passer le lang au sucre : sans lui, un module .coffee autonome
    // était civet-isé (for-in→of, etc.) puis rejeté par le compilateur Coffee
    const langName = moduleLang(ext)
    // une bibliothèque (`.civet` / `.coffee` ordinaire) : compilée par son seul langage, sans rien de la pré-passe de MJS ; une
    // directive, une lecture de µ ou un nom de rune l'arrêtent avant (cf. refuseLibraryMotifs), une écriture du dialecte de MJS après (cf.
    // checkLibraryDialect)
    const library  = isLibraryExt(ext)
    // Lève limite 1 (cf. ssr-topo-sort-cycle-detection.test.ts, commentaire
    // en tête) : `@import` À L'INTÉRIEUR d'un module autonome n'était pas
    // reconnu (Civet le parsait comme `this.import(...)`, absurde). Même
    // canal que les composants .mjs (extractDirectives → pendingAutoImports,
    // cf. transpiler/index.ts "3. Auto-imports") — `resolveMagicAssets`
    // ci-dessous réécrit ensuite le `µasset('chemin')` injecté vers le nom
    // HACHÉ, sans autre changement de pipeline. Un module autonome n'a pas de
    // <style>/<@include>/persist/i18n/viewTransition : seul `pendingAutoImports`
    // a un sens ici — les autres champs de `DirectivesResult` (sharedCssNames,
    // moduleDisplay, persist*, i18n*, viewTransition*) sont silencieusement
    // ignorés (aucune section HTML/style à laquelle les appliquer dans un module).
    //
    // `@import µ$$X` (singleton réactif EXPORTÉ, forme courante — ou son
    // ancienne écriture `§§X`) reste interdit dans un module : c'est un
    // mécanisme de COMPOSANT (rendu réactif), pas de module autonome. La
    // lecture partagée les lit (`µ` et `§` comptent parmi les caractères d'un
    // nom), extractDirectives les laisse de côté : sans ce refus, la ligne
    // repartirait telle quelle vers Civet/Coffee (erreur de parse cryptique).
    // Vue du module : une ligne de ses commentaires ou de ses chaînes n'est jamais lue
    const singletonImport = library ? undefined : readImportDirectives(src, importActiveView(src, langName)).find(d => /(?:§§|µ\$\$)[a-zA-Z0-9_]+/.test(d.names))
    if (singletonImport) {
      throw new Error(t('bundler.index.singleton-import-module-line', { file: basename(filePath), line: singletonImport.text.trim() }))
    }
    // rune séparée de son symbole (`µ` puis `.toast(…)` à la ligne suivante) : même refus qu'un composant, situé
    // sur la ligne du fichier
    if (!library) lintSplitRune(src, basename(filePath), { sigil: msg.sigil, lang: langName })
    const dir = extractDirectives(src, langName)
    // une bibliothèque : ses directives, ses lectures de µ et ses noms de rune, cherchés sur sa lecture par son seul langage avant la
    // pré-passe de MJS qui les lirait à sa façon, l'arrêtent ici, tous nommés d'un coup (cf. refuseLibraryMotifs)
    if (library) await this.rejectLibraryPatterns(src, dir.cleaned, filePath, langName as 'civet' | 'coffee')
    // Ceinture + bretelles : capte aussi la forme `@import $nomLitéral 'chemin'`
    // (dollar en clair, charset autorisé par la regex de directives.ts) —
    // même verdict que la forme `µ$$X`/`§§X` ci-dessus.
    if (dir.externalReactives.size > 0) {
      throw new Error(t('bundler.index.singleton-import-module-dollar', { file: basename(filePath), names: [...dir.externalReactives].join(', ') }))
    }
    // classes globales citées (`µNom`, `µ.Nom`) : un import statique de chacune, posé avec ceux des `@import`
    for (const name of library ? [] : classesCitedBy(src, msg.classes)) dir.pendingAutoImports.push(classImport(msg.classes[name]))
    // alias ASCII du symbole (`sigil: 'mjs'`) : `mjs.x`/`mjs$x` → `µ.x`/`µ$x`, comme pour le script d'un composant
    // (transpiler/index.ts, étape 4b) — sans lui, un module importé émettait `mjs.log(…)` tel quel, `mjs` inconnu à
    // l'exécution. Dans le code seul, comme le composant : une chaîne ou un commentaire (`'voir mjs.dev'`) gardent leur texte
    const aliased   = msg.sigil ? sigilAliasCode(dir.cleaned, msg.sigil, langName) : dir.cleaned
    const moduleSrc = dir.pendingAutoImports.length > 0
      ? dir.pendingAutoImports.join('\n') + '\n' + aliased
      : aliased
    // lignes du fichier : les imports ajoutés devant décalent le texte lu
    const firstLine = 1 - dir.pendingAutoImports.length
    // ses singletons (`export µ$$X`) : les seuls noms que le lexeur laisse lire en `µ$$X` dans une interpolation
    const pass        = passDeclarations()
    // la forme appelable de µajax et son `type:` : la même réécriture que dans un composant, avant la lecture par le langage (ses
    // lignes ne bougent pas)
    const ajax         = compileAjaxTypes(moduleSrc, msg.typeDefs, msg.typesText, firstLine, undefined, basename(filePath), true)
    // classe globale : ses membres sont connus de tout son corps — `count = 0` dans une méthode écrit le membre, sans déclarer de variable
    const members      = msg.members
    // les réécritures de la forme appelable (cf. ajaxPlacesAsText)
    const rewritten    = [] as AjaxRewrite[]
    const preProcessed = tokenize(applyMjsSugarToScript(compileAjaxCall(ajax.code, rewritten, firstLine, langName !== 'js', langName === 'coffee'), langName, members, '<script module>', firstLine, undefined, pass, false, 'scanner'), { moduleMode: true, moduleFile: true, singletons: singletonsDeclares(moduleSrc), fileName: basename(filePath), firstLine: firstLine, lang: langName })
    const adapter      = getAdapter(langName)
    // l'adaptateur retourne `{ code, map }` ; ce chemin-ci
    // (module `@import`-é autonome) ne garde que le code — sa carte ne sert qu'à citer la ligne du
    // fichier, le fichier n'ayant ni gabarit ni bloc `<script>` à décaler
    let compiled: Awaited<ReturnType<typeof adapter.compileToJs>>
    try {
      compiled = await adapter.compileToJs(library ? src : preProcessed, library ? { fileName: basename(filePath), bare: true } : { fileName: basename(filePath), bare: true, declareAssignments: true, passDeclarations: pass, knownNames: members })
    }
    catch (e) {
      // paramètre lu autrement par Civet : les imports ajoutés devant décalent les lignes du texte compilé
      if (e instanceof ParamReadOtherwiseError && e.param.line !== null) throw new ParamReadOtherwiseError(e.param, basename(filePath), e.js, e.param.line + firstLine - 1)
      throw authorLine(e, preProcessed, moduleSrc)
    }
    // `µ$X = …` dans le corps d'une fonction : une écriture (writesInFunctions)
    compiled = { ...compiled, code: writesInFunctions(compiled.code) }
    // les options de la forme appelable lues sur l'arbre du code compilé (cf. ajaxOptionsOnTree)
    // une bibliothèque : le même texte lu par MJS, pré-passe comprise (`null` : MJS ne le lit pas)
    const readByMjs = library ? await Promise.resolve().then(() => adapter.compileToJs(preProcessed, { fileName: basename(filePath), bare: true, declareAssignments: true, passDeclarations: pass })).then(r => r.code, () => null) : null
    // classe globale : dans son corps, un nom libre qui désigne un de ses membres se lit sur la classe (cf. classScope) ; ses refus
    // citent la ligne du fichier, lue sur la carte du code compilé (imports ajoutés devant exclus)
    const classLine = (offset: number): number | null => {
      const line = preProcessed.split('\n').length === src.split('\n').length + dir.pendingAutoImports.length ? sourceLineOf(compiled.code, compiled.map, offset) : null
      return line !== null && line > dir.pendingAutoImports.length ? line - dir.pendingAutoImports.length : null
    }
    const code = members ? classScope(compiled.code, classNameOf(filePath), members, relative(msg.sourceDir, filePath), classLine) : compiled.code
    // l'arbre de ajaxOptionsOnTree dit aussi un `µajax` réécrit dans un texte (regex étendue sur plusieurs lignes, chaîne écrite
    // dans une interpolation) : averti à sa place dans le fichier, le code produit ne change pas
    const asText     = !library && rewritten.length > 0 ? [] as number[] : undefined
    let js           = library ? this.libraryImports(await this.checkLibraryDialect(compiled.code, readByMjs, src, filePath, langName as 'civet' | 'coffee'), filePath, offset => sourceLineOf(compiled.code, compiled.map, offset), src) : ajaxOptionsOnTree(code, asText)
    const ajaxInText = asText && asText.length > 0 ? ajaxPlacesAsText(code, asText, rewritten, basename(filePath), () => src.replace(/\r\n?/g, '\n').split('\n'), o => code === compiled.code ? classLine(o) : null).map(position => typedLine('syntax', t('types.ajax-written-in-a-text', { position }), msg.lint)).filter((w): w is string => w !== null) : []
    if (!library) checkAjaxVerbNames(js, ajax.toBind)
    // code qui suit un `return`, un `throw`, un `break` ou un `continue` dans le même bloc (cf.
    // transpiler/unreachable.ts) : cité à sa ligne du fichier, quand le sucre a gardé les lignes —
    // imports ajoutés devant exclus
    const keepsLines = preProcessed.split('\n').length === src.split('\n').length + dir.pendingAutoImports.length
    warnUnreachableCode(msg.lint?.unreachable === false || library ? null : parseModuleAst(compiled.code), offset => {
      const line = keepsLines ? sourceLineOf(compiled.code, compiled.map, offset) : null
      return line !== null && line > dir.pendingAutoImports.length ? line - dir.pendingAutoImports.length : null
    }, basename(filePath), msg.lint, false, effects.print)
    // Civet préserve les assignations top-level bares (`foo = 1`) telles
    // quelles. En ESM strict mode c'est illégal. CoffeeScript en mode `bare`
    // injecte des `var` automatiquement ; on reproduit ce comportement pour
    // Civet en post-process.
    if (langName === 'civet' && !library) js = autoDeclareTopLevelBareAssignments(js, basename(filePath))
    // Lève limite 2 (cf. ssr-topo-sort-cycle-detection.test.ts, commentaire en
    // tête) : un `import {x} from './y.module.civet'` NATIF compilait tel quel
    // SANS réécriture vers le nom haché → `x` undefined en prod, silencieusement,
    // même sans aucune circularité. Décision de design : pas de réécriture des
    // imports natifs — REJET explicite (même garde que les composants .mjs,
    // cf. lintNoRawImport et son appel sur `<script module>`), un seul canal
    // d'import partout. `allowedLeadingImports` exempte les N imports RÉELS
    // injectés juste au-dessus par `dir.pendingAutoImports` (résolution @import).
    if (!library) lintNoRawImport(js, `<script module> (${basename(filePath)})`, dir.pendingAutoImports.length)
    // Voie AST (post-Civet) : ferme le trou du gabarit (µimport niché
    // dans une interpolation ${…}/#{…}) pour ce module .civet/.coffee
    // autonome — remplace l'ancienne réécriture par scanner (rewriteMuImport,
    // retirée d'applyMjsSugarToScript, transpiler/index.ts). AVANT
    // `resolveMagicAssets` (plus bas) : le `µasset(...)` qui en naît doit
    // encore lui être soumis pour se résoudre en chemin haché réel.
    if (!library) js = rewriteMuImportAst(js, `<script module> (${basename(filePath)})`)
    // le repère de chaque appel de µload (transpiler/load-sites.ts), comme dans un composant : une dérivée qui appelle l'aide de ce module
    // garde une poignée par appel écrit (ce module n'a pas de carte à recomposer)
    if (!library) js = loadSites(js, basename(filePath)).code
    // écritures du store `$$` : `$$x.a.b = v` compilait en `µ.store.x.a.b = v`, une mutation de l'objet brut qui ne
    // prévenait aucun lecteur — le composant `.mjs` passe par cette même réécriture (`µ._mjs_storeDeepSet`…), le module
    // autonome aussi désormais (racines `µ.store` seules : pas d'état de composant ici)
    if (!library) js = applyPathTrackingMapped(js, { storeOnly: true }).code
    // classe globale : sa sortie pour Node, sans le cœur (cf. nodeClassSource)
    // l'empreinte de son contenu : le cache sur disque la garde et le reprend (cf. CacheEntry.nodeClass)
    const nodeClass = isClassFile(filePath) ? nodeClassSource(js, msg.classes) : null
    if (nodeClass !== null) effects.nodeClass(nodeClass)
    // module (fichier .civet ou .coffee, fichier d'un magasin compris ; le `<script module>` d'un composant de même, transpiler/index.ts) : ses reffets de premier niveau lui appartiennent — ils naissent
    // pendant que le fichier s'exécute, entre ces deux appels (mjs_effect.ts), vivent avec la page, et les clés `$$x` qu'ils lisent sont relevées
    // comme dans un composant. Dans une fonction appelée plus tard, un `µeffect` n'a pas de propriétaire : le runtime le refuse, avec un message
    // qui dit où l'écrire. Un fichier qui lève avant sa fin
    // n'atteint pas le second appel : le runtime le ferme quand même à la fin de la tâche en cours (le fichier est un module ES, ses `export`
    // n'entrent pas dans un `try` / `finally`). Noms hors de `µ._mjs_store…` : la détection du magasin global (module `vault`, features.ts) les
    // relèverait, et garderait ce module pour rien
    // l'ancien nom du reffet d'avant l'écran : refusé avec le nouveau, comme dans un composant (transpiler/lint.ts)
    if (!library) lintEffectOldName(src, 1, langName)
    if (/µ\.effect\b/.test(js)) {
      const { annotateEffectDeps } = await import('../generator/effect-deps.js')
      js = `µ._mjs_magOpen(${JSON.stringify(relative(msg.sourceDir, filePath))});\n${annotateEffectDeps(js, undefined, undefined, false, msg.reffetsAll)}\nµ._mjs_magClose();\n`
    }
    // Scanne aussi ce module autonome pour `µ.anim.X` (même détection que les
    // composants .mjs, cf. extractAnimationsFromAst plus bas et son appel
    // dans _compileMjsInner) : un helper `@import`-é qui enregistre une anim
    // par appel direct (ex. `µanim.crossfade('todo', ...)`, sans aucun
    // `@transition/@in/@out` DANS ce fichier) n'était jusqu'ici JAMAIS ajouté
    // à `usedAnimations` — cette détection ne portait que sur la sortie
    // compilée des .mjs. `compileUsedAnimations` n'émettait donc jamais
    // `µ.anim.crossfade`, laissé `undefined` → `µ.anim.crossfade is not a
    // function` au premier appel côté composant.
    // usage ET définition en UNE SEULE passe acorn : ce module autonome n'a
    // qu'un seul texte à lire pour les deux (contrairement au composant .mjs, cf. le bandeau de
    // extractAnimationsFromAstCombined) — deux parses séparés du même texte n'auraient rien
    // trouvé de plus.
    const { used: fileAnims, defined: fileDefinedAnims } = this.extractAnimationsFromAstCombined(js)
    return { js, ajaxInText, ajaxUsed: ajax.used, nodeClass, fileAnims, fileDefinedAnims }
  }

  // --------------------------------------------------------------------------
  // compileScriptModuleCold() : chemin FROID de compilation d'un module .civet/
  // .coffee autonome — extrait de _compileScriptModuleInner pour être réutilisé par la phase
  // C de compile() quand un cache-hit CANDIDAT se révèle PÉRIMÉ. Contrairement à
  // compileMjsCold() (composants .mjs), aucune métadonnée n'est poussée dans `this.pending*`
  // pour un module autonome (pas de tagRefs/componentDeps/varData/layoutCss) : rien à
  // distinguer entre 1er passage et recompilation périmée, pas de paramètre `silent`.
  // --------------------------------------------------------------------------
  private async compileScriptModuleCold(filePath: string, ext: ModuleExt, baseName: string, importedModules: string[], src: string): Promise<string> {
    this.diskCounts.cold++
    // ce que sa partie pure lit de l'état du Bundler part dans le message (cf. scriptModuleWork), son résultat et ses effets reviennent
    // ici. Sous le seuil (`inlineTranspile`), elle tourne ici même, ses effets au moment où ils se produisent ; au-dessus, dans le premier ouvrier
    // du pool (cf. MODULE_WORKERS) : Civet et les analyses du module quittent le fil principal (cf. scriptModuleApply)
    // sous `mjs build` et `mjs check` (`inlineScriptModules`), ici même aussi : par le premier ouvrier, le pic de mémoire d'une grosse
    // construction montait de 7 à 12 % (grosse application, à froid et sous `--cache=verify` : +0,3 à +0,6 Go) ; `mjs dev` garde le premier ouvrier
    const msg: ScriptModuleMsg = { type: 'script-module', id: 0, moduleName: basename(filePath), filePath, ext, src, sourceDir: this.sourceDir, sigil: this.sigil, classes: this.classes, typeDefs: this.typeDefs, typesText: !this.isProd() || (this.typesReport === undefined ? false : 'names'), members: isClassFile(filePath) ? this.classLayouts.get(resolve(filePath))?.members ?? [] : undefined, lint: this.lint, reffetsAll: this.reffetsAll, lang: getMessagesLang() }
    const { js, ajaxInText, ajaxUsed, nodeClass, fileAnims, fileDefinedAnims } = this.inlineTranspile || this.inlineScriptModules
      ? await this.scriptModuleWork(msg, { print: line => printDiagnostic(line, this.colorsEnabled), nodeClass: text => this.writeNodeClass(filePath, text) })
      : this.scriptModuleApply(filePath, await (await this.ensureWorkerPool()).submit<ScriptModuleDone>(msg, MODULE_WORKERS))
    for (const a of fileAnims) this.usedAnimations.add(a)
    for (const a of fileDefinedAnims) this.definedAnimations.add(a)
    // ORDRE CRITIQUE (bug trouvé en écrivant les tests de la levée limite 1) :
    // `resolveMagicAssets` DOIT tourner AVANT `autoImportMu`. Un `@import`
    // résolu ci-dessus injecte encore un placeholder LITTÉRAL
    // `"µasset('chemin')"` à ce stade (non résolu) — sa détection naïve
    // `code.includes('µ')` matchait ce placeholder (le caractère µ du MOT
    // "µasset", rien à voir avec le rune `µ` réel) et injectait un faux
    // `import { µ } from '<core>'` MÊME dans un module qui n'utilise jamais
    // µ → `mjs_core.js` chargé hors navigateur (Node/SSR) plante
    // (`CSSStyleSheet is not defined`, API DOM absente). Résoudre D'ABORD les
    // µasset() fait disparaître le placeholder ; `autoImportMu` ne voit alors
    // plus que les VRAIS usages de `µ` dans le code utilisateur.
    const assetSources = new Set<string>()
    const patternDirs  = new Set<string>()
    const resolved     = this.lazyModuleImports(await this.resolveMagicAssets(js, assetSources, src, patternDirs))
    this.notePatternDeps(filePath, new Set([...assetSources, ...patternDirs]))
    const withImport = this.autoImportMu(resolved)
    // signaux compilés : aucun TranspileData ici (module autonome, jamais de
    // `<style name>`) — `layout_variant` retombe sur le seul texte compilé (cf.
    // scanCompiledFeatures). Sur `withImport`, AVANT minify (mêmes raisons que
    // compileMjsCold : le minifieur mangle les symboles `_mjs_*`/`_upd*`).
    const features = [...scanCompiledFeatures(withImport)]
    // les collections que nomme ce module (cf. scanCollections), comme pour un composant
    features.push(...scanCollections(withImport))
    // un accès à µ que le relevé ne sait pas résoudre : situé dans la source, comme pour un composant
    if (features.includes(OPAQUE_MU)) features.push(opaqueMuSignal(relative(this.projectDir, filePath), opaqueMuSourceLine(src)))
    if (features.includes(OPAQUE_AJAX)) features.push(opaqueAjaxSignal(relative(this.projectDir, filePath), opaqueAjaxSourceLine(src)))
    for (const f of features) this.pendingFeatures.add(f)
    // symboles du CONTRAT — jumeau de compileMjsCold (cf. core-contract.ts).
    const coreCalls = [...collectCoreCalls(withImport)]
    for (const c of coreCalls) this.pendingCoreCalls.add(c)
    // `deps` sur le code NON MINIFIÉ (cf. bandeau jumeau de compileMjsCold : un repère est
    // un chemin littéral, jamais touché par le mangling) — pas besoin d'attendre la
    // minification différée plus bas.
    const deps = this.extractPlaceholderDeps(withImport)
    // Fermeture TRANSITIVE calculée seulement ici (cache MISS/périmé confirmé, cf. le
    // commentaire en tête de méthode) — pas plus tôt, pour ne jamais relire
    // inutilement les dépendances sur un cache hit qui retourne avant ce point.
    const absentNeighbors: MissingNeighbor[] = []
    const transitiveImportedModules = this.collectTransitiveImportClosure(importedModules, absentNeighbors)
    // ce que le module cite par `µasset(…)` entre dans ses dépendances comme pour un composant (cf. trackedDeps de
    // _compileMjsInner) : un fichier cité qui change le recompile, et le cache qui le resert sait quels fichiers publiés
    // garder au précache (cf. keepCachedAssets) ; un .js cité entraîne ses voisins, qui n'ont pas tous à exister
    const jsAssetDeps = this.collectTransitiveImportClosure([...assetSources].filter(p => MODULE_OR_JS_RE.test(p)), absentNeighbors)
    const trackedDeps = [...new Set([...transitiveImportedModules, ...assetSources, ...jsAssetDeps])]
    // les minuteries et les reffets d'un fichier `.js` qu'il importe (cf. jsSignals), comme pour un composant
    for (const f of this.jsSignals(trackedDeps)) if (!features.includes(f)) { features.push(f); this.pendingFeatures.add(f) }
    // un voisin absent d'un .js cité : le build réussit, mais le dit, avec le module et le chemin — repris du cache à chaque tour ;
    // de même un `µajax` réécrit dans un texte
    const neighborWarnings = [...ajaxInText, ...this.missingNeighborWarnings(absentNeighbors)]
    this.pendingModuleWarnings.set(filePath, neighborWarnings.map(w => t('bundler.index.error-file-detail', { file: filePath, detail: w })))
    // un module qui cite une règle nommée (`type:` d'un appel µajax) dépend des fichiers *.types.mjs, comme un composant : une règle
    // changée le recompile (`mjs dev`, rechargement à chaud)
    const typesDeps = ajaxUsed ? [...this.typesFiles] : []
    // … et le watcher le sait : le module devient un parent de ce qu'il importe et des *.types.mjs (reverse-map, comme un
    // composant), pour qu'un changement recompile aussi, de proche en proche, les composants qui l'importent
    // une classe globale tient ses propres inscriptions (fichiers qui la citent) : elle n'est pas réinscrite ici
    if (!isClassFile(filePath)) this.updatePartialDependents(filePath, [...trackedDeps, ...typesDeps])
    // même sel qu'avant, mais SANS coreHashedPath (retiré du hash lui-même).
    const hash = this.hashWithDeps(src, [...trackedDeps, ...typesDeps])
    // noms portés par nom sur une instance : un module peut écrire sur un composant (cf.
    // compileMjsCold, même relevé sur le code NON MINIFIÉ)
    const reservedNames = this.shouldMinify() ? collectInstanceNames(withImport) : []
    // Minification DIFFÉRÉE (cf. bandeau de `pendingMinifyTasks` sur compileMjsCold, même
    // raisonnement — mangleCache PARTAGÉ, noms créés dans l'ordre trié par stem).
    this.pendingMinifyTasks.push({
      stem: baseName,
      file: filePath,
      names: reservedNames,
      uses: this.mangleTrailOn() ? mangledProps(withImport) : undefined,
      props: this.shouldMinify() ? propertyNames(withImport) : undefined,
      minify: async names => {
        return minifyJs(this.isProd() ? stripMsgFallbacks(withImport) : withImport, {
          force: this.shouldMinify(),
          filename: basename(filePath),
          sourceMap: this.shouldEmitSourceMap(),
          mangleCache: names ?? this.mangleCache,
          logLevel: this.prodLogLevel(),
          dev: !this.isProd(),
        })
      },
      finish: minified => {
        // PLUS de writeHashed()/this.cache.set() ICI (cf. compileMjsCold, même
        // raisonnement) : l'unité part en attente d'émission topologique.
        this.pendingUnits.set(baseName, {
          kind: 'cold',
          file: filePath,
          stem: baseName,
          ext: '.js',
          code: minified.code,
          map: minified.map,
          deps,
          features,
          cacheFields: {
            hash,
            usedAnimations: fileAnims,
            definedAnimations: fileDefinedAnims,
            importedModules: trackedDeps,
            typesDeps,
            sectionWarnings: neighborWarnings,
            reservedNames,
            coreCalls,
            mangleGen: this.mangleGeneration,
            ...(nodeClass === null ? {} : { nodeClass: contentDigest(nodeClass) }),
          },
        })
      },
    })
    return this.placeholderPath(baseName, '.js')
  }

  // un module compilé hors de son Bundler (dans un ouvrier, ou par le repli de la réserve) : sur un hôte sans état, qui ne porte que le
  // dossier des sources, seul lu par les vérifications des bibliothèques ; ses effets gardés dans l'ordre, rendus avec son résultat ou
  // son refus (cf. scriptModuleApply) ; privé : seul transpileFromMsg (transpile-msg.ts) l'appelle, par Bundler['scriptModuleFromMsg']
  private static async scriptModuleFromMsg(msg: ScriptModuleMsg): Promise<ScriptModuleDone> {
    const host = Object.create(Bundler.prototype) as Bundler
    host.sourceDir = msg.sourceDir
    const done: ScriptModuleDone = { printed: [], nodeClass: null }
    try {
      done.work = await withState(() => host.scriptModuleWork(msg, { print: line => { done.printed.push(line) }, nodeClass: text => { done.nodeClass = text } }))
    }
    catch (e) {
      done.error = e instanceof Error ? { message: e.message, stack: e.stack } : { value: e }
    }
    return done
  }

  // la partie pure faite dans un ouvrier (cf. scriptModuleFromMsg) : ses lignes, puis la sortie pour Node d'une classe, puis son refus,
  // dans l'ordre où le fil principal les produit ; pendant l'étape des modules de compile(), les lignes attendent les modules d'avant
  // (cf. inFileOrder), avant elle le début de cette étape (cf. printHeldLines) — jamais l'ordre où les ouvriers finissent
  private scriptModuleApply(filePath: string, done: ScriptModuleDone): ScriptModuleWork {
    const run  = this.buildRunStorage.getStore()
    const key  = resolve(filePath)
    const held = run?.moduleLines?.get(key) ?? (run ? run.heldLines.get(key) ?? run.heldLines.set(key, []).get(key) : undefined)
    for (const line of done.printed) {
      if (held) held.push(line)
      else printDiagnostic(line, this.colorsEnabled)
    }
    if (done.nodeClass !== null) this.writeNodeClass(filePath, done.nodeClass)
    if (done.error) {
      if ('value' in done.error) throw done.error.value
      throw Object.assign(new Error(done.error.message), done.error.stack === undefined ? {} : { stack: done.error.stack })
    }
    return done.work!
  }

  // module côté serveur d'une classe : écrit sous `node/`, noté au registre des sorties (cf. noteNodeClass)
  private writeNodeClass(file: string, nodeClass: string): void {
    mkdirSync(join(this.outputDir, 'node'), { recursive: true })
    writeFileSync(this.nodeClassPath(file), nodeClass)
    outputs.DeliveredFiles.note(this.outputDir, this.nodeClassPath(file))
    this.noteNodeClass(file)
  }

  // lignes des modules compilés par les ouvriers hors de l'étape des modules, à la demande d'un composant (cf. scriptModuleApply) :
  // écrites par ordre des chemins, le même d'une construction à l'autre, puis oubliées ; au début de l'étape des modules, et à la fin
  // de compile() pour celles d'une construction arrêtée avant ou d'un module compilé après
  private printHeldLines(run: BuildRun | undefined): void {
    if (!run) return
    for (const file of [...run.heldLines.keys()].sort()) for (const line of run.heldLines.get(file)!) printDiagnostic(line, this.colorsEnabled)
    run.heldLines.clear()
  }

  // étape des modules de compile(), par les ouvriers : les lignes d'un module, gardées (cf. scriptModuleApply), s'écrivent quand les
  // modules d'avant dans la liste ont fini, dans l'ordre des fichiers, quel que soit l'ordre où les ouvriers finissent ; rend ce
  // qu'appelle chaque module fini. Sans ouvriers, hors d'une construction ou sans module : rien, chaque ligne s'écrit à son moment
  private inFileOrder(files: string[]): ((file: string) => void) | null {
    const run = this.inlineTranspile || files.length === 0 ? undefined : this.buildRunStorage.getStore()
    if (!run) return null
    const held  = new Map(files.map(f => [resolve(f), [] as string[]]))
    const ended = new Set<string>()
    let next    = 0
    run.moduleLines = held
    return file => {
      ended.add(resolve(file))
      for (; next < files.length && ended.has(resolve(files[next])); next++) for (const line of held.get(resolve(files[next]))!) printDiagnostic(line, this.colorsEnabled)
      if (next === files.length) run.moduleLines = undefined
    }
  }

  // --------------------------------------------------------------------------
  // autoImportMu() : si le code source utilise µ (mais ne l'importe pas déjà),
  // préfixe `import { µ } from '<core hashed path>';`. Utilisé pour tous les
  // modules ES qui pourraient référencer µ : mjs_anims, mjs_styles, .coffee,
  // composants .mjs, etc.
  //
  // Détection conservative : `\bµ` matche la lettre µ comme identifiant.
  // Idempotent : si l'import existe déjà, no-op.
  // --------------------------------------------------------------------------
  private autoImportMu(code: string): string {
    // µ (U+00B5) n'est pas un word-char en regex JS, on évite \b
    if (!code.includes('µ')) return code
    // Déjà importé ?
    if (/import\s+\{[^}]*µ[^}]*\}\s+from\s+/m.test(code)) return code
    // la garde `if (!this.coreHashedPath) return code` a disparu : elle rendait un
    // module qui utilise µ SANS import, silencieusement cassé. En phase A, le cœur est
    // encore inconnu → REPÈRE, résolu en phase C (cf. compile()).
    return `import { µ } from '${this.coreHashedPath || this.placeholderPath('mjs_core', '.js')}';\n${code}`
  }

  // --------------------------------------------------------------------------
  // --------------------------------------------------------------------------
  // compileThemeFiles() : les `*.theme.mjs` → une feuille de document unique.
  //
  // Un thème est un paquet de variables, pas un composant : rien à enregistrer comme
  // custom element, rien à hacher, rien à charger à la demande. Le CSS agrégé part dans
  // le manifeste (`µ._themeCss`) et la liste des noms avec lui (`µ._themes`) — c'est
  // elle qui autorise la rune `µtheme` à accepter autre chose que clair/sombre.
  // Une erreur ici FAIT ÉCHOUER le build : un thème qui ne compile pas donnerait une
  // page sans couleurs, exactement le genre de panne qu'on découvre en regardant.
  // --------------------------------------------------------------------------
  compileThemeFiles(files: string[]): void {
    // tout se compile avant la moindre affectation : un thème fautif laisse en place ceux du dernier tour réussi, que `mjs dev`
    // publie toujours — jamais un manifeste sans aucun thème
    const compiles = files.map(f => compileThemeFile(readFileSync(f, 'utf-8'), f, { varPrefix: this.varPrefix, defaultTheme: this.defaultTheme, responsiveFontSize: this.fontSizeSettings }))
    this.themeCss       = compiles.length === 0 ? '' : assembleThemes(compiles, this.defaultTheme)
    this.themeNames     = compiles.map(th => th.name)
    this.themeFontSizes = compiles.flatMap(th => th.sizes ?? [])
    // registre des variables de thème — CompiledTheme.vars/.read étaient jetés ici : c'est
    // TOUT ce qu'il manquait pour que computeVarRegistry() sache ce qu'un fichier de
    // thème déclare et lit (jumeau exact de ce que le transpiler remonte déjà par composant).
    this.themeVarData = compiles.map((th, i) => ({ file: files[i], name: th.name, css: th.css, vars: th.vars, read: th.read }))
  }

  // compileTypesFiles() : les `*.types.mjs` → la table des règles nommées de l'appli, transmise à
  // chaque transpilation (un composant qui en cite une l'embarque, résolue — rien au runtime).
  // Une erreur ici FAIT ÉCHOUER le build, comme un thème (un nom en double, une règle inconnue).
  // --------------------------------------------------------------------------
  compileTypesFiles(files: string[]): void {
    this.typesFiles = [...files].sort()
    this.typeDefs   = files.length === 0 ? {} : collectTypeDefs(this.typesFiles, f => readFileSync(f, 'utf-8'))
  }

  // compileClassFiles() : les `Nom.class.mjs` → le registre des classes globales (nom → chemin), transmis à chaque transpilation (une
  // source qui cite `µNom` l'importe). Une erreur ici fait échouer le build (nom du framework, nom en double, fichier mal formé,
  // citations en boucle). Le registre change (classe ajoutée, retirée) : le cache tombe, une source qui la citait déjà se refait
  // --------------------------------------------------------------------------
  compileClassFiles(files: string[]): void {
    this.classes    = {}
    this.classFiles = []
    const classes   = files.length === 0 ? {} : collectClasses(files, this.sourceDir, f => readFileSync(f, 'utf-8'))
    const sig       = JSON.stringify(classes)
    this.classes    = classes
    this.classFiles = [...files].sort()
    if (sig !== this.classesSig && this.classesSig !== '') this.cache.clear()
    this.classesSig = sig
  }

  // readScriptModule() : le source d'un module autonome ; celui d'une classe globale, lu par l'arbre de Civet (cf. classLayout : un `@`
  // ou une seconde classe y sont refusés, ses champs deviennent `static`), reçoit à sa fin son enregistrement sur `µ` et son export
  // par défaut ; ses membres sont gardés pour sa compilation, qui suit
  private async readScriptModule(file: string): Promise<string> {
    const src = readFileSync(file, 'utf-8')
    if (!isClassFile(file)) return src
    const name   = classNameOf(file)
    const layout = await classLayout(src, name, relative(this.sourceDir, file))
    this.classLayouts.set(resolve(file), layout)
    return `${layout.source.replace(/\s*$/, '')}\n\nµ.${name} = ${name}\nexport default ${name}\n`
  }

  private nodeClassPath(file: string): string {
    return join(this.outputDir, 'node', `${classNameOf(file)}.js`)
  }

  // module côté serveur d'une classe écrit, remis du cache ou gardé tel quel par ce compile() : noté au registre des sorties (clé
  // `nodeClasses`, cf. outputs.serializeOutputsRegistry) ; la purge retire celui d'une classe qui a quitté les sources
  private noteNodeClass(file: string): void {
    this.nodeClassesWritten.add(`${classNameOf(file)}.js`)
  }

  // module côté serveur d'une classe gardé sous `files/` du cache sur disque : son nom porte l'empreinte de son contenu (le nom de sa
  // sortie est fixe, et `files/` sert toutes les clés gardées)
  private keptNodeClassName(file: string, digest: string): string {
    return `node/${classNameOf(file)}.${digest}.js`
  }

  // classe reprise : son module côté serveur est dans le dossier de sortie (reprise dans ce processus), ou, reprise du cache sur disque
  // (gen -1), gardé sous `files/` à l'empreinte de sa dernière compilation, que restoreOwned remet en place — le fichier en place peut
  // venir d'une autre version de la classe (construite ailleurs) ; une entrée sans empreinte se recompile
  private nodeClassServable(file: string, cached: CacheEntry): boolean {
    if (cached.gen !== -1) return existsSync(this.nodeClassPath(file))
    return cached.nodeClass !== undefined && this.diskCacheDir !== '' && existsSync(join(this.diskCacheDir, 'files', this.keptNodeClassName(file, cached.nodeClass)))
  }

  // withClassImports() : la source d'un composant suivie des imports de classes que le transpileur lui posera (cf. classesCitedBy) —
  // la pré-résolution des µasset les voit comme ceux des `@import`
  private withClassImports(src: string): string {
    const imports = classesCitedBy(src, this.classes).map(name => classImport(this.classes[name]))
    return imports.length === 0 ? src : `${src}\n${imports.join('\n')}`
  }

  // compileEffectsFiles() : les `*.effects.mjs` → les effets de l'appli, transmis à chaque
  // transpilation (un effet réglé s'y résout, un effet CSS part avec le composant qui le pose).
  // Une erreur ici fait échouer le build (un nom en double, un effet réglé qui n'existe pas).
  // --------------------------------------------------------------------------
  // Une faute n'arrête pas la lecture : un nom défini deux fois (la première définition reste), une déclaration illisible (sautée), un effet qui ne
  // se résout pas (absent) — chaque faute est rendue (erreur du build), les alias valides du même fichier et des autres restent connus : les
  // composants qui les posent ne butent pas, en cascade, sur un alias qui n'existerait plus.
  compileEffectsFiles(files: string[], warnings: string[] = []): Error[] {
    this.effectsFiles = [...files].sort()
    const faults: Error[] = []
    // les alias que ModularJS livre sont là même sans fichier d'effets
    this.effectDefs   = collectEffectDefs(this.effectsFiles, f => readFileSync(f, 'utf-8'), message => this.lintPush(warnings, 'collision', message), faults)
    return faults
  }

  // tableAliases() : un alias d'effet (`*titre`, `*filter.frosted_glass`) utilisé au moins ALIAS_TABLE_MIN_USES fois dans l'appli est
  // écrit UNE fois, dans une table du cœur de l'appli (cf. bundleRuntime) ; chaque usage y renvoie par son rang
  // (ProjectEffect.table). En dessous, chaque usage garde ses réglages écrits en clair. Les usages se comptent dans les
  // sources des composants (lecture mémoïsée par fichier), avant toute transpilation.
  // --------------------------------------------------------------------------
  private tableAliases(mjsFiles: string[]): void {
    this.aliasTable = []
    const names = Object.entries(this.effectDefs).filter(([, d]) => d.base && d.fixed).map(([n]) => n)
    if (names.length === 0) return
    const counts: Record<string, number> = Object.create(null)
    for (const f of mjsFiles) {
      const seen = this.scanSource('effect-uses', f, {} as Record<string, number>, countEffectUses)
      for (const n of names) if (seen[n]) counts[n] = (counts[n] ?? 0) + seen[n]
    }
    this.aliasTable = names.filter(n => counts[n] >= ALIAS_TABLE_MIN_USES).sort()
    this.aliasTable.forEach((n, i) => { this.effectDefs[n] = { ...this.effectDefs[n], table: i } })
  }

  // aliasSource() : la table des alias d'effets utilisés plusieurs fois, et sa fonction de lecture — `µ._mjs_alias(rang)` rend
  // un objet neuf (jamais celui de la table : un effet peut écrire dans ses réglages), `µ._mjs_alias(rang, { réglage: valeur })`
  // y fusionne les réglages changés à l'usage. Seuls les rangs que les poses compilées renvoient (`used`, cf. fxAliasSignal) sont
  // écrits : un alias dont tous les usages tiennent un réglage par une variable reste en clair partout et n'entre pas dans le
  // cœur (rendu vide quand aucun rang n'est renvoyé) ; un rang que personne ne renvoie, avant le dernier, vaut 0
  private aliasSource(used: ReadonlySet<string>): string {
    const returned = this.aliasTable.map((n, i) => used.has(fxAliasSignal(i)))
    const last     = returned.lastIndexOf(true)
    if (last < 0) return ''
    const lines = this.aliasTable.slice(0, last + 1).map((n, i) => returned[i] ? JSON.stringify(this.effectDefs[n].fixed) : '0')
    return `// === alias d'effets (table de l'appli) ===\nµ._mjs_alias = (function() {\n  var al = [\n    ${lines.join(',\n    ')}\n  ];\n  return function(i, c) {\n    var o = {};\n    for (var k in al[i]) o[k] = al[i][k];\n    for (var j in c) o[j] = c[j];\n    return o;\n  };\n})();`
  }

  // resolveEffectsImages() : les chemins d'images que les effets réglés des fichiers `*.effects.mjs` fixent
  // (`*fond = *behind('photo.jpg')`) sont résolus comme ceux d'un gabarit : l'effet réglé porte ensuite l'adresse publiée
  // (ou ce que rend µimage), et les fichiers sont des dépendances du composant qui le pose. Un fichier absent fait
  // échouer le build en nommant l'effet, son fichier et sa ligne.
  // --------------------------------------------------------------------------
  async resolveEffectsImages(): Promise<void> {
    this.effectImageSources = []
    for (const [name, def] of Object.entries(this.effectDefs)) {
      const found = def.base && def.fixed ? fixedImages(def.base, def.fixed) : []
      if (found.length === 0) continue
      const fixed: Record<string, any> = { ...def.fixed }
      for (const { key, index, path, plain } of found) {
        const absent = () => new Error(t('bundler.index.image-effect-file-not-found', { effect: name, setting: key, path, file: basename(def.file), line: def.line, dirs: this.searchedDirs(path) }))
        let value: any
        if (plain) {
          value = await this.resolveOneAsset(path)
          if (value.startsWith('/MISSING_MJS_ASSET')) throw absent()
        }
        else {
          const resolved = await this.resolveOneImage(path)
          if (String(resolved.src).startsWith('/MISSING_MJS_ASSET')) throw absent()
          value = index < 0 ? imageValue(JSON.stringify(resolved)) : JSON.stringify(resolved)
        }
        if (index < 0) fixed[key] = value
        else fixed[key] = Object.assign([...fixed[key]], { [index]: value })
        this.effectImageSources.push(this.assetDep(path))
      }
      this.effectDefs[name] = { ...def, fixed }
    }
  }

  // checkStoreTypes() : deux composants qui donnent deux règles différentes au même store — une
  // erreur par store, qui cite les deux règles et leurs fichiers. Les textes se comparent tels quels : l'ordre des
  // alternatives d'un choix (`int | string`, `string | int`) change la valeur retenue (la première règle qui sait convertir
  // l'emporte), seuls une liste de valeurs littérales et les champs d'un objet, triés dans le texte, n'ont pas d'ordre
  // --------------------------------------------------------------------------
  private checkStoreTypes(errors: Error[]): void {
    const seen     = new Map<string, { text: string; file: string }>()
    const reported = new Set<string>()
    const rel      = (f: string) => relative(this.sourceDir, f) || f
    for (const e of [...this.pendingStoreTypes].sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0)) {
      const prev = seen.get(e.store)
      if (!prev) { seen.set(e.store, e); continue }
      if (prev.text === e.text || reported.has(e.store)) continue
      reported.add(e.store)
      errors.push(new Error(t('bundler.types-store-conflict', { store: e.store, rule1: storeRuleShown(prev.text), file1: rel(prev.file), rule2: storeRuleShown(e.text), file2: rel(e.file) })))
    }
  }

  // resolveCssAssets() : remplace chaque `µasset('x')` d'une feuille partagée (stylesheetsDir) par l'adresse du fichier, avant la
  // compilation SASS — sourceDir d'abord, puis les dossiers de assetDirs, empreinte et copie comme partout. Le texte est du CSS, pas du
  // JavaScript : aucune lecture lexicale (un `#` ou une apostrophe ne cache pas l'appel), seule la forme de l'appel compte. Un fichier
  // introuvable arrête la construction, en nommant les dossiers fouillés ; une feuille sans appel sort telle qu'elle est entrée.
  private async resolveCssAssets(css: string): Promise<string> {
    const matches = [...css.matchAll(ASSET_RE)]
    if (matches.length === 0) return css
    const webPaths = new Map<string, string>()
    await Promise.all([...new Set(matches.map(m => m[4]))].map(async (logicalPath) => { webPaths.set(logicalPath, await this.resolveOneAsset(logicalPath)) }))
    let out    = ''
    let cursor = 0
    for (const m of matches) {
      const [outerQuote, bs, innerQuote, logicalPath] = [m[1], m[2], m[3], m[4]]
      const webPath = webPaths.get(logicalPath)!
      if (webPath.startsWith('/MISSING_MJS_ASSET:')) throw this.missingAssetError(logicalPath)
      out    += css.slice(cursor, m.index) + (outerQuote ? `${outerQuote}${webPath}${outerQuote}` : `${bs}${innerQuote}${webPath}${bs}${innerQuote}`)
      cursor  = m.index! + m[0].length
    }
    return out + css.slice(cursor)
  }

  // --------------------------------------------------------------------------
  // feuilles de style (partagées, découpées, à la demande) : le travail vit dans styles.ts ; chaque méthode garde son nom et sa
  // signature et passe l'instance à la fonction du même nom
  // --------------------------------------------------------------------------
  bundleSharedStyles(): Promise<{ count: number; warnings: string[] }> {
    return styles.bundleSharedStyles(this)
  }

  // compileSharedSheet() : une feuille partagée compilée (SASS) — reprise du tour précédent quand son texte, adresses µasset
  // résolues comprises, n'a pas bougé : chaque sauvegarde d'un composant recompilait sinon toutes les feuilles. Pur : sass n'y
  // résout aucun fichier voisin (compileString sans chemin de chargement), la sortie ne dépend que du texte et de la syntaxe
  private sharedSheetMemo: Map<string, { ext: string, src: string, css: string, sizes: string[] }> = new Map()

  private compileSharedSheet(path: string, src: string, ext: 'sass' | 'scss' | 'css'): Promise<string> {
    return styles.compileSharedSheet(this, path, src, ext)
  }

  private trackSharedCssDiff(newSharedCss: Map<string, string>, newRootCss: string | undefined): void {
    styles.trackSharedCssDiff(this, newSharedCss, newRootCss)
  }

  emitSplitStyles(): Promise<{ warnings: string[] }> {
    return styles.emitSplitStyles(this)
  }

  finalizeSplitStyles(): { count: number; warnings: string[] } {
    return styles.finalizeSplitStyles(this)
  }

  emitLazyStyles(): Promise<{ warnings: string[] }> {
    return styles.emitLazyStyles(this)
  }

  finalizeLazyStyles(): { count: number; warnings: string[] } {
    return styles.finalizeLazyStyles(this)
  }

  private prependSplitCssImports(code: string, sharedCssNames: string[]): string {
    return styles.prependSplitCssImports(this, code, sharedCssNames)
  }

  // --------------------------------------------------------------------------
  // Effets à la demande — en construction découpée (`js: 'split'`), le code de chaque effet écrit
  // dans le projet part dans son propre fichier (`mjs_fx_<nom>-<empreinte>.js`), importé par les
  // composants qui le posent : il arrive avec eux (préchargé avec les composants de la page, ou avec
  // un composant chargé plus tard), jamais dans le cœur de toutes les pages. Le moteur (mjs_fx.ts)
  // reste au cœur ; un effet nommé pendant l'exécution (`fx: $effet`) est importé par lui, à la
  // demande (µ.paths). Fichier unique : rien à découper, tout reste au cœur.
  // --------------------------------------------------------------------------
  // un effet dont le code part dans son propre fichier (cf. FX_CHUNK_KEYS) — sauf demandé au cœur
  // (`runtime: ['fx_neon']`) ; *flash reste au cœur de développement, où le panneau s'en sert
  private fxChunked(key: string): boolean {
    if (this.jsMode !== 'split' || !FX_CHUNK_KEYS.has(key)) return false
    if (key === 'fx_flash' && !this.isProd()) return false
    // l'indicateur de chargement demandé par la configuration sert tous les modules traduits : il reste au cœur, prêt avant le premier module
    if (key === 'fx_loader' && this.i18nPlaceholder()?.mode === '*loader') return false
    return !(Array.isArray(this.runtime) && this.runtime.includes(key))
  }

  // le texte d'un fichier runtime tel qu'il part dans le build : en production, les sections marquées de l'effet que les pages de l'appli
  // ne demandent pas en sont ôtées (cf. fx-sections.ts ; tout est gardé quand le projet demande l'effet au cœur, `runtime: ['fx_nom']`) ;
  // un fichier sans marque passe tel quel. En développement le fichier part en entier (les marques seules sont ôtées) : le panneau
  // d'inspection allume n'importe quel réglage d'un effet posé, écrit ou non par les pages — le tri n'est que pour le poids de la production
  private effectSource(file: string, src: string, used: ReadonlySet<string>): string {
    const text = this.sortedEffect(file, src, used)
    return file === HOLOGRAM_FILE ? this.deliverHologramImages(text) : text
  }

  // le fichier d'un effet réduit (ou non) aux sections que les pages demandent, sans rien écrire ni publier : le texte dont on lit aussi les outils appelés
  private sortedEffect(file: string, src: string, used: ReadonlySet<string>): string {
    const forced = !this.isProd() || (Array.isArray(this.runtime) && this.runtime.includes(file.replace(/^mjs_|\.ts$/g, '')))
    return selectFxSections(file, src, used, forced, FX_CLIENTS[file])
  }

  // ce fichier d'effet, tel qu'il part dans ce build (cf. sortedEffect), appelle-t-il cette fonction du cœur (`µ.<nom>(`) ? Un fichier illisible : oui (le build
  // s'arrêtera sur ce fichier absent, plus loin)
  private effectCalls(file: string, used: ReadonlySet<string>, name: string): boolean {
    let src: string
    try {
      src = readFileSync(join(this.runtimeDir, file), 'utf-8')
    }
    catch {
      return true
    }
    return this.sortedEffect(file, src, used).includes('µ.' + name + '(')
  }

  // les outils du cœur que le code de ces effets appelle, tel qu'il part dans ce build (cf. sortedEffect) : en production, un outil que seules les sections
  // non demandées appellent n'est pas dans la liste. Un fichier illisible compte pour la liste de la table (le build s'arrêtera sur ce fichier absent, plus loin)
  private fxToolsCalledBy(keys: readonly string[], used: ReadonlySet<string>): Set<string> {
    const out = new Set<string>()
    for (const key of keys) {
      const file = 'mjs_' + key + '.ts'
      let src: string | undefined
      try {
        src = readFileSync(join(this.runtimeDir, file), 'utf-8')
      }
      catch {
        src = undefined
      }
      for (const tool of src === undefined ? fxToolsWanted(k => k === key) : fxToolsCalled(this.sortedEffect(file, src, used))) out.add(tool)
    }
    return out
  }

  // GARDE DES OUTILS DES EFFETS : chaque outil (mjs_fx_tool<nom>.ts) qu'un module d'effet, ou un autre outil, appelle doit être dans le cœur assemblé.
  // Même principe que la garde du contrat du cœur (core-contract.ts) : les outils sont déduits du code des effets (resolveRuntimeFiles) ; on ne
  // surveille pas la déduction, on regarde le RÉSULTAT et on refuse de finir un build dont un appel n'aurait plus son outil (« is not a function » à la
  // première pose de l'effet, build vert). Sans bundleRuntime() avant lui (`fxToolsEmbarked` vide), rien à mesurer
  private assertFxTools(modules: ReadonlyArray<readonly [string, string]>): void {
    if (this.fxToolsEmbarked === null) return
    const absents = fxToolsMissing(modules, this.fxToolsEmbarked)
    if (absents.length > 0) throw new Error(t('bundler.index.tool-effect-missing', { list: absents.map(a => a.tool + ' (' + a.files.join(', ') + ')').join(', ') }))
  }

  // les images des motifs de *hologram copiées dans la sortie, sous empreinte comme les autres assets, et leur adresse écrite dans le
  // fichier de l'effet. En production : celles que le fichier, réduit aux styles écrits, lit (aucun style de carte, aucune image).
  // En développement : toutes, le fichier de l'effet y étant envoyé en entier, quel que soit le tri qu'on lui applique
  private deliverHologramImages(text: string): string {
    const available  = existsSync(this.hologramImagesDir) ? readdirSync(this.hologramImagesDir).filter(f => /\.(?:png|webp|jpg)$/.test(f)).sort() : []
    const patterns = this.isProd() ? hologramMotifsOf(text) : HOLOGRAM_MOTIFS
    const urls: Record<string, string> = {}
    for (const pattern of patterns) {
      const file = available.find(f => f.slice(0, f.lastIndexOf('.')) === pattern)
      if (file === undefined) throw new Error(t('bundler.hologram-patterns.image-not-found', { pattern: pattern, dir: this.hologramImagesDir }))
      urls[pattern] = this.publishFrameworkAsset(join(this.hologramImagesDir, file), 'mjs_hologram_' + pattern)
    }
    return injectHologramImages(text, urls)
  }

  // un fichier du paquet (et non de l'appli) copié tel quel dans la sortie, sous empreinte : rend son adresse publique
  private publishFrameworkAsset(source: string, baseName: string): string {
    const bytes    = readFileSync(source)
    const ext      = extname(source)
    const filename = this.hashedName(baseName, ext, bytes)
    this.cleanupOldHashes(baseName, ext, [filename])
    this.writeFileAtomic(join(this.outputDir, filename), bytes)
    this.emittedThisCompile.add(filename)
    this.frameworkAssets.set(filename, bytes.length)
    this.notePublished(source, filename)
    return `${this.urlPrefix}/${filename}`
  }

  // les fichiers d'effets d'une unité, d'après ses signaux compilés : `mjs_fx_<nom>`, triés
  private fxChunkKeys(features: Iterable<string>): string[] {
    return [...features].filter(f => this.fxChunked(f)).sort().map(f => 'mjs_' + f)
  }

  /** chemin public d'une clé du manifeste — composant, module, ou fichier d'effet (`mjs_fx_<nom>`) */
  unitPath(name: string): string | undefined {
    return this.groupPaths.get(name) ?? this.manifest[name] ?? this.fxChunkPaths.get(name)
  }

  // compileFxChunks(used) : le fichier de chaque effet écrit (clés `fx_<nom>` de `used`) — il importe
  // le cœur, déjà écrit ; minifié avec le même cache de noms courts que lui, dans un ordre fixe (deux
  // constructions identiques donnent des fichiers identiques)
  private async compileFxChunks(used: ReadonlySet<string>): Promise<number> {
    this.fxChunkPaths = new Map()
    if (this.jsMode !== 'split') return 0
    // un effet choisi par une variable (`*delta(fx: $effet)`) peut nommer tout effet qui se joue une
    // fois, même écrit nulle part : chacun a son fichier, au manifeste, importé seulement s'il est nommé
    const named   = used.has(FX_NAMED) ? FX_NAMEABLE_KEYS : []
    const keys    = [...new Set([...used, ...named])].filter(k => this.fxChunked(k)).sort()
    const missing = keys.filter(k => !existsSync(join(this.runtimeDir, 'mjs_' + k + '.ts')))
    if (missing.length > 0) throw new Error(t('bundler.index.runtime-not-found', { missing: missing.length, total: keys.length, dir: this.runtimeDir, list: missing.map(k => 'mjs_' + k + '.ts').join(', ') }))
    // réglages qui changent le fichier produit : avec le texte de l'effet et l'état du cache de noms courts, la clé du mémo
    const settings = JSON.stringify([this.isProd(), this.shouldMinify(), this.shouldEmitSourceMap(), this.prodLogLevel(), this.journalInCore, [...this.fxToolsEmbarked ?? []].sort()])
    const memos    = new Map<string, { src: string, entry: string, settings: string, names: string, code: string, map?: string, esbuilt?: string }>()
    for (const k of keys) {
      const src    = this.effectSource('mjs_' + k + '.ts', readFileSync(join(this.runtimeDir, 'mjs_' + k + '.ts'), 'utf-8'), used)
      // le texte remis au minifieur, import du cœur compris : un cœur qui change d'empreinte change la clé, jamais un fichier
      // d'effet repris du tour d'avant qui importerait l'ancien cœur, retiré par le ménage
      const entry = this.autoImportMu(this.isProd() ? stripMsgFallbacks(src) : src)
      const names = this.shouldMinify() ? JSON.stringify(this.mangleCache) : ''
      // effet inchangé, mêmes réglages, même cache de noms : contrôle et minification du tour précédent repris tels quels. L'écriture
      // passe toujours par writeHashed (inscription au registre des sorties ; rien d'écrit si le fichier existe)
      let memo = this.fxChunkMemo.get(k)
      if (memo === undefined || memo.src !== src || memo.entry !== entry || memo.settings !== settings || memo.names !== names) {
        this.assertFxTools([['mjs_' + k + '.ts', src]])
        const minified = await minifyJs(entry, {
          force: this.shouldMinify(),
          filename: 'mjs_' + k + '.js',
          sourceMap: this.shouldEmitSourceMap(),
          mangleCache: this.mangleCache,
          logLevel: this.prodLogLevel(),
          dev: !this.isProd(),
          runtimeSource: this.isProd(),
          journal: this.journalInCore,
        })
        // clé prise sur le cache APRÈS minification : c'est l'état que le tour suivant retrouve quand rien n'a bougé
        memo = { src, entry, settings, names: this.shouldMinify() ? JSON.stringify(this.mangleCache) : '', code: minified.code, map: minified.map, esbuilt: esbuiltText(minified) }
      }
      memos.set(k, memo)
      this.fxChunkPaths.set('mjs_' + k, this.writeHashed('mjs_' + k, '.js', memo.code, memo.map, memo.esbuilt))
    }
    this.fxChunkMemo = memos
    return keys.length
  }

  /** mémo de compileFxChunks : par effet, le texte lu, le texte remis au minifieur (import du cœur compris), les réglages, l'état du cache de noms courts et le fichier produit */
  private fxChunkMemo: Map<string, { src: string, entry: string, settings: string, names: string, code: string, map?: string, esbuilt?: string }> = new Map()

  // --------------------------------------------------------------------------
  // compileMessageFiles() : en production, les messages que le framework écrit dans la console du
  // navigateur (groupe `err` de la table, cf. runtime-labels.ts) quittent le manifeste : un fichier
  // JSON par langue, `mjs_err-<langue>-<empreinte>.json`, que le cœur va chercher quand un message doit
  // s'afficher (µ._mjs_txt, mjs_init.ts). Inscrits au registre des sorties (comme tout fichier haché,
  // nettoyés avec les périmés) mais hors de mjs-precache.json : personne ne les télécharge d'avance.
  // Rien en développement, où la table complète reste au manifeste. Quand le cœur n'a plus ses traces (cf. tracesCut),
  // les textes que seules des traces lisent n'y sont plus non plus ; aux niveaux 'error' et 'silent', ceux que seuls des
  // avertissements lisent non plus (les avertissements du runtime partent du code envoyé, cf. WARNING_ONLY_MESSAGES). Les textes
  // que seul un bloc du développement lit (cf. DEV_BLOCK_MESSAGES) n'y sont jamais, à aucun niveau : la production n'emporte pas ces blocs.
  // --------------------------------------------------------------------------
  private async compileMessageFiles(): Promise<number> {
    this.msgFileNames = new Map()
    this.msgLoaderName = ''
    if (!this.isProd()) return 0
    const cut = this.tracesCut()
    for (const lang of RUNTIME_LANGS) {
      const messages = runtimeMessagesFor(lang, this.labelRuntimeFiles)
      const path     = this.writeHashed(`mjs_err-${lang}`, '.json', JSON.stringify(cut ? messagesWithoutTraces(messages, this.prodLogLevel()) : messagesWithoutDevBlocks(messages)))
      this.msgFileNames.set(lang, path.slice(this.urlPrefix.length + 1))
    }
    // le chargeur de ces fichiers (cf. msgLoaderSource), demandé par l'amorce du cœur au premier message écrit : minifié après le
    // cœur, avec son cache de noms courts — il lit les membres du cœur sous leur nom court
    const src = msgLoaderSource(readFileSync(join(this.runtimeDir, 'mjs_init.ts'), 'utf-8'))
    if (src === '') return this.msgFileNames.size
    const minified = await minifyJs(src, {
      force: this.shouldMinify(),
      filename: 'mjs_msg.js',
      sourceMap: this.shouldEmitSourceMap(),
      mangleCache: this.mangleCache,
      logLevel: this.prodLogLevel(),
      dev: false,
      runtimeSource: true,
      journal: this.journalInCore,
    })
    this.msgLoaderName = this.writeHashed('mjs_msg', '.js', minified.code, minified.map, esbuiltText(minified)).slice(this.urlPrefix.length + 1)
    return this.msgFileNames.size + 1
  }

  // --------------------------------------------------------------------------
  // compileCodeProgram() : en production, le programme qui montre les noms du code de <@@code> dans la langue de la page (bloc `<code-names>` de
  // mjs_i18n.ts, retiré du cœur) part dans son propre fichier, `mjs_code-<empreinte>.js`, seulement quand une unité de ce build emploie
  // <@@code> ; le module le demande à la première langue dont le dictionnaire a une table (`µ._codeUrl`, cf. msgUrlsLine). Minifié après le
  // cœur, avec son cache de noms courts (il lit les membres internes des composants sous leur nom court) ; inscrit au registre des sorties,
  // hors de mjs-precache.json. Rien en développement, où le bloc reste au cœur.
  // --------------------------------------------------------------------------
  private async compileCodeProgram(): Promise<number> {
    this.codeProgramName = ''
    const path = join(this.runtimeDir, 'mjs_i18n.ts')
    if (!this.isProd() || ![...this.manifestSources.keys()].some((k) => k === 'core-code' || k.startsWith('core-code--')) || !existsSync(path)) return 0
    const src = codeProgramSource(readFileSync(path, 'utf-8'))
    if (src === '') return 0
    const minified = await minifyJs(src, {
      force: this.shouldMinify(),
      filename: 'mjs_code.js',
      sourceMap: this.shouldEmitSourceMap(),
      mangleCache: this.mangleCache,
      logLevel: this.prodLogLevel(),
      dev: false,
      runtimeSource: true,
      journal: this.journalInCore,
    })
    this.codeProgramName = this.writeHashed('mjs_code', '.js', minified.code, minified.map, esbuiltText(minified)).slice(this.urlPrefix.length + 1)
    return 1
  }

  // tracesCut() : le cœur de ce build n'a plus ses traces — production, minification, et un niveau de console qui
  // coupe `log` (même critère que minifyJs, cf. cutRuntimeTraces)
  private tracesCut(): boolean {
    return this.isProd() && this.shouldMinify() && levelCutsTraces(this.prodLogLevel())
  }

  // manifestLabels() : la table des libellés du manifeste. En production au niveau 'log', les traces du cœur écrivent :
  // leur texte part ici, dans un groupe `err` réduit à ces textes (ceux que le cœur nomme), pour que la première trace
  // sorte en texte sans attendre le fichier de messages, qui reste complet. Publique, comme labelsLang() : le rendu serveur
  // pose cette table (sans les messages de la console) dans sa fenêtre, qui n'évalue pas le manifeste (server/renderToString.ts)
  manifestLabels(): Record<string, any> {
    const labels = runtimeLabelsFor(this.isProd(), this.labelGroups, this.labelCoreModules, this.labelFxEffects, this.labelCoreDropped, this.labelRuntimeFiles) as Record<string, any>
    const keys   = this.traceKeys ?? TRACE_READ_MESSAGES
    if (!this.isProd() || levelCutsTraces(this.prodLogLevel()) || keys.length === 0) return labels
    for (const lang of Object.keys(labels)) labels[lang] = { ...labels[lang], err: traceMessages(runtimeMessagesFor(lang), keys) }
    return labels
  }

  // labelsLang() : la langue de repli des libellés du runtime (`µ._runtimeLabelsLang`) — celle du projet (`i18n.default`),
  // sinon la clé `lang` de mjs.config.json (`getMessagesLang()`, posée par `setMessagesLang`)
  labelsLang(): string {
    return this.i18n?.default ?? getMessagesLang()
  }

  // msgUrlsLine() : la ligne du manifeste qui publie l'adresse de chaque fichier de messages — vide
  // en développement. Fichier JS unique (`js: 'bundle'`) servi à côté des fichiers de sortie : l'adresse
  // se lit depuis celle du fichier lui-même (`import.meta.url`), comme `µ.paths`, donc juste quelle que
  // soit la base de la page (appli servie sous un sous-dossier). Sinon (manifeste éclaté, ou posé
  // ailleurs que dans le dossier de sortie) : le chemin public `<urlPrefix>/<fichier>`, comme celui des
  // fichiers d'effets. Le chargeur de ces fichiers (`µ._msgLoader`, cf. compileMessageFiles) et le programme de <@@code> (`µ._codeUrl`, cf.
  // compileCodeProgram) suivent la même règle.
  private msgUrlsLine(): string {
    if (this.msgFileNames.size === 0) return ''
    const sameDir = (a: string, b: string): boolean => { try { return realpathSync(a) === realpathSync(b) } catch { return a === b } }
    const nextToManifest = this.jsMode === 'bundle' && sameDir(dirname(this.manifestPath), this.outputDir)
    const url     = (file: string): string => nextToManifest ? `new URL(${JSON.stringify(file)}, import.meta.url).href` : JSON.stringify(`${this.urlPrefix.replace(/\/$/, '')}/${file}`)
    const entries = [...this.msgFileNames].map(([lang, file]) => `${JSON.stringify(lang)}: ${url(file)}`)
    const loader  = this.msgLoaderName ? ` µ._msgLoader = ${url(this.msgLoaderName)};` : ''
    const code    = this.codeProgramName ? ` µ._codeUrl = ${url(this.codeProgramName)};` : ''
    return `µ._msgUrls = { ${entries.join(', ')} };${loader}${code}${this.messagesMode === 'idle' ? ' µ._msgIdle();' : ''}`
  }

  // --------------------------------------------------------------------------
  // compileUsedAnimations() : compile uniquement les anims utilisées dans
  // `µ.anim = µ.anim || {};\nµ.anim.fade = (...);\n...` puis émet en
  // mjs_anims-<hash>.js. Si aucune anim utilisée → pas de fichier émis.
  //
  // Une anim référencée mais
  // INEXISTANTE (typo : `@transition.fadde` au lieu de `@transition.fade`)
  // était sautée en SILENCE (`continue`) — le composant qui l'utilise génère
  // quand même du code appelant `µ.anim.fadde`, jamais défini → échec
  // SILENCIEUX à l'exécution (`µ.anim.fadde is not a function`), le build ne
  // signalant RIEN. En prime, le compteur `written` du caller (basé sur
  // `usedAnimations.size`, PAS sur le nombre réellement émis) comptait cette
  // anim fantôme comme "écrite". Fix : retourne désormais `{written,
  // missing}` — le caller (étape 11 de compile()) signale chaque nom manquant, par une
  // erreur quand une directive l'écrit, par un warning quand seule une expression le cite, ET
  // n'incrémente `written` que du compte RÉEL.
  // --------------------------------------------------------------------------
  async compileUsedAnimations(): Promise<{ written: number; missing: string[] }> {
    if (this.usedAnimations.size === 0) {
      this.manifest['__animations'] = ''
      return { written: 0, missing: [] }
    }

    const animDir = join(this.runtimeDir, 'animations')
    if (!existsSync(animDir)) return { written: 0, missing: [...this.usedAnimations].sort() }

    // Animations runtime : également plain JS post-Coffee, lecture directe.
    // Tri du Set AVANT concaténation : son ordre d'itération dépend de l'ordre
    // de complétion concurrente des fichiers → sans tri, le hash de
    // `mjs_anims-<hash>.js` était non déterministe d'un build à l'autre.
    const parts: string[] = ['µ.anim = µ.anim || {};']
    const missing: string[] = []
    let emitted = 0
    // une animation peut en appeler une autre (µ.anim.<nom>), ou s'appuyer sur une pièce commune (animations/shared/<nom>.ts : l'enveloppe
    // de fade, fly… ; la lecture d'une longueur) qu'elle appelle par µ._mjs_anim<Nom> : celle-ci part avec elle, une seule fois, même si
    // l'appli ne la nomme pas. Une pièce commune n'est pas une animation : hors de µ.anim, ni `@in=*nom` ni `µanim.create 'nom'` ne l'atteignent
    const wanted = new Set(this.usedAnimations)
    const shared = new Set<string>()
    for (const animName of wanted) {
      const path = join(animDir, `${animName}.ts`)
      if (!existsSync(path)) continue
      const src = readFileSync(path, 'utf-8')
      for (const dep of this.extractAnimationsFromAst(src)) {
        if (existsSync(join(animDir, `${dep}.ts`))) wanted.add(dep)
      }
      for (const m of src.matchAll(/µ\._mjs_anim([A-Z]\w*)/g)) shared.add(m[1])
    }
    for (const piece of [...shared].sort()) {
      const path = join(animDir, 'shared', `${piece[0].toLowerCase()}${piece.slice(1)}.ts`)
      if (!existsSync(path)) continue
      const src = readFileSync(path, 'utf-8')
      parts.push(`µ._mjs_anim${piece} = ${(this.isProd() ? stripMsgFallbacks(src) : src).trim()};`)
      emitted++
    }
    for (const animName of [...wanted].sort()) {
      const path = join(animDir, `${animName}.ts`)
      if (!existsSync(path)) {
        // Anim définie dynamiquement (µanim.create /
        // crossfade, nom en littéral) : pas de fichier runtime à émettre, et
        // ce n'est PAS un « manquant ». Sinon (vrai typo) on signale comme avant.
        if (!this.definedAnimations.has(animName)) missing.push(animName)
        continue
      }
      const src = readFileSync(path, 'utf-8')
      parts.push(`µ.anim.${animName} = ${(this.isProd() ? stripMsgFallbacks(src) : src).trim()};`)
      emitted++
    }
    const concatenated = this.autoImportMu(parts.join('\n'))
    // texte du runtime (animations et pièces communes) : en production, ses avertissements partent comme ceux du cœur (cf. minifyJs, runtimeSource)
    const minified = await minifyJs(concatenated, {
      force: this.shouldMinify(),
      filename: 'mjs_anims.js',
      mangleCache: this.mangleCache,
      logLevel: this.prodLogLevel(),
      dev: !this.isProd(),
      runtimeSource: this.isProd(),
      journal: this.journalInCore,
    })
    // mode 'bundle' : jamais un fichier `mjs_anims-<hash>.js` — mêmes raisons que
    // bundleSharedStyles()/bundleRuntime() ci-dessus, sous 'mjs:anims'.
    let hashedPath: string
    if (this.jsMode === 'bundle') {
      this.bundleVirtualSources.set('mjs_anims', this.withInlineSourceMap(minified.code, minified.map))
      hashedPath = 'mjs:anims'
    } else {
      hashedPath = this.writeHashed('mjs_anims', '.js', minified.code, undefined, esbuiltText(minified))
    }
    this.manifest['__animations'] = hashedPath
    return { written: emitted, missing }
  }

  // --------------------------------------------------------------------------
  // validateSharedSheets() : jumeau structurel de
  // compileUsedAnimations() ci-dessus (même boucle triée, même vérif
  // existsSync par nom), mais pour les feuilles partagées `@css nom1 nom2…` — et avec un
  // verdict DIFFÉRENT : une anim que seule une expression cite (`µ.anim.nom`) n'est qu'un
  // warning (le script fautif échoue silencieusement à l'exécution, cf. animation-inconnue ;
  // une transition posée par une directive est, elle, une erreur de l'étape 11 de compile()),
  // alors qu'une feuille @css manquante DOIT faire échouer le build (throw), sur
  // décision explicite — avant cette validation, `bundleSharedStyles()`
  // se contentait d'énumérer les fichiers PRÉSENTS dans stylesheetsDir, sans
  // jamais savoir quelles feuilles avaient été DEMANDÉES par les composants : un
  // `@css nom-mal-orthographie` compilait avec succès, le composant demandeur
  // héritant silencieusement d'une feuille vide au runtime (cf. mjs_element.ts,
  // avertissement `Orphelin CSS local` — un simple µ.warn, jamais un échec).
  //
  // Cause racine du trou (cf. worker.ts + TranspileDataLike.sharedCssNames) :
  // `sharedCssNames` est calculé par composant DANS LE WORKER mais n'était
  // jusqu'ici JAMAIS renvoyé au process maître (projection postMessage) — sans
  // ce champ, `this.requestedSharedSheets` (alimenté en 3 points miroirs de
  // usedAnimations : cache-hit, fresh-compile, cache.set — cf. _compileMjsInner)
  // restait toujours vide, rendant cette validation structurellement impossible.
  // --------------------------------------------------------------------------
  validateSharedSheets(): void {
    if (this.requestedSharedSheets.size === 0) return
    const missing: string[] = []
    for (const sheetName of [...this.requestedSharedSheets].sort()) {
      const base = join(this.stylesheetsDir, sheetName)
      const found = existsSync(`${base}.sass`) || existsSync(`${base}.scss`) || existsSync(`${base}.css`)
      if (!found) missing.push(sheetName)
    }
    if (missing.length > 0) {
      throw new Error(t('bundler.index.sheet-shared-missing', { themes: missing.join(', '), dir: this.stylesheetsDir }))
    }
  }

  // --------------------------------------------------------------------------
  // computeVarRegistry(warnings) : union des variables de thème $$ DÉCLARÉES
  // (blocs <theme> de chaque composant + leur CSS brut, fichiers *.theme.mjs, custom
  // properties du framework lui-même, CSS brut des feuilles partagées) contre les
  // variables LUES. Une variable lue que personne ne déclare ne casse RIEN à la compilation —
  // juste une valeur VIDE à l'écran, le pire des symptômes, muet : avertissement. Un
  // variable déclarée par au moins deux composants est un usage NORMAL (c'est l'esprit
  // CSS : ce qui est déclaré cascade) — simple information, jamais un reproche.
  //
  // SILENCE PAR DÉFAUT — un projet sans le moindre bloc <theme> (composant ou fichier
  // de thème), ni la moindre lecture $$, ni la moindre lecture avec défaut (`var(--mjs-x, 1px)`,
  // celle d'un composant du projet comme celle d'un module du cœur) ressort avant même de
  // consulter les variables du framework ou des feuilles partagées : ceux-ci ne comptent QUE
  // si le projet y touche, jamais tout seuls (sinon `$$surface` du framework suffirait à faire
  // naître un `.mjs-theme-vars.json` dans un projet qui n'utilise pas les thèmes).
  // --------------------------------------------------------------------------
  private computeVarRegistry(warnings: string[]): void {
    type Kind = 'module' | 'theme' | 'framework' | 'stylesheet'
    type Decl = { value: string; declaredBy: string; kind: Kind; variant: string; file: string; line: number; doc: string; read?: true; set?: true }

    const declaredByModule = new Map<string, Set<string>>()   // nom → composants qui le déclarent
    const declarations     = new Map<string, Decl[]>()
    const readers          = new Map<string, Set<string>>()   // nom → qui le lit (composants/thèmes)
    const defaultReads     = new Map<string, Decl[]>()        // nom → composants qui le LISENT avec un défaut : au registre seulement
    const plainReads       = new Map<string, Set<string>>()   // nom → composants dont le CSS le lit, avec ou sans défaut : `readBy` seulement
    // un artefact déposé dans public/ ne publie JAMAIS l'arborescence absolue de la machine de
    // build : tout chemin part relatif à `this.root` (le framework, source 3 plus bas, garde son
    // nom court tel quel — ex. 'mjs_init.ts', déjà hors de toute arborescence projet). Un module
    // du cœur n'est pas un fichier du projet : relatif à la racine, il remontait jusqu'à
    // l'installation du framework (`../../<installation>/src/core-modules/x.mjs`) — il est nommé
    // `modularjs/core-modules/x.mjs`, le même sur toutes les machines (l'écriture de l'atelier le
    // refuse comme hors du projet, cf. server/index.ts serveThemeWritePost)
    const rel = (f: string) => {
      const abs = resolve(f)
      if (abs.startsWith(this.coreModulesDir + sep)) return 'modularjs/core-modules/' + relative(this.coreModulesDir, abs).split(sep).join('/')
      return relative(this.root, f)
    }

    const addDecl = (name: string, decl: Decl) => {
      const arr = declarations.get(name) ?? []
      arr.push(decl)
      declarations.set(name, arr)
      if (decl.kind === 'module') {
        const mods = declaredByModule.get(name) ?? new Set<string>()
        mods.add(decl.declaredBy)
        declaredByModule.set(name, mods)
      }
    }
    const addRead = (name: string, who: string) => {
      const set = readers.get(name) ?? new Set<string>()
      set.add(who)
      readers.set(name, set)
    }

    // 1. composants — $$ des <theme> ET CSS brut (baseCss + chaque variant)
    for (const c of this.pendingVarData) {
      const componentCss = [c.baseCss, ...Object.values(c.layoutCss)]
      // posées sur un élément interne par le CSS du composant, qui les lit lui-même : marquées `set` (posées par le composant),
      // jamais cachées — le thème de l'application peut les atteindre. Une déclaration d'un bloc `<theme>` a sa ligne et reste
      // une déclaration ordinaire : une surcharge écrite pour la descendance
      const privates = scanPrivateVars(componentCss.join('\n'), this.varPrefix)
      for (const d of buildVarDeclarations(c.baseCss, this.varPrefix, c.themeVars)) {
        const decl: Decl = { value: d.value, declaredBy: c.moduleName, kind: 'module', variant: d.variant, file: rel(c.file), line: d.line, doc: d.doc }
        addDecl(d.name, decl)
        if (d.line === 0 && privates.has(d.name)) decl.set = true
      }
      for (const layoutName of Object.keys(c.layoutCss)) {
        for (const d of buildVarDeclarations(c.layoutCss[layoutName], this.varPrefix, [])) {
          const decl: Decl = { value: d.value, declaredBy: c.moduleName, kind: 'module', variant: d.variant, file: rel(c.file), line: d.line, doc: d.doc }
          addDecl(d.name, decl)
          if (privates.has(d.name)) decl.set = true
        }
      }
      for (const name of c.varsRead) addRead(name, c.moduleName)
      // qui lit quoi, pour `readBy` : tout `var(--mjs-nom` du CSS du composant, défaut ou non
      for (const css of componentCss) {
        for (const name of scanReadNames(css, this.varPrefix)) {
          const set = plainReads.get(name) ?? new Set<string>()
          set.add(c.moduleName)
          plainReads.set(name, set)
        }
      }
      // lectures avec défaut (`var(--mjs-nom, défaut)`) : une entrée par nom et par défaut, marquée `read`, sauf pour un
      // nom que ce composant déclare (la déclaration fait foi). Un nom que le composant pose lui-même par son script ou son
      // gabarit y est aussi, marqué `set` : il se règle peut-être de l'extérieur, et celui qui le déclare doit voir que le
      // composant le lit. Hors de `declarations` : ni themeShared, ni themeUnknown ne les regardent (lire un nom n'impose
      // rien à la descendance)
      const declared = new Set(componentCss.flatMap(css => scanDeclaredVars(css, this.varPrefix).map(d => d.name)))
      const posed    = new Set(c.posed)
      const seen     = new Set<string>()
      for (const css of componentCss) {
        for (const r of scanDefaultReads(css, this.varPrefix)) {
          if (declared.has(r.name) || seen.has(r.name + '\0' + r.value)) continue
          seen.add(r.name + '\0' + r.value)
          const read: Decl = { value: r.value, declaredBy: c.moduleName, kind: 'module', variant: '', file: rel(c.file), line: 0, doc: '', read: true }
          if (posed.has(r.name)) read.set = true
          const arr = defaultReads.get(r.name) ?? []
          arr.push(read)
          defaultReads.set(r.name, arr)
        }
      }
    }
    // 2. fichiers *.theme.mjs — mêmes deux volets (déclarations + lectures)
    for (const th of this.themeVarData) {
      for (const d of buildVarDeclarations(th.css, this.varPrefix, th.vars)) {
        addDecl(d.name, { value: d.value, declaredBy: th.name, kind: 'theme', variant: d.variant, file: rel(th.file), line: d.line, doc: d.doc })
      }
      for (const name of th.read) addRead(name, th.name)
    }

    if (declarations.size === 0 && readers.size === 0 && defaultReads.size === 0) return   // silence par défaut

    // 3. le framework lui-même (rend $$surface/$$fg/… légitimes sans redéclaration)
    for (const f of this.frameworkVarData) {
      addDecl(f.name, { value: f.value, declaredBy: 'framework', kind: 'framework', variant: '', file: f.file, line: f.line, doc: f.doc })
    }
    // 4. feuilles partagées de stylesheetsDir — CSS brut uniquement, jamais de $$
    // (allowDeclare n'existe même pas côté feuille partagée)
    for (const [sheetName, css] of this.lastSharedCss) {
      for (const d of scanDeclaredVars(css, this.varPrefix)) {
        addDecl(d.name, { value: d.value, declaredBy: sheetName, kind: 'stylesheet', variant: '', file: rel(join(this.stylesheetsDir, sheetName)), line: 0, doc: '' })
      }
    }
    if (this.lastRootCss !== undefined) {
      for (const d of scanDeclaredVars(this.lastRootCss, this.varPrefix)) {
        addDecl(d.name, { value: d.value, declaredBy: 'mjs_root', kind: 'stylesheet', variant: '', file: rel(join(this.stylesheetsDir, 'mjs_root')), line: 0, doc: '' })
      }
    }

    // avertissement — la variable d'un effet fondu dans un autre avant la 3.0 (`$$shimmer-color`), posée par l'appli : plus aucun effet ne
    // la lit, elle nomme celle qui la remplace. Une appli qui a son propre effet de ce nom (`*aurora(…) =`) n'est pas avertie
    for (const name of [...declarations.keys()].sort()) {
      const merged = replacedThemeVar(name)
      if (!merged || Object.hasOwn(this.effectDefs, merged.effect) || declarations.get(name)!.every(d => d.kind === 'framework')) continue
      this.lintPush(warnings, 'legacy', t(merged.fresh ? 'bundler.variable-effect-merged' : 'bundler.variable-effect-merged-no', { name, effect: merged.effect, alias: merged.alias, newName: merged.fresh }))
    }
    // avertissement — lu quelque part, déclaré nulle part : faute de frappe probable
    for (const name of [...readers.keys()].sort()) {
      if (declarations.has(name)) continue
      this.lintPush(warnings, 'themeUnknown', t('bundler.variable-unknown', { name, read: [...readers.get(name)!].sort().join(', ') }))
    }
    // information — déclaré par au moins deux composants : rappel qu'il cascade.
    // Deux modules CŒUR qui partagent une variable (checkbox et radio ont le même habillage) ne
    // regardent pas l'auteur de l'application : il n'y peut rien, et ça lui ferait 7 lignes
    // à chaque build (mesuré sur le site de doc). L'information ne sort donc que si au moins
    // un composant du PROJET est dans le lot.
    const core = new Set(this.pendingVarData.filter(c => resolve(c.file).startsWith(this.coreModulesDir)).map(c => c.moduleName))
    // une variable qu'un module du cœur lit avec sa propre valeur par défaut (`var(--mjs-number-border, …)`) est sa variable de
    // restylage, documentée avec lui (<@@number> : --mjs-number-border, --mjs-number-step-bg…) : la poser dans chaque composant qui
    // habille ce module est l'usage prévu, pas un partage à rappeler
    const restylage = new Set([...defaultReads].filter(([, reads]) => reads.some(d => core.has(d.declaredBy))).map(([name]) => name))
    for (const name of [...declaredByModule.keys()].sort()) {
      const mods = declaredByModule.get(name)!
      if (mods.size < 2) continue
      if ([...mods].every(m => core.has(m)) || restylage.has(name)) continue
      this.lintPush(warnings, 'themeShared', t('bundler.variable-shared', { name, modules: [...mods].sort().join(', ') }))
    }

    // registre pour l'atelier /__mjs/theme à venir — trié de façon STABLE (jamais de
    // rebuild fantôme d'un build à l'autre : l'ordre du parallelMap est arbitraire).
    const registry: Record<string, { declarations: Decl[]; readBy: string[] }> = {}
    for (const name of [...new Set([...declarations.keys(), ...defaultReads.keys()])].sort()) {
      // point de code, jamais `localeCompare` — même exigence que `publicManifest` plus bas :
      // un registre trié selon la locale de la machine n'est PAS reproductible
      const cp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0)
      const decls = [...(declarations.get(name) ?? []), ...(defaultReads.get(name) ?? [])].sort((a, b) =>
        a.kind !== b.kind ? cp(a.kind, b.kind) :
        a.declaredBy !== b.declaredBy ? cp(a.declaredBy, b.declaredBy) :
        a.file !== b.file ? cp(a.file, b.file) : a.line - b.line)
      // qui la lit : ceux qui l'écrivent en `$$` et les composants dont le CSS la lit, avec un défaut ou non
      const readerNames = new Set<string>([...(readers.get(name) ?? []), ...(plainReads.get(name) ?? [])])
      registry[name] = { declarations: decls, readBy: [...readerNames].sort() }
    }
    // l'atelier qui le lit est fermé en production, et le registre nomme les fichiers sources et recopie les commentaires des
    // composants : jamais dans un dossier publié par un build de production (les avertissements ci-dessus restent ; celui qu'un
    // build de développement a laissé part à la publication, cf. removeThemeRegistry)
    if (!this.isProd()) this.writeDeferredOutput(join(this.outputDir, '.mjs-theme-vars.json'), JSON.stringify(registry, null, 2) + '\n', 'theme-registry')
  }

  // removeThemeRegistry() : le registre des variables de thème qu'un build de développement, ou une version qui l'écrivait aussi
  // en production, a laissé dans le dossier de sortie est retiré par la construction de production qui publie (compile(), étape
  // 4) — un build en échec ne publie rien et le laisse. Seul un fichier qui a la forme du registre (cf. isBuildOutput) est retiré :
  // un fichier de ce nom qui ne l'a pas est peut-être un fichier de l'auteur, laissé tel quel, et un avertissement le nomme
  private removeThemeRegistry(warnings: string[]): void {
    const registry = join(this.outputDir, '.mjs-theme-vars.json')
    if (!existsSync(registry)) return
    if (isBuildOutput(registry, 'theme-registry')) unlinkSync(registry)
    else warnings.push(t('bundler.index.theme-registry-kept', { path: registry }))
  }

  // --------------------------------------------------------------------------
  // écritures, registre des sorties, refus et purges : le travail vit dans outputs.ts ; chaque méthode garde son nom et sa
  // signature et passe l'instance à la fonction du même nom
  // --------------------------------------------------------------------------
  private writeFileAtomic(target: string, content: string | Buffer): void {
    outputs.writeFileAtomic(this, target, content)
  }

  // writeImage() : une image relevée pendant une construction attend sa publication (pendingImageWrites) ; hors construction,
  // écrite tout de suite
  private writeImage(target: string, bytes: Buffer): void {
    if (this.buildRunStorage.getStore() === undefined) this.writeFileAtomic(target, bytes)
    else this.pendingImageWrites.set(target, bytes)
  }

  private currentOutputDirListing(): string[] {
    return outputs.currentOutputDirListing(this)
  }

  private writeLayoutCss(target: string, content: string): void {
    outputs.writeLayoutCss(this, target, content)
  }

  private writeDeferredOutput(target: string, content: string, kind: OutputKind): void {
    outputs.writeDeferredOutput(this, target, content, kind)
  }

  private writeIfChanged(target: string, content: string): void {
    outputs.writeIfChanged(this, target, content)
  }

  private cleanupOldHashes(baseName: string, ext: string, keepFilenames: string[]): void {
    outputs.cleanupOldHashes(this, baseName, ext, keepFilenames)
  }

  private registeredOutputs(): Set<string> {
    return outputs.registeredOutputs(this)
  }

  flushPendingHashCleanup(): void {
    outputs.flushPendingHashCleanup(this)
  }

  private flushWillRemove(name: string): boolean {
    return outputs.flushWillRemove(this, name)
  }

  private keepCachedAssets(cached: CacheEntry): void {
    outputs.keepCachedAssets(this, cached)
  }

  private notePublished(source: string, filename: string): void {
    outputs.notePublished(this, source, filename)
  }

  private outputsRegistryPath(): string {
    return outputs.outputsRegistryPath(this)
  }

  private writeOutputsRegistry(): void {
    outputs.writeOutputsRegistry(this)
  }

  private registryChunks(): Set<string> {
    return outputs.registryChunks(this)
  }

  private readRegistryFiles(): string[] {
    return outputs.readRegistryFiles(this)
  }

  private writesToSources(): boolean {
    return outputs.writesToSources(this)
  }

  private authorFileReject(target: string, kind: OutputKind): Error | null {
    return outputs.authorFileReject(this, target, kind)
  }

  private authorOutputsReject(manifest = true, fragments = true): Error | null {
    return outputs.authorOutputsReject(this, manifest, fragments)
  }

  private i18nHashed(): boolean {
    return outputs.i18nHashed(this)
  }

  private expectedFragments(): string[] {
    return outputs.expectedFragments(this)
  }

  // expectedSheets() : les feuilles `<module>.<nom>.css` que les `<style name="…">` des composants feront écrire dans outputDir
  // et qui y existent déjà sans être des sorties du build. Cherchées seulement si outputDir contient une feuille `<a>.<b>.css`
  // sans marque, en lisant les sections de chaque composant comme le transpileur ; un composant illisible est laissé à la
  // compilation, qui le signale. Une feuille qui échapperait à cette recherche reste refusée au moment de l'écrire (cf. writeLayoutCss)
  private expectedSheets(): string[] {
    let suspects: Set<string>
    try {
      suspects = new Set(readdirSync(this.outputDir).filter(f => /^.+\.[A-Za-z][\w-]*\.css$/.test(f) && !isBuildOutput(join(this.outputDir, f), 'sheet')))
    }
    catch {
      return []
    }
    if (suspects.size === 0) return []
    let components: string[]
    try {
      components = this.findFiles(this.sourceDir, ['.mjs']).filter(f => !isThemeFile(f) && !isTypesFile(f) && !isEffectsFile(f) && isComponentFile(f))
    }
    catch {
      return []
    }
    const found = new Set<string>()
    for (const f of components) {
      try {
        for (const ly of extractSections(readFileSync(f, 'utf-8')).layouts) {
          const name = `${pageAwareBaseName(f)}.${ly.name}.css`
          if (ly.raw.trim() !== '' && suspects.has(name)) found.add(join(this.outputDir, name))
        }
      }
      catch {
        // composant illisible : la compilation le signale
      }
    }
    return [...found].sort()
  }

  private beforeWriteRejects(): Error[] {
    return outputs.beforeWriteRejects(this)
  }

  private manifestPathReject(): Error | null {
    return outputs.manifestPathReject(this)
  }

  private i18nInPlaceReject(): Error | null {
    return outputs.i18nInPlaceReject(this)
  }

  private serializeOutputsRegistry(known: Set<string>, fragments: Map<string, Set<string>>, files: Set<string> = new Set(), chunks: Set<string> = new Set()): string {
    return outputs.serializeOutputsRegistry(this, known, fragments, files, chunks)
  }

  private pruneI18nFragments(knownExt: Set<string>, purged: Set<string>): { removed: string[], failed: string[] } {
    return outputs.pruneI18nFragments(this, knownExt, purged)
  }

  private pruneBundleChunks(): { removed: string[], failed: string[], skipped?: 'registry-unreadable' } {
    return outputs.pruneBundleChunks(this)
  }

  pruneOrphans(): { removed: string[], failed: string[], skipped?: 'errors' | 'empty' | 'no-core' | 'no-dir' | 'cache' | 'registry-unreadable' | 'registry-empty' | 'disabled' } {
    return outputs.pruneOrphans(this)
  }

  // --------------------------------------------------------------------------
  // assertValidEsm() : garde-fou « build vert qui ment » — une parenthèse orpheline compilée
  // (RHS entièrement parenthésé) passait le build et ne cassait qu'à l'import navigateur,
  // silencieusement. Chaque JS émis doit désormais être de l'ESM syntaxiquement
  // valide : parse via acorn (déjà en dépendance et déjà importé plus haut,
  // cf. extractAnimationsFromAst), throw au build avec fichier:ligne:colonne +
  // la ligne fautive — même esprit que [bundler/minify] (minify.ts:152).
  // --------------------------------------------------------------------------
  private assertValidEsm(content: string, filename: string): void {
    try {
      acorn.parse(content, { ecmaVersion: 'latest', sourceType: 'module' })
    } catch (err: any) {
      const line = err?.loc?.line
      const col  = err?.loc?.column
      const src  = line ? (content.split('\n')[line - 1] ?? '').slice(0, 200) : ''
      throw new Error(`[bundler/esm-check] ${filename}${line ? `:${line}:${col}` : ''} — ${err?.message ?? err}\n  ${src}`)
    }
  }

  // --------------------------------------------------------------------------
  // assertParsableJs() : garde-fou ESM pour les assets .js copiés RAW — resolveOneAsset() copiait tout .js hors
  // .civet/.coffee/.mjs SANS AUCUNE validation (branche « Binaires ») : un
  // vendor .js cassé référencé via µasset() passait tel quel, stats.errors
  // restait vide. Dual-parse (module PUIS script) : un asset brut n'est pas
  // forcément de l'ESM (vendor UMD, script classique avec `with`, etc.) —
  // exiger strict module-only casserait des vendors légitimes. On ne bloque
  // QUE ce qui est illisible dans LES DEUX grammaires (fichier tronqué/corrompu).
  // --------------------------------------------------------------------------
  private assertParsableJs(content: string, filename: string, source?: string): void {
    const memo = source ? this.jsMemoFor(source, content) : null
    if (memo?.parsable) return
    try {
      acorn.parse(content, { ecmaVersion: 'latest', sourceType: 'module' })
    } catch (moduleErr: any) {
      try {
        acorn.parse(content, { ecmaVersion: 'latest', sourceType: 'script' })
      } catch {
        const line = moduleErr?.loc?.line
        const col  = moduleErr?.loc?.column
        const src  = line ? (content.split('\n')[line - 1] ?? '').slice(0, 200) : ''
        throw new Error(t('bundler.index.esm-check-ni-esm-ni-script', { filename, line, col, error: String(moduleErr?.message ?? moduleErr), src }))
      }
    }
    if (memo) memo.parsable = true
  }

  // missingNeighborWarnings() : un avertissement par voisin absent (sans doublon), chemins relatifs à sourceDir
  private missingNeighborWarnings(missing: MissingNeighbor[]): string[] {
    const rel                = (p: string) => relative(this.sourceDir, p).split(sep).join('/')
    const seen               = new Set<string>()
    const warnings: string[] = []
    for (const m of missing) {
      const key = `${m.from}\0${m.abs}`
      if (seen.has(key)) continue
      seen.add(key)
      warnings.push(t('bundler.index.sibling-js-missing', { file: rel(m.from), sibling: m.spec, path: rel(m.abs) }))
    }
    return warnings
  }

  // jsMemoFor() : l'entrée du mémo d'un .js (cf. jsMemo) pour CE contenu — neuve quand le fichier a changé
  private jsMemoFor(source: string, code: string): { digest: string, parsable: boolean, specs: JsImportSpecifier[] | null, signals?: string[] } {
    const digest = createHash('md5').update(code).digest('hex')
    const memo   = this.jsMemo.get(source)
    if (memo && memo.digest === digest) return memo
    const fresh = { digest, parsable: false, specs: null as JsImportSpecifier[] | null }
    this.jsMemo.set(source, fresh)
    return fresh
  }

  // jsSignals() : les minuteries (µ.every, µ.after), les reffets (µ.effect, sa racine) et les collections nommées (`Map`, `Set`, `WeakMap`, `WeakSet`) des fichiers `.js` d'une fermeture d'imports,
  // copiés tels quels et jamais compilés (cf. scanJsTimers, scanJsReffets) — lus une fois par chemin et par contenu (jsMemo)
  private jsSignals(paths: string[]): string[] {
    const seen = new Set<string>()
    for (const p of paths) {
      if (!p.toLowerCase().endsWith('.js') || !existsSync(p)) continue
      const code = readFileSync(p, 'utf-8')
      for (const f of this.jsMemoFor(p, code).signals ??= [...scanJsTimers(code), ...scanJsReffets(code), ...scanCollections(code), ...scanRawRows(code)]) seen.add(f)
    }
    return [...seen]
  }

  // importsOfJs() : les imports relatifs d'un .js copié tel quel, analysés une fois par chemin et par
  // empreinte ; sans `import` ni `export` dans le texte il n'y a rien à réécrire ni à suivre, aucune analyse
  private importsOfJs(source: string, code: string): JsImportSpecifier[] {
    if (!/\b(?:import|export)\b/.test(code)) return []
    const memo = this.jsMemoFor(source, code)
    return memo.specs ??= relativeJsImports(code)
  }

  // --------------------------------------------------------------------------
  // assertSafeSvg() : un SVG copié tel quel (resolveOneAsset, branche
  // « Binaires ») est servi depuis la MÊME origine que le reste du site : un <script> embarqué,
  // un attribut on*= (onload, onclick…) ou un javascript: en valeur d'attribut s'exécute au
  // chargement direct de l'URL du SVG (document top-level ou <object>/<iframe>). Ni µasset() ni
  // µimage() n'inspectaient le contenu avant ce fix — refus nommant le fichier et le motif trouvé,
  // AVANT toute écriture sur disque.
  // 3 motifs contournables tels quels : une entité HTML
  // (`&#106;avascript:`, `&#x6A;avascript:`) reconstitue `javascript:` SANS jamais écrire le mot en
  // clair ; l'injection SMIL (`<set attributeName="onclick" to="…">`, `<animate
  // attributeName="onmouseover" …>`) ne pose ni <script>, ni on*=, ni javascript: littéral ;
  // `<foreignObject><iframe src="…">` embarque une autre origine sans aucun des 3 motifs non plus.
  // Renforcé ci-dessous — animations SMIL sur d/opacity/transform… restent PERMISES (légitimes).
  // --------------------------------------------------------------------------
  private assertSafeSvg(content: string, filename: string): void {
    // codage : les contrôles ci-dessous lisent le texte en UTF-8 ; un SVG en UTF-16 ou en UTF-32 (marque d'ordre des octets, déclaration
    // `encoding`, ou rien : le navigateur le devine) porte un octet nul après chaque lettre, ni `<script` ni `on…=` ne s'y lit — refusé,
    // comme un codage déclaré qui n'écrit pas l'ASCII avec ses propres octets (UTF-7, ISO-2022, EBCDIC, Shift_JIS, codage inconnu) ; un
    // codage d'un octet compatible avec l'ASCII (ISO-8859-1 à 16, windows-1250 à 1258) passe : `<script` s'y écrit avec les mêmes octets
    const encoding = /^\uFEFF?\s*<\?xml[^>]*?\bencoding\s*=\s*["']([^"']*)["']/i.exec(content)?.[1]
    if (content.includes('\u0000')) throw new Error(t('bundler.index.svg-encoding-refused', { file: filename, pattern: 'UTF-16/UTF-32' }))
    if (encoding !== undefined && !/^(?:utf-?8|us-ascii|ascii|latin1|iso-?8859-(?:[1-9]|1[0-6])|windows-125[0-8])$/i.test(encoding)) throw new Error(t('bundler.index.svg-encoding-refused', { file: filename, pattern: `"${encoding}"` }))
    // DTD interne : ses entités (`<!ENTITY j "java">` puis `href="&j;…"`) reconstituent un schéma ou une balise que le
    // décodage ci-dessous ne connaît pas — refusée entière, un DOCTYPE qui ne cite qu'une DTD externe reste permis
    if (/<!DOCTYPE[^>]*\[/i.test(content) || /<!ENTITY/i.test(content)) throw new Error(t('bundler.index.svg-script-refused', { file: filename, pattern: '<!DOCTYPE […]>' }))
    const normalized = decodeSvgEntities(content, filename)
    // schéma d'URL (javascript:/data:) — copie DÉDIÉE : un navigateur retire TAB/LF/CR d'une URL
    // avant d'en reconnaître le schéma (java\tscript: reste javascript: à ses yeux), mais faire ce
    // retrait sur TOUT le document collerait <rect\nonclick="x"> en <rectonclick="x"> et ferait
    // perdre la frontière que le test on*= ci-dessous exige.
    const urlNormalized = normalized.replace(/[\t\r\n]/g, '')
    // feuille XSLT : `<?xml-stylesheet type="text/xsl" href="…"?>` fait transformer le fichier par le navigateur, et la feuille (une autre, ou le
    // fichier lui-même, `href="#id"`, `href="?"`) y fabrique la balise par un nom calculé (`<xsl:element name="{concat('scr','ipt')}">`) : aucun
    // motif ci-dessous ne s'y lit. Refusés : une instruction xml-stylesheet d'un autre type que text/css, et l'espace de noms de XSLT, dont un SVG
    // n'a aucun usage
    for (const pi of normalized.matchAll(/<\?xml-stylesheet\b([\s\S]*?)\?>/gi)) {
      if ([...pi[1].matchAll(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)].some(m => (m[1] ?? m[2]).trim().toLowerCase() !== 'text/css')) throw new Error(t('bundler.index.svg-script-refused', { file: filename, pattern: '<?xml-stylesheet?> (XSLT)' }))
    }
    if (/http:\/\/www\.w3\.org\/1999\/XSL\/Transform/i.test(urlNormalized)) throw new Error(t('bundler.index.svg-script-refused', { file: filename, pattern: 'XSLT' }))
    // espace de noms de XHTML : un élément HTML écrit dans le SVG (racine `<html xmlns="…/1999/xhtml">`, ou `<h:meta>`, `<h:form>` sous
    // un préfixe) est un vrai élément HTML pour le navigateur, sans aucun script : `<meta http-equiv="refresh">` envoie la page ailleurs,
    // `<form action>` poste vers une autre adresse. Un SVG n'en a l'usage que dans un `<foreignObject>`, refusé plus bas
    if (/http:\/\/www\.w3\.org\/1999\/xhtml/i.test(urlNormalized)) throw new Error(t('bundler.index.svg-script-refused', { file: filename, pattern: 'XHTML' }))
    // balise écrite avec un préfixe d'espace de noms (`<svg:script>`, `<x:iframe>`) : la même pour le navigateur ; le préfixe est un nom XML,
    // toute lettre, accentuée ou non (`<é:script>`), jamais les seules lettres ASCII
    if (/<(?:[^\s<>/"'=:]+:)?script[\s>/]/i.test(normalized)) throw new Error(t('bundler.index.svg-script-refused', { file: filename, pattern: '<script>' }))
    const onAttr = normalized.match(/\son[a-z]+\s*=/i)
    if (onAttr) throw new Error(t('bundler.index.svg-script-refused', { file: filename, pattern: onAttr[0].trim() }))
    if (/javascript:/i.test(urlNormalized)) throw new Error(t('bundler.index.svg-script-refused', { file: filename, pattern: 'javascript:' }))
    // data:text/html embarque un document HTML complet — data:image/* (icône encodée, usage
    // légitime courant) n'est JAMAIS concerné, seul le type MIME text/html est visé.
    if (/data:text\/html/i.test(urlNormalized)) throw new Error(t('bundler.index.svg-script-refused', { file: filename, pattern: 'data:text/html' }))
    if (/<(?:[^\s<>/"'=:]+:)?foreignObject[\s>/]/i.test(normalized)) throw new Error(t('bundler.index.svg-script-refused', { file: filename, pattern: '<foreignObject>' }))
    const embed = normalized.match(/<(?:[^\s<>/"'=:]+:)?(iframe|embed|object)[\s>/]/i)
    if (embed) throw new Error(t('bundler.index.svg-script-refused', { file: filename, pattern: `<${embed[1]}>` }))
    // SMIL — attributeName visant on…/href/xlink:href sur <set>/<animate>/<animateTransform>/
    // <animateMotion> : injection sans <script>/on*=/javascript: littéral. Non scopé au NOM de la
    // balise porteuse (attributeName n'existe que sur les tags SMIL en pratique) — plus simple,
    // au moins aussi sûr. d/opacity/transform/fill… ne matchent jamais, restent permis.
    const smil = normalized.match(/attributeName\s*=\s*["']\s*(on[a-z]+|xlink:href|href)\s*["']/i)
    if (smil) throw new Error(t('bundler.index.svg-script-refused', { file: filename, pattern: `attributeName="${smil[1]}"` }))
  }

  // --------------------------------------------------------------------------
  // placeholderPath(stem, ext) : chemin REPÈRE (cf. HASH_PLACEHOLDER, même longueur
  // qu'un vrai `writeHashed()`) — utilisé en phase A tant que le chemin final d'une unité
  // (cœur, feuille split, composant, module, manifeste externe) n'est pas encore connu.
  // --------------------------------------------------------------------------
  placeholderPath(stem: string, ext: string): string {
    return `${this.urlPrefix}/${stem}-${HASH_PLACEHOLDER}${ext}`
  }

  // un repère encore présent : sa forme COMPLÈTE (`<urlPrefix>/<stem>-ZZZZZ.js|.css`, celle que pose placeholderPath()
  // et que lit resolvePlaceholders()), jamais la seule suite `-ZZZZZ.` qu'un texte de l'auteur peut contenir
  // (« Format de clé : ABCDE-ZZZZZ. », un modèle d'URL `photo-ZZZZZ.jpg`)
  private hasUnresolvedPlaceholder(s: string): boolean {
    if (!s.includes(`-${HASH_PLACEHOLDER}.`)) return false
    return new RegExp(`${escapeRegex(this.urlPrefix)}/[^'"\\s]+?-${HASH_PLACEHOLDER}\\.(?:js|css)`).test(s)
  }

  // --------------------------------------------------------------------------
  // splitStyleStem(baseName) : nom de fichier d'une feuille NOMMÉE en mode css=
  // 'split'/'lazy' (`mjs_style_<safeVar>` ou, en cas de collision de normalisation,
  // `mjs_style_<safeVar>_<empreinte du nom d'origine>`) — SEULE définition, partagée par
  // `emitSplitStyles()`/`emitLazyStyles()` (chemin réel, cœur déjà connu) et par
  // `prependSplitCssImports()` (repère, phase A, cœur pas encore connu). `mjs_root` (feuille
  // racine, jamais déclarée par un composant) garde son propre stem constant
  // `'mjs_style_root'`, HORS de cette fonction (cf. les deux appelants) : une feuille nommée
  // `root` reçoit donc l'empreinte de son nom, sinon elle prenait le fichier de la feuille racine.
  // --------------------------------------------------------------------------
  private splitStyleStem(baseName: string): string {
    const safeVar = baseName.replace(/[^a-zA-Z0-9]/g, '_')
    return safeVar === baseName && baseName !== 'root' ? `mjs_style_${safeVar}` : `mjs_style_${safeVar}_${createHash('md5').update(baseName).digest('hex').slice(0, 4)}`
  }

  // --------------------------------------------------------------------------
  // withInlineSourceMap(code, map) : mode 'bundle' seulement — un fragment gardé en mémoire
  // (jamais écrit en `.js`+`.map` séparés, cf. bundleVirtualSources) porte sa carte de
  // source EN LIGNE (`data:` base64) pour qu'esbuild.build() la lise à l'assemblage final
  // (emitSingleFile()) et compose une carte UNIQUE `<manifeste>.map`. `map`/`shouldEmitSourceMap()`
  // absent → code inchangé (aucun octet de carte quand personne n'en a besoin).
  // --------------------------------------------------------------------------
  private withInlineSourceMap(code: string, map?: string): string {
    if (!map || !this.shouldEmitSourceMap()) return code
    const b64 = Buffer.from(map, 'utf-8').toString('base64')
    return `${code}\n//# sourceMappingURL=data:application/json;base64,${b64}\n`
  }

  // --------------------------------------------------------------------------
  // extractPlaceholderDeps(code) : stems dont CE code contient le repère
  // (`<urlPrefix>/<stem>-ZZZZZ.js|.css`) — calculé UNE FOIS par unité fraîchement compilée
  // (phase A), consommé par l'émission topologique de la phase C (compile()) : une unité ne
  // s'émet que lorsque TOUS ses deps ont un chemin final connu.
  // --------------------------------------------------------------------------
  private extractPlaceholderDeps(code: string): string[] {
    const re = new RegExp(`${escapeRegex(this.urlPrefix)}/([^'"\\s]+?)-${HASH_PLACEHOLDER}(?:\\.js|\\.css)`, 'g')
    const deps = new Set<string>()
    let m: RegExpExecArray | null
    while ((m = re.exec(code)) !== null) deps.add(m[1])
    return [...deps]
  }

  // --------------------------------------------------------------------------
  // resolvePlaceholders(code, finalPaths) : remplace CHAQUE repère de `code` par le
  // chemin final connu (`finalPaths`, indexé par stem) — remplacement TEXTUEL de longueur
  // ÉGALE (l'empreinte réelle fait, comme le repère, 5 caractères) : les cartes de source déjà
  // écrites restent justes colonne par colonne, aucune retouche. Un stem absent de
  // `finalPaths` (dep jamais résolu — cycle échappé, unité en échec) laisse le repère TEL
  // QUEL : le garde-fou de compile() (§ 3.15) le détecte et refuse l'écriture.
  // --------------------------------------------------------------------------
  private resolvePlaceholders(code: string, finalPaths: Map<string, string>): string {
    const re = new RegExp(`${escapeRegex(this.urlPrefix)}/([^'"\\s]+?)-${HASH_PLACEHOLDER}(\\.js|\\.css)`, 'g')
    return code.replace(re, (full, stem) => finalPaths.get(stem) ?? full)
  }

  // --------------------------------------------------------------------------
  // writeHashed() : écrit `<base>-<md5>.<ext>` dans outputDir, return path web.
  // Nettoie les anciennes versions du même base. Si `map` fourni, écrit aussi
  // le .map à côté et appende sourceMappingURL au .js.
  // --------------------------------------------------------------------------
  // l'empreinte courte d'un contenu (cf. fingerprint.ts) avec son md5 complet, pour reconnaître une collision ;
  // une méthode d'instance pour qu'un test puisse forcer le hachage
  fingerprintOf(content: string | Buffer): { short: string, full: string } {
    const full = createHash('md5').update(content).digest('hex')
    return { short: shortFingerprintFromHex(full), full: full }
  }

  // nom `<base>-<empreinte><ext>` d'un contenu ; refuse (erreur nommée) un nom déjà donné à un AUTRE contenu
  private hashedName(baseName: string, ext: string, content: string | Buffer): string {
    const { short: short, full: full } = this.fingerprintOf(content)
    const filename = `${baseName}-${short}${ext}`
    const owner = this.fingerprintOwners.get(filename)
    if (owner !== undefined && owner !== full) throw new Error(t('bundler.index.collision-hash', { file: filename }))
    this.fingerprintOwners.set(filename, full)
    return filename
  }

  // `esbuilt` : le texte tel qu'esbuild l'a rendu (cf. esbuiltText, minify.ts) ; écrit à l'identique, il n'est pas relu par le contrôle ESM.
  // Seulement pour un texte dont l'entrée est sûre (cœur, effets, fichiers que le framework écrit lui-même, assemblage de fichiers déjà
  // contrôlés) : esbuild laisse passer une expression régulière invalide (`/a{2,1}/`) ou `eval = 1`, que le navigateur refuse. Jamais un
  // composant ni un module de l'appli : ceux-là sont relus, sauf quand le passage à un octet vient de lire le texte écrit en module
  writeHashed(baseName: string, ext: string, content: string, map?: string, esbuilt?: string): string {
    // ceinture + bretelles : garde-fou générique, en plus de celui d'emitPendingUnits
    // (qui vérifie AVANT d'appeler writeHashed pour les unités topologiques) — AUCUN appelant
    // de writeHashed() ne doit jamais écrire un repère non résolu sur disque, y compris un
    // futur appelant qui oublierait sa propre vérification.
    if (this.hasUnresolvedPlaceholder(content)) {
      throw new Error(t('bundler.index.marker-not-resolved-write', { file: `${baseName}${ext}` }))
    }
    // texte arrêté d'un fichier JS de production : gardé sur un octet par caractère quand rien n'y change (cf. oneByte), avant l'empreinte de son nom
    let readAsModule = false
    if (ext === '.js') ({ code: content, map, readAsModule = false } = this.oneByte(content, map))
    // filet central : enregistre CHAQUE émission de ce compile (le hash
    // dérive du contenu → « hash identique » = contenu identique, jamais un
    // changement). Le verdict css-only compare à `lastWrittenHashes` en fin de
    // compile(). Aucun coût hors watch (cssOnlyTracking false).
    if (this.cssOnlyTracking) {
      const h = createHash('md5').update(content).digest('hex').slice(0, 8)
      this.cssOnlyWrites.set(`${baseName}${ext}`, h)
    }
    // garde-fou ESM (cf. assertValidEsm) — scope .js uniquement, avant tout
    // ajout de sourceMappingURL (les deux branches ci-dessous en profitent). Pas relu : le texte d'esbuild écrit tel quel, et le texte
    // que le passage à un octet vient de lire en module (une analyse au lieu de deux) ; lu en script seulement ou pas lu, il est relu
    if (ext === '.js' && content !== esbuilt && !readAsModule) this.assertValidEsm(content, `${baseName}${ext}`)
    let finalContent = content
    if (map) {
      // Hash sur le contenu AVANT ajout du sourceMappingURL pour stabilité
      const filename = this.hashedName(baseName, ext, content)
      finalContent = `${content}\n//# sourceMappingURL=${filename}.map\n`
      const target = join(this.outputDir, filename)
      const mapTarget = `${target}.map`

      this.cleanupOldHashes(baseName, ext, [filename, `${filename}.map`])
      this.writeFileAtomic(target, finalContent)
      // le nom vient du code seul : des lignes déplacées dans le .mjs changent la carte, pas le nom
      this.writeIfChanged(mapTarget, map)
      this.emittedThisCompile.add(filename)
      return `${this.urlPrefix}/${filename}`
    }

    const filename = this.hashedName(baseName, ext, content)
    const target = join(this.outputDir, filename)

    this.cleanupOldHashes(baseName, ext, [filename])
    this.writeFileAtomic(target, content)
    this.emittedThisCompile.add(filename)
    return `${this.urlPrefix}/${filename}`
  }

  // --------------------------------------------------------------------------
  // resolveOneAsset(logicalPath) : résout UN asset logique en chemin web hashé.
  // - .coffee → compile via coffee adapter, écrit en .js
  // - .mjs    → délègue à compileMjs (component complet)
  // - autres  → copie raw avec hash sur le contenu (webp, png, etc.)
  // - missing → /MISSING_MJS_ASSET:logicalPath
  // Exposable comme callback à transpile() pour résolution PRE-compilation.
  // --------------------------------------------------------------------------
  // --------------------------------------------------------------------------
  // resolveOneImage(chemin, largeurs) : rend l'objet que `µimage(…)`
  // devient dans le code compilé.
  //
  //   { src, srcset, sizes, width, height }
  //
  // DEUX NIVEAUX, séparés à dessein (cf. bundler/image.ts) :
  //   • les DIMENSIONS natives sont lues dans l'en-tête du fichier, sans aucune
  //     dépendance — c'est elles qui suppriment le saut de mise en page, et elles
  //     marchent partout ;
  //   • les VARIANTES (plusieurs largeurs, formats modernes) exigent `sharp`,
  //     dépendance OPTIONNELLE. Absent : l'image d'origine passe telle quelle, un
  //     avertissement UNIQUE le dit, et le build n'échoue jamais pour autant.
  // --------------------------------------------------------------------------
  // variantsOf() : les variantes de `source` aux largeurs `wanted`, encodées une seule fois pour un même contenu (cf.
  // variantsMemo) ; un échec n'est pas gardé, l'appel suivant retente comme avant
  private variantsOf(source: string, bytes: Buffer, wanted: number[]): Promise<GeneratedVariant[] | null> {
    const key    = `${source}\0${wanted.join(',')}\0${this.imageConfig.formats.join(',')}\0${this.imageConfig.quality}`
    const digest = createHash('md5').update(bytes).digest('hex')
    const known  = this.variantsMemo.get(key)
    if (known && known.digest === digest) return known.variants
    const variants = this.encodeOrReuse({ bytes, baseName: basename(source, extname(source)), widths: wanted, formats: this.imageConfig.formats, quality: this.imageConfig.quality }, digest)
    this.variantsMemo.set(key, { digest, variants })
    variants.catch(() => {
      if (this.variantsMemo.get(key)?.variants === variants) this.variantsMemo.delete(key)
    })
    return variants
  }

  // encodeOrReuse() : les variantes d'une image, reprises du dossier de sortie quand l'index des images les y trouve intactes (une
  // construction d'avant les a encodées : même image, mêmes réglages, même version de sharp), encodées sinon, et l'entrée de l'index
  // remplacée ; une variante reprise suit ensuite le chemin d'une variante encodée (cf. resolveOneImage), son fichier n'est pas
  // réécrit (writeFileAtomic n'écrit pas des octets déjà là). Sans sharp, ou sans ses versions : encodées comme avant, sans index
  private async encodeOrReuse(req: VariantRequest, digest: string): Promise<GeneratedVariant[] | null> {
    const versions = await sharpVersions()
    if (versions === null) return generateVariants(req)
    this.imageIndexUsed = true
    const key  = imageIndexKey(req, digest, versions)
    const kept = readIndexedVariants(this.outputDir, req.baseName, this.loadImageIndex().get(key))
    if (kept !== null) return kept
    const variants = await generateVariants(req)
    // une image sans variante (animée, que sharp ne réécrit pas) n'y entre pas : rien à reprendre, et aucun fichier ne la bornerait
    if (variants !== null && variants.length > 0) this.loadImageIndex().set(key, variants.map(v => ({ filename: v.filename, width: v.width, format: v.format })))
    return variants
  }

  private imageIndexPath(): string {
    return join(this.outputDir, '.mjs-images.json')
  }

  // loadImageIndex() : l'index des images, lu au premier besoin ; absent, illisible ou d'une autre forme : vide (tout s'encode, il
  // est réécrit propre à la publication), jamais une erreur de construction
  private loadImageIndex(): Map<string, IndexedVariant[]> {
    if (this.imageIndex === null) {
      let text = ''
      try {
        text = readFileSync(this.imageIndexPath(), 'utf-8')
      } catch { /* pas encore d'index */ }
      this.imageIndex = parseImageIndex(text)
    }
    return this.imageIndex
  }

  // saveImageIndex() : l'index réécrit avec ses entrées dont chaque fichier est dans le dossier de sortie — celles que cette instance a
  // servies et celles d'avant (une recompilation partielle de `mjs dev` ne repasse que par les images des composants changés, un
  // composant repris du cache sur disque par aucune : leurs entrées restent) ; borné par la purge, qui retire les variantes d'une
  // image qui n'est plus citée. À la publication, seulement quand il a servi ; après la purge (`purged`), aussi quand il existe.
  // un échec d'écriture (disque plein, droits) ne fait pas échouer la construction : la suivante réencode, comme avant l'index
  private saveImageIndex(purged = false): void {
    if (!this.imageIndexUsed && !(purged && existsSync(this.imageIndexPath()))) return
    const kept = new Map([...this.loadImageIndex()].filter(([, list]) => list.every(v => existsSync(join(this.outputDir, v.filename)))))
    this.imageIndex = kept
    try {
      // dans le dossier des sources, un fichier de ce nom qui n'a pas la forme de l'index est peut-être un fichier de l'auteur : jamais
      // réécrit (cf. authorFileReject), les variantes n'y sont pas reprises d'une construction à l'autre
      if (this.writesToSources() && existsSync(this.imageIndexPath()) && !isImageIndex(readFileSync(this.imageIndexPath(), 'utf-8'))) return
      mkdirSync(this.outputDir, { recursive: true })
      this.writeIfChanged(this.imageIndexPath(), serializeImageIndex(kept))
    } catch { /* index non écrit : seule la reprise des variantes est perdue */ }
  }

  async resolveOneImage(logicalPath: string, widths: number[] = []): Promise<Record<string, unknown>> {
    const src = await this.resolveOneAsset(logicalPath)
    const source = this.locateAsset(logicalPath)?.source ?? join(this.sourceDir, logicalPath)
    if (src.startsWith('/MISSING_MJS_ASSET') || !existsSync(source)) {
      return { src, srcset: '', sizes: '', width: null, height: null }
    }
    const bytes = readFileSync(source)
    const size  = readImageSize(bytes)
    const base  = { src, srcset: '', sizes: '', width: size?.width ?? null, height: size?.height ?? null }

    // le SVG n'a rien à redimensionner : une seule ressource, qui s'adapte toute seule
    if (extname(source).toLowerCase() === '.svg') return base

    const wanted = (widths.length > 0 ? widths : this.imageConfig.widths)
      .filter(w => !size || w <= size.width)   // jamais d'agrandissement : une variante plus large que l'original n'apporte rien
      .sort((a, b) => a - b)
    if (wanted.length === 0) return base

    // sharp refuse une largeur non finie avec un message INTERNE brut (anglais, sans nommer
    // l'image) : un format non reconnu par `readImageSize` (`taille` = null) laisse passer
    // N'IMPORTE QUELLE largeur au filtre ci-dessus, `Infinity` compris (un `widths="…"` de
    // centaines de chiffres convertit en `Infinity` via `Number(...)`). Refus clair ICI, qui
    // NOMME l'image et la largeur, indépendant de toute garde faite ailleurs (`<@@img
    // widths="…">` a la sienne, côté transpiler — celle-ci tient seule).
    const infinite = wanted.find(w => !Number.isFinite(w))
    if (infinite !== undefined) {
      throw new Error(t('bundler.index.img-width-infinite', { path: logicalPath, value: String(infinite) }))
    }

    let variants: Awaited<ReturnType<typeof generateVariants>>
    try {
      variants = await this.variantsOf(source, bytes, wanted)
    } catch (e: any) {
      // une image animée est lue image par image, et sharp compte les pixels de TOUTES ses images : un GIF ou un WebP
      // animé trop lourd pour lui (souvent quelques octets sur un grand écran logique) est refusé. Le build ne s'arrête
      // pas pour autant : l'image garde son fichier d'origine, sans variante, comme un PNG ou un AVIF animé, et un
      // avertissement dit pourquoi, une fois par image (la limite de pixels, ou ce que sharp dit d'autre : image abîmée…)
      if (animatedKind(bytes)) {
        if (!this.animatedWarned.has(logicalPath)) {
          this.animatedWarned.add(logicalPath)
          // « trop de pixels » seulement quand sharp le dit ; sinon (image abîmée…) la vraie raison, sans l'affirmer à sa place
          const key = /pixel limit/i.test(e?.message ?? '') ? 'bundler.index.image-animated-too-big' : 'bundler.index.image-animated-unreadable'
          this.lintBuildWarn('image', t(key, { path: logicalPath, error: e?.message ?? String(e) }))
        }
        return base
      }
      // sharp peut échouer pour d'autres raisons qu'une largeur infinie (fichier corrompu,
      // combinaison largeur/format refusée) : jamais son message brut tout seul, toujours
      // nommer l'image concernée (cf. le message jumeau de generateVariants, qui nomme lui
      // largeur et format).
      throw new Error(t('bundler.index.img-variant-failed', { path: logicalPath, error: e?.message ?? String(e) }))
    }
    if (!variants) {
      if (!this.sharpWarned) {
        this.sharpWarned = true
        this.lintBuildWarn('image', t('bundler.index.image-sharp-missing'))
      }
      return base
    }
    // aucune variante (une image animée que sharp ne réécrit pas) : l'image d'origine passe seule
    if (variants.length === 0) return base
    for (const v of variants) {
      this.writeImage(join(this.outputDir, v.filename), v.bytes)
      this.emittedThisCompile.add(v.filename)
      this.publishedAssets.get(source)?.variants.add(v.filename)
    }
    // le `srcset` liste les largeurs ; le navigateur choisit. `src` reste l'image
    // d'origine : c'est le repli d'un navigateur qui ne comprendrait pas `srcset`.
    // Nom ENCODÉ : une espace (`photo de vacances.jpg`) coupe l'adresse et le navigateur
    // rejette tout le `srcset` ; une virgule couperait la liste
    const srcset = variants.map(v => `${this.urlPrefix}/${encodeURIComponent(v.filename)} ${v.width}w`).join(', ')
    return { ...base, srcset, sizes: '100vw' }
  }

  // --------------------------------------------------------------------------
  // assetDirs — où se cherche un fichier cité par `µasset`, `µimage` ou `<@@img>` : sourceDir d'abord, comme avant la clé,
  // puis chaque dossier de assetDirs, dans l'ordre. Ces dossiers ne portent que des fichiers copiés tels quels (images,
  // polices, sons…) ; du code (.mjs, .civet, .coffee, .js) se cherche sous sourceDir seul, où ses voisins, ses imports et
  // ses noms de module se résolvent. Chaque dossier garde ses chemins sous lui, comme sourceDir : un chemin qui en sort n'y
  // est pas cherché, un lien qui en sort fait échouer le build (cf. resolveOneAsset).
  // --------------------------------------------------------------------------
  // findInAssetDirs() : le premier dossier de assetDirs qui porte ce chemin, et le fichier trouvé ; `null` si aucun, si la
  // liste est vide ou si le chemin désigne du code
  private findInAssetDirs(logicalPath: string): { source: string; root: string } | null {
    if (this.assetDirs.length === 0 || ASSET_CODE_RE.test(logicalPath)) return null
    for (const root of this.assetDirs) {
      const source = join(root, logicalPath)
      const abs    = resolve(source)
      if (abs !== root && !abs.startsWith(root + sep)) continue
      try { if (statSync(source).isFile()) return { source, root } } catch { /* absent, ou lien cassé : pas ici */ }
    }
    return null
  }

  // locateAsset() : le fichier que resolveOneAsset publie pour ce chemin et le dossier qui le porte — sourceDir s'il l'a (le
  // même test que resolveOneAsset), sinon le premier dossier de assetDirs ; `null` quand rien ne le porte
  private locateAsset(logicalPath: string): { source: string; root: string } | null {
    const source  = join(this.sourceDir, logicalPath)
    const srcRoot = resolve(this.sourceDir)
    const abs     = resolve(source)
    if ((abs === srcRoot || abs.startsWith(srcRoot + sep)) && existsSync(source)) return { source, root: this.sourceDir }
    return this.findInAssetDirs(logicalPath)
  }

  // searchedDirs() : les dossiers fouillés pour ce chemin, dans l'ordre, pour un message d'introuvable — vide sans assetDirs
  // (le message d'avant, mot pour mot) et pour du code, qui ne se cherche que sous sourceDir
  private searchedDirs(logicalPath: string): string {
    if (this.assetDirs.length === 0 || ASSET_CODE_RE.test(logicalPath)) return ''
    return [this.sourceDir, ...this.assetDirs].join(', ')
  }

  // missingAssetError() : le refus d'un chemin cité que rien ne porte — un fichier présent hors de sourceDir est dit en dehors
  // des dossiers fouillés, pas absent (le code ne se cherche que sous sourceDir, une image aussi sous assetDirs)
  private missingAssetError(logicalPath: string): Error {
    const source  = join(this.sourceDir, logicalPath)
    const srcRoot = resolve(this.sourceDir)
    const abs     = resolve(source)
    if (abs !== srcRoot && !abs.startsWith(srcRoot + sep) && existsSync(source)) return new Error(t('bundler.index.asset-outside-sources', { path: logicalPath, dirs: this.searchedDirs(logicalPath) || this.sourceDir }))
    return new Error(t('bundler.index.asset-not-found', { path: logicalPath, dirs: this.searchedDirs(logicalPath) }))
  }

  // assetDep() : le chemin absolu que ce fichier cité entre dans les dépendances d'un composant (empreinte du cache,
  // recompilation en `mjs dev`) — celui que locateAsset retient ; sous sourceDir comme avant quand rien ne le porte, ou sans assetDirs
  private assetDep(logicalPath: string): string {
    if (this.assetDirs.length === 0) return resolve(this.sourceDir, logicalPath)
    return this.locateAsset(logicalPath)?.source ?? resolve(this.sourceDir, logicalPath)
  }

  // assetTwins() : ce fichier et le même chemin logique sous chaque dossier d'images (sourceDir, puis assetDirs) — une image
  // ajoutée, modifiée ou retirée dans l'un concerne les composants qui l'ont résolue dans un autre (la priorité peut changer)
  private assetTwins(file: string): string[] {
    if (this.assetDirs.length === 0) return [file]
    const roots = [this.sourceDir, ...this.assetDirs]
    const twins = new Set<string>([file])
    for (const home of roots) {
      if (!file.startsWith(home + sep)) continue
      const rel = relative(home, file)
      for (const root of roots) twins.add(join(root, rel))
    }
    return [...twins]
  }

  // noteShadowedAssets() : `winner` est le fichier retenu pour ce chemin ; le même chemin dans un autre dossier (sourceDir ou
  // assetDirs) est écarté, et le build avertit en nommant les deux fichiers, une fois par couple et par tour. Le même fichier
  // vu par deux dossiers (un lien, un dossier dans un autre) n'est pas un doublon.
  private noteShadowedAssets(logicalPath: string, winner: string): void {
    if (this.assetDirs.length === 0 || ASSET_CODE_RE.test(logicalPath)) return
    let retained: string
    try { retained = realpathSync(winner) } catch { return }
    for (const root of [this.sourceDir, ...this.assetDirs]) {
      const other = join(root, logicalPath)
      const abs   = resolve(other)
      if (abs !== root && !abs.startsWith(root + sep)) continue
      let real: string
      try {
        if (!statSync(other).isFile()) continue
        real = realpathSync(other)
      } catch { continue }
      if (real === retained) continue
      const couple = `${winner}\0${other}`
      if (this.assetShadowsSeen.has(couple)) continue
      this.assetShadowsSeen.add(couple)
      this.lintPush(this.pendingAssetWarnings, 'image', t('bundler.index.asset-duplicate', { path: logicalPath, chosen: winner, discarded: other }))
    }
  }

  async resolveOneAsset(logicalPath: string): Promise<string> {
    let source = join(this.sourceDir, logicalPath)
    // le dossier qui porte le fichier : sourceDir, ou un dossier de assetDirs quand sourceDir ne l'a pas (cf. findInAssetDirs)
    let root   = this.sourceDir
    // FAILLE — path traversal :
    // `µasset('../../etc/passwd')` (ou `#= require ../../…`) résolvait HORS
    // sourceDir puis COPIAIT le fichier ciblé dans outputDir (exfiltration si
    // les sources ne sont pas 100% de confiance). Confinement strict : le
    // chemin résolu doit rester SOUS sourceDir — sinon « asset introuvable ».
    const srcRoot = resolve(this.sourceDir)
    const abs     = resolve(source)
    const inside  = abs === srcRoot || abs.startsWith(srcRoot + sep)
    // Special-case `mjs_core.js` AVANT le check d'existence : le runtime
    // est hashé séparément dans outputDir, il n'a pas de fichier source dans
    // sourceDir → existsSync renverrait false et on émettrait MISSING_MJS_ASSET.
    // `this.coreHashedPath` est encore vide en phase A (le cœur se décide APRÈS les
    // composants) : rend le REPÈRE, résolu en chemin réel en phase C (cf. compile()).
    if (inside && basename(source) === 'mjs_core.js') {
      return this.coreHashedPath || this.placeholderPath('mjs_core', '.js')
    }
    if (!inside || !existsSync(source)) {
      // sourceDir ne porte pas ce chemin : le premier dossier de assetDirs qui le porte (jamais du code) ; aucun, introuvable
      const other = this.findInAssetDirs(logicalPath)
      if (!other) return `/MISSING_MJS_ASSET:${logicalPath}`
      source = other.source
      root   = other.root
    }

    // Confinement RÉEL, en plus du contrôle LEXICAL ci-dessus :
    // celui-ci ne résout jamais un symlink — un lien posé DANS sourceDir et pointant HORS de
    // sourceDir passe le test textuel (le chemin écrit reste sous sourceDir) puis son contenu
    // RÉEL (hors projet) est lu/copié tel quel. realpathSync suit le lien jusqu'à sa cible ;
    // hors du realpath de sourceDir → build en échec, jamais une copie silencieuse.
    // Même garde pour le dossier de assetDirs qui porte le fichier.
    const realSource  = realpathSync(source)
    const realSrcRoot = realpathSync(root)
    if (realSource !== realSrcRoot && !realSource.startsWith(realSrcRoot + sep)) {
      throw new Error(t('bundler.index.symlink-outside-root', { link: source, target: realSource, root: root === this.sourceDir ? undefined : 'assetDirs' }))
    }
    // assetDirs : le même chemin dans un autre dossier est écarté, et dit
    this.noteShadowedAssets(logicalPath, source)

    const ext = extname(source)
    if (isClassFile(source)) return await this.compileScriptModule(source, '.civet.mjs')
    // module MJS (`.civet.mjs`, `.coffee.mjs`, `.js.mjs`) ou bibliothèque `.civet` / `.coffee` : compilés, chacun selon sa sorte
    const moduleExt = moduleExtOf(source)
    if (moduleExt !== null) return await this.compileScriptModule(source, moduleExt)
    if (ext === '.mjs')    return await this.compileMjs(source)

    // Binaires (webp/png/etc.) : copie raw avec hash
    const baseName = basename(source, ext)
    const fileBytes = this.checkLibraryJs(readFileSync(source), source)
    // garde-fou ESM sur les assets .js bruts (cf.
    // assertParsableJs) — AVANT toute écriture/cleanup, même placement que
    // assertValidEsm en tête de writeHashed(). Scope .js uniquement : les
    // autres binaires ne sont jamais décodés en texte.
    if (ext.toLowerCase() === '.js') this.assertParsableJs(fileBytes.toString('utf-8'), `${baseName}${ext}`, source)
    // Même hygiène, scope .svg : un SVG copié tel quel est servi depuis
    // la MÊME origine que le reste du site — un <script>/on*=/javascript: embarqué s'exécute au
    // chargement direct de l'URL (ou via <object>/<iframe>). AVANT toute écriture, refus nommé.
    if (ext.toLowerCase() === '.svg') this.assertSafeSvg(fileBytes.toString('utf-8'), `${baseName}${ext}`)
    // .js : imports relatifs réécrits vers les noms publiés de ses voisins, AVANT l'empreinte
    const bytes = ext.toLowerCase() === '.js' ? this.rewriteRelativeJsImports(logicalPath, fileBytes, [], new Map()) : fileBytes
    const hash = createHash('md5').update(bytes).digest('hex').slice(0, 8)
    const filename = `${baseName}-${hash}${ext}`
    // Même correctif que writeHashed()
    // (cf. son commentaire) : écriture atomique, sinon un crash à mi-écriture
    // laisserait un asset binaire TRONQUÉ jamais réparé par les builds
    // suivants (existsSync le trouve « déjà là »).
    //
    // Cf. le commentaire détaillé de
    // `cleanupOldHashes` : contrairement à `writeHashed` (JS compilé), cette
    // copie binaire ne nettoyait JAMAIS les anciennes versions du même
    // basename — un asset réédité au fil du temps (logo.png changé 50 fois)
    // laissait 50 fichiers `logo-<hash>.png` s'accumuler indéfiniment.
    this.cleanupOldHashes(baseName, ext, [filename])
    if (IMAGE_EXT_RE.test(ext)) this.writeImage(join(this.outputDir, filename), bytes)
    else this.writeFileAtomic(join(this.outputDir, filename), bytes)
    this.emittedThisCompile.add(filename) // Équivalent raw de writeHashed() (peut émettre du .js, ex. vendor copié tel quel)
    this.notePublished(source, filename)
    return `${this.urlPrefix}/${filename}`
  }

  // --------------------------------------------------------------------------
  // checkLibraryJs : un .js copié tel quel est une bibliothèque, ni µ ajouté ni réécriture. S'il lit µ sans qu'aucune portée qui
  // englobe cette lecture ne le lie (cf. freeReads), la construction s'arrête, en développement comme en production : un module
  // qui se sert de µ s'écrit `nom.js.mjs`, compilé comme un module .civet / .coffee. Lu comme module ES, sinon comme script classique ;
  // un texte illisible des deux façons, assertParsableJs le dit
  private checkLibraryJs(bytes: Buffer, source: string): Buffer {
    // µ écrit en clair, ou par échappement dans un identifiant (barre oblique inverse puis u00b5, ou u{B5} : forme d'une sortie ASCII d'esbuild)
    if (!/\.(?:js|civet|coffee)$/i.test(source) || (!bytes.includes('µ') && !/\\u(?:00b5|\{0*b5\})/i.test(bytes.toString('utf-8')))) return bytes
    const code = bytes.toString('utf-8')
    let ast: ReturnType<typeof acorn.parse> | undefined
    for (const sourceType of ['module', 'script'] as const) {
      try {
        ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType, allowHashBang: true })
        break
      }
      catch {
        // lu de l'autre façon, ou illisible : assertParsableJs le dit, avec sa ligne
      }
    }
    if (ast && freeReads(ast, (name: string) => name.startsWith('µ')).length > 0) throw extname(source).toLowerCase() === '.js' ? new Error(t('bundler.index.js-uses-mu', { file: basename(source), name: basename(source, extname(source)) + JS_MODULE_EXT })) : libraryRefusal(source, [{ kind: 'mu', line: null }], false, '')
    return bytes
  }

  // refuseLibraryMotifs : une bibliothèque `.civet` / `.coffee` qui se sert de MJS — directive, lecture de µ, nom de rune — s'arrête ici,
  // tous ses motifs nommés d'un coup, avec les lignes de son dialecte (cf. libraryDialectMotifs) ; µ et les runes se lisent sur le texte
  // directives blanchies (`cleaned`) compilé par son seul langage : un texte qu'il ne lit pas s'arrête sur son erreur, sauf quand ses
  // directives suffisent au refus
  private async rejectLibraryPatterns(src: string, cleaned: string, file: string, lang: 'civet' | 'coffee'): Promise<void> {
    const directives = libraryDirectives(src, cleaned, lang)
    let read = null as { code: string, map?: string } | null
    try {
      read = await getAdapter(lang).compileToJs(cleaned, { fileName: basename(file), bare: true })
    }
    catch (e) {
      if (directives.length === 0) throw e
    }
    const mu          = read === null ? [] : await this.libraryMuPatterns(read.code, read.map, cleaned)
    const assignments = read === null || lang !== 'civet' ? [] : await this.libraryAssignmentPatterns(read.code, read.map, cleaned)
    if (directives.length === 0 && mu.length === 0 && assignments.length === 0) return
    const dialect = read === null ? { patterns: [], more: false } : await this.libraryDialectPatterns(cleaned, lang, read.code, file)
    // une affectation que la passe du dialecte déclare aussi (`r = …` réécrit `r .= …`) : nommée une fois, avec son nom
    const named  = new Set(assignments.map(m => m.line).filter(l => l !== null))
    throw libraryRefusal(file, [...directives, ...mu, ...assignments, ...dialect.patterns.filter(m => m.kind !== 'assignment' || !named.has(m.line))], dialect.more, lang)
  }

  // libraryAssignmentMotifs : les affectations à un nom jamais déclaré du code d'une bibliothèque `.civet` compilé par Civet seul (`js`)
  // — ni dans sa portée ni au-dessus, ni importé, ni paramètre, ni global du navigateur (cf. freeAssignments, BROWSER_GLOBALS) —, que
  // le navigateur arrête à l'exécution (`ReferenceError`, module strict) : chacune avec son nom, à sa ligne du texte lu (`texte`) quand
  // sa carte (`map`) la donne et que cette ligne porte le nom. CoffeeScript déclare lui-même toute variable qu'il voit affectée : une
  // bibliothèque `.coffee` n'en a pas, elle n'est pas lue ici
  private async libraryAssignmentPatterns(js: string, map: string | undefined, text: string): Promise<LibraryPattern[]> {
    let ast: ReturnType<typeof acorn.parse>
    try {
      ast = acorn.parse(js, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true })
    }
    catch {
      // code que le lecteur de modules ne lit pas : rien à nommer ici, la comparaison au texte lu par MJS décide (cf. checkLibraryDialect)
      return []
    }
    const free = freeAssignments(ast, isBrowserGlobal)
    if (free.length === 0) return []
    const { sourceLineOf } = await import('../transpiler/index.js')
    const lines = text.split('\n')
    return free.map(({ name, node }) => {
      const n = sourceLineOf(js, map, node.start)
      return { kind: 'assignment' as const, line: n !== null && new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(lines[n - 1] ?? '') ? n : null, detail: name }
    })
  }

  // libraryMuMotifs : les lectures de µ qu'aucune portée ne lie (cf. freeReads) et les noms de rune (`µ$x`, `µ$$x` : état, magasin,
  // une écriture de MJS même liée — Civet seul en ferait une variable) du code d'une bibliothèque compilé par son seul langage (`js`), à
  // leur ligne du texte lu (`texte`) quand sa carte (`map`) la donne et que cette ligne porte bien le nom ; une lecture de µ par ligne,
  // un nom de rune une fois
  private async libraryMuPatterns(js: string, map: string | undefined, text: string): Promise<LibraryPattern[]> {
    if (!js.includes('µ')) return []
    const { sourceLineOf } = await import('../transpiler/index.js')
    const lines            = text.split('\n')
    const line             = (offset: number, name: string): number | null => {
      const n = sourceLineOf(js, map, offset)
      return n !== null && lines[n - 1]?.includes(name) ? n : null
    }
    const patterns = [] as LibraryPattern[]
    const seen   = new Set<string>()
    const note   = (m: LibraryPattern) => {
      const key = m.kind === 'rune' ? 'rune ' + m.detail : 'mu ' + m.line
      if (!seen.has(key)) patterns.push(m)
      seen.add(key)
    }
    try {
      for (const token of acorn.tokenizer(js, { ecmaVersion: 'latest', sourceType: 'module' }) as Iterable<any>) if (token.type.label === 'name' && String(token.value).startsWith('µ$')) note({ kind: 'rune', line: line(token.start, String(token.value)), detail: String(token.value) })
    }
    catch {
      // texte que le lecteur de modules ne lit pas : ses runes restent sans motif, la lecture de µ ci-dessous décide
    }
    let ast: ReturnType<typeof acorn.parse> | undefined
    for (const sourceType of ['module', 'script'] as const) {
      try {
        ast = acorn.parse(js, { ecmaVersion: 'latest', sourceType, allowHashBang: true })
        break
      }
      catch {
        // lu de l'autre façon, ou illisible : pas de lecture de µ à nommer
      }
    }
    for (const { name, node } of ast ? freeReads(ast, (n: string) => n.startsWith('µ') && !n.startsWith('µ$')) : []) note({ kind: 'mu', line: line(node.start, name) })
    return patterns
  }

  // libraryDialectMotifs : les lignes du dialecte de MJS d'une bibliothèque — celles que sa passe de dialecte réécrit (cf.
  // applyCivetDialectSugar, qui garde les lignes), chacune gardée quand, seule réécrite, elle change ce que compile son langage (`ref` :
  // le texte compilé tel quel ; une ligne dont la réécriture seule ne se compile plus n'est pas sûre : écartée) ; la vérification
  // s'arrête à MOTIFS_MAX lignes gardées, `more` quand une autre ligne gardée suit, ou à trois fois MOTIFS_MAX essais
  private async libraryDialectPatterns(text: string, lang: 'civet' | 'coffee', ref: string, file: string): Promise<{ patterns: LibraryPattern[], more: boolean }> {
    const { applyCivetDialectSugar } = await import('../transpiler/sugar.js')
    let sugared = text
    try {
      sugared = applyCivetDialectSugar(text, lang)
    }
    catch {
      // une écriture que la passe refuse (`isnt` pris pour un nom) : aucune ligne sûre
    }
    const before = text.split('\n')
    const after  = sugared.split('\n')
    const patterns = [] as LibraryPattern[]
    if (sugared === text || before.length !== after.length) return { patterns, more: false }
    let kept     = 0
    let attempts = 0
    for (let i = 0; i < before.length && attempts < 3 * PATTERNS_MAX; i++) {
      if (before[i] === after[i]) continue
      attempts++
      const only = [...before.slice(0, i), after[i], ...before.slice(i + 1)].join('\n')
      if (!await Promise.resolve().then(() => getAdapter(lang).compileToJs(only, { fileName: basename(file), bare: true })).then(r => r.code !== ref, () => false)) continue
      if (kept === PATTERNS_MAX) return { patterns, more: true }
      kept++
      for (const kind of dialectKinds(before[i], after[i])) patterns.push({ kind, line: i + 1 })
    }
    return { patterns, more: false }
  }

  // hasMuName : un nom du code qui contient µ (variable, propriété, étiquette, champ privé : µ lu, `µt := …`, `o.µx`), lu sur son arbre
  // (module, sinon script) ; µ écrit dans un commentaire, une chaîne, un gabarit ou une expression régulière n'en est pas un. Un code que
  // le lecteur ne lit d'aucune façon compte comme en ayant un
  private hasMuName(js: string): boolean {
    for (const sourceType of ['module', 'script'] as const) {
      let ast: any
      try {
        ast = acorn.parse(js, { ecmaVersion: 'latest', sourceType, allowHashBang: true })
      }
      catch {
        // lu de l'autre façon, ou illisible
        continue
      }
      const stack = [ast]
      while (stack.length > 0) {
        const n = stack.pop()
        if ((n.type === 'Identifier' || n.type === 'PrivateIdentifier') && n.name.includes('µ')) return true
        for (const v of Object.values(n)) for (const e of Array.isArray(v) ? v : [v]) if (typeof e?.type === 'string') stack.push(e)
      }
      return false
    }
    return true
  }

  // checkLibraryDialect : le code d'une bibliothèque `.civet` / `.coffee` compilé par son seul langage (`js`) et le même texte lu par MJS,
  // pré-passe comprise (`mjs`, `null` : MJS ne le lit pas) — un texte que MJS compilerait autrement est écrit dans le dialecte de MJS
  // (commentaire `#` de Civet, boucle `for … in`, affectation que MJS seul déclare…) et changerait de sens en silence : refus, avec ses
  // lignes (cf. libraryDialectMotifs), sans ligne quand aucune ligne réécrite ne le montre. Un code dont un nom contient µ (cf.
  // hasMuName) n'est pas comparé : la lecture de µ et les noms de rune y ont décidé (cf. refuseLibraryMotifs) ; µ écrit dans un
  // commentaire, une chaîne, un gabarit ou une expression régulière n'en dispense pas
  private async checkLibraryDialect(js: string, mjs: string | null, src: string, file: string, lang: 'civet' | 'coffee'): Promise<string> {
    if (mjs === null || (js.includes('µ') && this.hasMuName(js)) || (lang === 'civet' ? autoDeclareTopLevelBareAssignments(mjs, basename(file)) : mjs) === js) return js
    const { patterns, more } = await this.libraryDialectPatterns(src, lang, js, file)
    throw libraryRefusal(file, patterns.length > 0 ? patterns : [{ kind: 'dialect', line: null }], more, lang)
  }

  // libraryImports : une bibliothèque importe ses voisines par un import natif relatif (`import { f } from './outil.civet'`) ; une voisine
  // qui est du code de sourceDir (bibliothèque, module MJS) passe par la résolution des `@import` (`µasset('chemin')`, cf.
  // resolveMagicAssets) et se charge sous son nom à empreinte. Publiée à plat sous son propre nom à empreinte, la bibliothèque ne
  // chargerait pas un import relatif sans extension (le navigateur ne la devine pas), ni le chemin d'un fichier du projet écrit depuis
  // sourceDir sans `./` ni `../` (lu comme un nom de paquet) : refus, chacun à sa ligne (`i` : la ligne du fichier d'une position
  // du code, jamais inventée ; gardée quand elle porte le chemin), avec le chemin à écrire quand un seul fichier du projet répond. Le
  // reste (paquet, adresse, fichier absent écrit avec son extension) reste tel quel
  private libraryImports(js: string, file: string, lineOf: (offset: number) => number | null, src: string): string {
    let ast: any
    try {
      ast = acorn.parse(js, { ecmaVersion: 'latest', sourceType: 'module' })
    }
    catch {
      return js
    }
    let out      = js
    const faults = [] as string[]
    for (const n of [...ast.body].reverse()) {
      const spec = /^(?:Import|ExportNamed|ExportAll)Declaration$/.test(n.type) ? n.source : null
      if (typeof spec?.value !== 'string') continue
      const isRelative = /^\.\.?\//.test(spec.value)
      const target     = isRelative ? resolve(dirname(file), spec.value) : join(this.sourceDir, spec.value)
      const logic      = relative(this.sourceDir, target)
      if (isRelative && MODULE_OR_JS_RE.test(target)) {
        if (!logic.startsWith('..') && !isAbsolute(logic) && existsSync(target)) out = out.slice(0, spec.start) + JSON.stringify(`µasset('${logic.split(sep).join('/')}')`) + out.slice(spec.end)
        continue
      }
      // chemin depuis sourceDir : jamais un nom à adresse (`node:fs`, `https:`) ni un chemin absolu ; un paquet n'y répond pas
      const noExtension = isRelative && extname(spec.value) === ''
      const root        = !isRelative && !spec.value.startsWith('/') && !/^[a-z][a-z0-9+.-]*:/i.test(spec.value)
      const found       = noExtension || root ? this.libraryTargets(target) : []
      if (!noExtension && found.length === 0) continue
      const line  = lineOf(spec.start)
      const exact = found.length === 1 ? relative(dirname(file), found[0]).split(sep).join('/') : ''
      faults.push(t('bundler.index.library-import-will-not-load', { file: relative(this.sourceDir, file).split(sep).join('/'), line: line !== null && src.split('\n')[line - 1]?.includes(spec.value) ? line : undefined, path: spec.value, kind: isRelative ? 'extension' : 'root', correct: exact === '' || exact.startsWith('../') ? exact : './' + exact }))
    }
    if (faults.length > 0) throw new Error(faults.reverse().join('\n'))
    return out
  }

  // libraryTargets : les fichiers de code de sourceDir qu'un chemin d'import désigne — lui-même s'il porte une extension de code, sinon
  // lui suivi de l'une d'elles
  private libraryTargets(target: string): string[] {
    const attempts = MODULE_OR_JS_RE.test(target) ? [target] : ['.civet', '.coffee', '.js', ...MJS_MODULE_EXTS].map(e => target + e)
    return attempts.filter(c => {
      const logic = relative(this.sourceDir, c)
      return !logic.startsWith('..') && !isAbsolute(logic) && existsSync(c) && statSync(c).isFile()
    })
  }

  // rewriteRelativeJsImports : un .js copié tel quel qui importe un voisin par chemin relatif
  // (`import … from './rng.js'`, `export … from`, import nu, `import('./x.js')`) le chercherait sous
  // son nom source dans outputDir, où le voisin n'existe que sous son nom à empreinte : 404 à
  // l'exécution ; chaque voisin présent sous sourceDir est donc publié (publishJsNeighbor) et le
  // chemin réécrit vers `./<nom publié>`, tout étant à plat dans outputDir
  // laissés tels quels : voisin absent, hors sourceDir, compilé (.civet/.coffee/.mjs) ; aucun import
  // réécrit → octets d'origine rendus tels quels
  // `chain` : fichiers .js au-dessus de celui-ci (cycle) ; `published` : voisins déjà publiés pour
  // ce fichier racine, chacun traité une fois (un arbre de modules partagés, lodash-es, compte
  // bien plus de chemins que de fichiers)
  // --------------------------------------------------------------------------
  private rewriteRelativeJsImports(logicalPath: string, bytes: Buffer, chain: string[], published: Map<string, string | null>): Buffer {
    const code  = bytes.toString('utf-8')
    const specs = this.importsOfJs(join(this.sourceDir, logicalPath), code)
    if (specs.length === 0) return bytes
    const here  = posix.normalize(logicalPath)
    let out     = ''
    let cursor  = 0
    let changed = false
    for (const s of specs) {
      const filename = this.publishJsNeighbor(posix.join(posix.dirname(here), s.value), [...chain, here], published)
      // un nom qui fermerait la chaîne JS (guillemet, antislash, fin de ligne) n'est jamais injecté
      if (filename === null || /['"\\\n\r]/.test(filename)) continue
      const quote = code[s.start]
      out    += code.slice(cursor, s.start) + quote +'./'+ filename + quote
      cursor  = s.end
      changed = true
    }
    return changed ? Buffer.from(out + code.slice(cursor), 'utf-8') : bytes
  }

  // publishJsNeighbor : publie UN voisin importé par un .js copié, avec les gardes de resolveOneAsset
  // (confinement lexical puis réel, .js lisible, SVG sûr), ses propres imports relatifs réécrits
  // d'abord ; rend le nom publié, `null` quand l'import doit rester tel quel
  // cycle (a.js → b.js → a.js) : erreur de build, une empreinte de contenu ne peut pas nommer deux
  // fichiers qui se citent l'un l'autre
  private publishJsNeighbor(logicalPath: string, chain: string[], published: Map<string, string | null>): string | null {
    if (chain.includes(logicalPath)) throw new Error(t('bundler.index.cycle-import-js-copies', { chain: [...chain, logicalPath].join(' → ') }))
    const known = published.get(logicalPath)
    if (known !== undefined) return known
    const filename = this.publishJsNeighborOnce(logicalPath, chain, published)
    published.set(logicalPath, filename)
    return filename
  }

  private publishJsNeighborOnce(logicalPath: string, chain: string[], published: Map<string, string | null>): string | null {
    const source  = join(this.sourceDir, logicalPath)
    const srcRoot = resolve(this.sourceDir)
    const abs     = resolve(source)
    if (abs !== srcRoot && !abs.startsWith(srcRoot + sep)) return null
    if (!existsSync(source) || !statSync(source).isFile()) return null
    const ext = extname(source)
    if (ext === '.civet' || ext === '.coffee' || ext === '.mjs' || basename(source) === 'mjs_core.js') return null
    const realSource  = realpathSync(source)
    const realSrcRoot = realpathSync(this.sourceDir)
    if (realSource !== realSrcRoot && !realSource.startsWith(realSrcRoot + sep)) {
      throw new Error(t('bundler.index.symlink-outside-root', { link: source, target: realSource }))
    }
    const baseName  = basename(source, ext)
    const fileBytes = this.checkLibraryJs(readFileSync(source), source)
    if (ext.toLowerCase() === '.js') this.assertParsableJs(fileBytes.toString('utf-8'), `${baseName}${ext}`, source)
    if (ext.toLowerCase() === '.svg') this.assertSafeSvg(fileBytes.toString('utf-8'), `${baseName}${ext}`)
    const bytes    = ext.toLowerCase() === '.js' ? this.rewriteRelativeJsImports(logicalPath, fileBytes, chain, published) : fileBytes
    const filename = `${baseName}-${createHash('md5').update(bytes).digest('hex').slice(0, 8)}${ext}`
    this.cleanupOldHashes(baseName, ext, [filename])
    this.writeFileAtomic(join(this.outputDir, filename), bytes)
    this.emittedThisCompile.add(filename)
    this.notePublished(source, filename)
    return filename
  }

  // resolveAssetPatterns() : un µasset au nom calculé (`µasset "sounds/chess/pick-#{n}.mp3"` de Civet et de CoffeeScript, le gabarit de
  // JavaScript, la concaténation `'a/' + n + '.mp3'`, l'attribut du gabarit, l'appel posé dans une chaîne ou un gabarit, `µasset?(…)`, les
  // alias `mjsasset` et `mjs.asset` : tous compilés en un appel). Le motif se lit sur l'argument : une partie calculée vaut un morceau,
  // d'au moins un caractère, d'UN nom de dossier ou de fichier (jamais un `/`). Les fichiers qui y répondent sont cherchés comme un chemin
  // écrit (sourceDir, puis chaque dossier d'assetDirs, le premier gagne), publiés sous empreinte, et leur table (partie calculée →
  // adresse) remplace l'appel dans le seul code de l'unité qui l'écrit : une page sans nom calculé ne reçoit rien. À l'exécution, un nom
  // absent de la table rend une adresse vide ; en développement, il avertit. Le nom d'asset resté dans le code est RÉSOLU ou REFUSÉ,
  // jamais laissé au navigateur (où `µ.asset` n'existe pas) : un chemin écrit (posé dans un gabarit, où la passe des chemins écrits ne
  // regarde pas, ou appelé par `?.(`) est résolu comme `µasset('…')` ; refus pour un motif trop large (rien d'écrit avant la première
  // partie calculée, pas d'extension écrite après la dernière), un nom passé tel quel (`µasset nom`), un argument qui ne se lit pas, la
  // rune prise comme valeur (`.map(µasset)`, `f = µasset`, `µasset.call`, `µ['asset']`, `window.mjs.asset`), un motif auquel aucun
  // fichier ne répond ou qui ne vise que du code (.mjs, .civet, .coffee, .js : µimport les charge). `authored` : le texte de l'auteur,
  // d'où un refus tire la ligne de l'appel ; `dirs` reçoit le dossier de chaque motif (surveillé sous `mjs dev`)
  private async resolveAssetPatterns(content: string, sources?: Set<string>, authored?: string, dirs?: Set<string>): Promise<string> {
    if (!ASSET_COMPUTED_HINT_RE.test(content)) return content
    const code   = maskInertKeepingTemplateCode(content)
    const reject = (key: Parameters<typeof t>[0], at: number, shape: RegExp, vars: Record<string, string> = {}) => new Error(t(key, { ...vars, call: authoredLine(authored, shape) ?? content.slice(at, at + 60).split('\n')[0] }))
    for (const m of content.matchAll(ASSET_INDEX_RE)) {
      if (code[m.index!] === content[m.index!]) throw reject('bundler.index.asset-value', m.index!, ASSET_INDEX_SHAPE)
    }
    let out    = ''
    let cursor = 0
    for (const m of content.matchAll(ASSET_NAME_RE)) {
      const before = m.index! > 0 ? content[m.index! - 1] : ''
      if (m.index! < cursor || code[m.index!] !== content[m.index!] || /[\w$]/.test(before)) continue
      if (before === '.') throw reject('bundler.index.asset-value', m.index!, ASSET_MEMBER_SHAPE)
      if (!m[2]) throw reject('bundler.index.asset-value', m.index!, ASSET_VALUE_SHAPE)
      const arg = readAssetArgument(content, m.index! + m[0].length)
      if (!arg || arg.expression !== undefined) throw reject('bundler.index.asset-shape-not-read', m.index!, assetShape(arg?.expression))
      const texts    = arg.texts
      const head     = texts[0]
      const tail     = texts[texts.length - 1]
      const globText = texts.join('*')
      out           += content.slice(cursor, m.index)
      cursor         = arg.end
      if (texts.length === 1) {
        if (sources) sources.add(this.assetDep(head))
        out += JSON.stringify(await this.resolveOneAsset(head))
        continue
      }
      if (head === '' || !/\.[A-Za-z0-9]+$/.test(tail)) throw reject('bundler.index.asset-pattern-too-large', m.index!, patternShape(texts, arg.concat), { pattern: globText })
      const pattern = new RegExp('^' + texts.map(escapeRegExp).join('[^/]+') + '$')
      const dir     = head.slice(0, head.lastIndexOf('/') + 1)
      const deep    = globText.slice(dir.length).includes('/')
      const found   = new Set<string>()
      let codeFile  = ''
      for (const root of [this.sourceDir, ...this.assetDirs]) {
        const base = join(root, dir)
        if (dirs) dirs.add(resolve(base))
        if (!existsSync(base) || !statSync(base).isDirectory()) continue
        for (const rel of readdirSync(base, { recursive: deep }) as string[]) {
          const lp = dir + rel.split(sep).join('/')
          if (!pattern.test(lp) || !statSync(join(base, rel)).isFile()) continue
          if (ASSET_CODE_RE.test(lp)) codeFile ||= lp
          else found.add(lp)
        }
      }
      if (found.size === 0 && codeFile) throw new Error(t('bundler.index.asset-pattern-code', { pattern: globText, file: codeFile }))
      if (found.size === 0) throw new Error(t('bundler.index.asset-pattern-no-file', { pattern: globText, dirs: this.searchedDirs(head) }))
      const pairs = await Promise.all([...found].sort().map(async (lp) => {
        if (sources) sources.add(this.assetDep(lp))
        const name = lp.slice(head.length, lp.length - tail.length)
        // `__proto__` en clé calculée : écrit en clair, il poserait le prototype de la table (refusé par esbuild et par la garde ESM)
        return `${name === '__proto__' ? '["__proto__"]' : JSON.stringify(name)}:${JSON.stringify(await this.resolveOneAsset(lp))}`
      }))
      const table = `({__proto__:null,${pairs.join(',')}})`
      if (this.isProd()) {
        out += `(${table}[${arg.key}]||"")`
        continue
      }
      const [beforeName, after] = t('bundler.index.asset-name-missing', { name: '%NOM%', pattern: globText }).split('%NOM%')
      out += `((k)=>${table}[k]||(console.warn(${JSON.stringify(beforeName + head)}+k+${JSON.stringify(tail + after)}),""))(${arg.key})`
    }
    return out + content.slice(cursor)
  }

  // notePatternDeps() : les fichiers et le dossier des motifs de µasset d'une unité, en dépendances inverses (cf. updatePartialDependents,
  // appelée avant) : sous `mjs dev`, un fichier modifié, ajouté ou retiré sous le dossier d'un motif recompile l'unité qui l'écrit
  private notePatternDeps(parent: string, deps: Set<string>): void {
    for (const dep of deps) {
      if (this.diskCacheDir !== '') this.depStateRead(dep)
      let set = this.partialDependents.get(dep)
      if (!set) {
        set = new Set()
        this.partialDependents.set(dep, set)
      }
      set.add(parent)
    }
  }

  // resolveMagicAssets : applique resolveOneAsset sur tous les `µasset(...)` /
  // `µ.asset(...)` / `mjsasset(...)` / `mjs.asset(...)` d'un texte. Reste
  // utile en post-compilation pour les patterns générés (template, mjs_core).
  // Même élargissement que
  // preResolveAssets (cf. son commentaire) : reconnaît désormais aussi la
  // forme `mjs.asset(...)` (sigil alternatif), pas seulement `µ`. `sources` : l'appelant qui suit ce que le texte cite
  // comme dépendances y reçoit le chemin ABSOLU de chaque source résolue (cf. assetSources de preResolveAssets).
  async resolveMagicAssets(content: string, sources?: Set<string>, authored?: string, dirs?: Set<string>): Promise<string> {
    // un `µasset(...)` cité en simple EXEMPLE dans un gabarit compilé en chaîne
    // (`export helpText = \`...µasset('x')...\``, doc/tuto d'un module) ne doit jamais être
    // résolu : sur la vue masquée (chaînes/gabarits/commentaires blanchis, même longueur), seul
    // le jeton de tête d'un VRAI appel reste visible tel quel — celui d'un exemple, avalé par le
    // gabarit qui l'entoure, disparaît avec le reste (blanchi). La forme à guillemet EXTÉRIEUR
    // (`"µasset('…')"`, émise par le compilateur lui-même pour `@import`) reste TOUJOURS résolue
    // sans cette garde : ce motif n'est jamais un texte d'exemple, et ses propres guillemets se
    // font eux aussi blanchir en bloc (rien à distinguer dessus).
    const masked  = maskInertSameLength(content)
    // un « chemin » qui porte son propre guillemet enjambe une concaténation (`µasset('a/' + n + '.mp3')`), et un appel lu sur un autre objet
    // (`globalThis.µ.asset('x')`) n'est pas la rune : laissés à resolveAssetPatterns, qui lit la première en motif et refuse le second
    const matches = [...content.matchAll(ASSET_RE)].filter(m => (m[1] !== '' || masked[m.index!] === content[m.index!]) && !m[4].includes(m[3]) && (m[1] !== '' || !/[\w$.]/.test(content[m.index! - 1] ?? '')))
    let result = content
    if (matches.length > 0) {
      // PERF — dédup par logicalPath :
      // resolveOneAsset (I/O disque + copie hashée) UNE seule fois par chemin,
      // pas une fois par occurrence.
      const uniquePaths = [...new Set(matches.map((m) => m[4]))]
      if (sources) for (const lp of uniquePaths) sources.add(this.assetDep(lp))
      const webPaths = new Map<string, string>()
      await Promise.all(uniquePaths.map(async (lp) => {
        webPaths.set(lp, await this.resolveOneAsset(lp))
      }))
      // Remplacement par POSITION (jamais un `.replace(ASSET_RE, fn)` global sur tout
      // `content` : il retrouverait aussi les occurrences filtrées ci-dessus) — un seul
      // passage, la valeur est CONCATÉNÉE (jamais passée à `.replace()`) : aucune
      // interprétation des patterns spéciaux (`$&`, `$1`, `` $` ``, `$'`, `$$`) qu'un
      // `webPath` contenant `$` (urlPrefix/outputDir inhabituel) pourrait sinon injecter.
      let out    = ''
      let cursor = 0
      for (const m of matches) {
        const [outerQuote, bs, innerQuote, logicalPath] = [m[1], m[2], m[3], m[4]]
        const webPath = webPaths.get(logicalPath)!
        out    += content.slice(cursor, m.index)
        // Guillemet EXTÉRIEUR présent (`"µasset('…')"` entier) → remplace TOUT
        // (guillemets externes inclus), comme avant. Sinon → ré-échappe le
        // webPath avec le MÊME guillemet/backslash que la source (cf.
        // commentaire de ASSET_RE ci-dessus).
        out    += outerQuote ? `${outerQuote}${webPath}${outerQuote}` : `${bs}${innerQuote}${webPath}${bs}${innerQuote}`
        cursor  = m.index! + m[0].length
      }
      result = out + content.slice(cursor)
    }
    // Motif dominant de ce genre de bogue :
    // « erreur avalée → build vert ». Un placeholder `/MISSING_MJS_ASSET:xxx`
    // qui survit JUSQU'ICI (dernier point de passage avant minify+écriture,
    // pour les 2 call-sites de cette fonction) signifie qu'un asset référencé
    // dans le code n'a JAMAIS pu être résolu — jusqu'ici, ce placeholder
    // partait tel quel dans le fichier écrit sur disque, SANS AUCUNE erreur
    // ni warning : un lien/image cassé en prod, découvert seulement par un
    // utilisateur qui clique dessus. Une compilation ne doit JAMAIS réussir
    // avec un asset non résolu — on throw pour que l'appelant (_compileMjsInner
    // / _compileScriptModuleInner) le remonte dans stats.errors.
    // Un `µasset('chemin')` AFFICHÉ en EXEMPLE dans un `<pre>`/`<code>` de doc/tuto reste
    // maintenant verbatim (filtré ci-dessus par le masquage, jamais résolu ni transformé en
    // placeholder) : le masquage `<pre>`/`<code>` ci-dessous protège désormais surtout le
    // jumeau côté transpiler (`replaceMagicAssets`, hors périmètre ici), qui peut encore
    // laisser fuir un `MISSING_MJS_ASSET` dans un bloc de doc à un stade antérieur du pipeline.
    // Un vrai asset manquant HORS `<pre>` reste, lui, fatal.
    result = await this.resolveAssetPatterns(result, sources, authored, dirs)
    const stillMissing = maskCodeBlocks(result).match(/\/MISSING_MJS_ASSET:([^\s'"]+)/)
    if (stillMissing) {
      throw this.missingAssetError(stillMissing[1])
    }
    return result
  }

  // --------------------------------------------------------------------------
  // prepareExternalManifest() (ex-bundleExternalManifest) : lit le manifest externe
  // (directives `#= require` / `#= require_dir` / `#= require_tree`, dédupe (require_once),
  // compile .coffee/.civet en JS, concatène) — PHASE A (cœur encore inconnu, en-tête `import
  // { µ } from '<REPÈRE du cœur>';`). No-op (aucune unité, `manifest['__external'] = ''`) si
  // le fichier manifest est absent ou ne contient que du contenu vide. Sinon, part en attente
  // d'émission topologique (phase C, cf. compile()) — jamais de cache pour cette unité
  // (comportement identique à avant : recompilée en entier à CHAQUE compile()).
  // --------------------------------------------------------------------------
  async prepareExternalManifest(): Promise<void> {
    this.manifest['__external'] = ''
    // Même si le manifest externe est
    // absent, `externalManifestDeps` doit refléter "plus aucune dep" (sinon
    // un `watch()` qui a déjà ajouté d'anciens chemins au watcher continue
    // de les surveiller pour rien après suppression du manifest externe).
    if (!existsSync(this.manifestExternal)) { this.externalManifestDeps = new Set(); return }

    const visited = new Set<string>()
    const buffer: string[] = []
    await this._processManifestNode(this.manifestExternal, visited, buffer, true)
    // Capturé AVANT le early-return "buffer vide" ci-dessous : `visited`
    // inclut déjà le manifest externe lui-même (et ses require transitifs)
    // même si son contenu ne produit finalement aucun code (tout commenté,
    // etc.) — `watch()` doit quand même le surveiller pour détecter un futur
    // ajout de contenu.
    this.externalManifestDeps = visited
    if (buffer.length === 0) return

    // Le bundle s'exécute en module ES → on importe `µ` explicitement
    // (sinon les imports ne sont pas hoistés et le code ne voit que globalThis.µ). 
    // repère du cœur (pas encore connu en phase A), résolu en phase C.
    const header = `import { µ } from '${this.placeholderPath('mjs_core', '.js')}';`
    const concatenated = [header, ...buffer].join('\n')
    const features = [...scanCompiledFeatures(concatenated)]
    // les collections que nomme le code du manifeste externe (cf. scanCollections), comme pour un composant
    features.push(...scanCollections(concatenated))
    // un accès à µ que le relevé ne sait pas résoudre : le fichier qui le porte (retrouvé par l'en-tête de son morceau, les trois
    // derniers segments de son chemin), sa ligne lue dans sa source ; le manifeste lui-même à défaut
    if (features.includes(OPAQUE_MU)) {
      const name    = /^\/\/ === (.*) ===/.exec(buffer.find(b => opaqueMuOffset(b) !== -1) ?? '')?.[1]
      const carrier = (name === undefined || name === '(manifest)' ? undefined : [...visited].find(v => v.split('/').slice(-3).join('/') === name)) ?? this.manifestExternal
      features.push(opaqueMuSignal(relative(this.projectDir, carrier), opaqueMuSourceLine(readFileSync(carrier, 'utf-8'))))
    }
    // `µ.ajax` lu en entier : situé de la même façon
    if (features.includes(OPAQUE_AJAX)) {
      const name    = /^\/\/ === (.*) ===/.exec(buffer.find(b => opaqueAjaxOffset(b) !== -1) ?? '')?.[1]
      const carrier = (name === undefined || name === '(manifest)' ? undefined : [...visited].find(v => v.split('/').slice(-3).join('/') === name)) ?? this.manifestExternal
      features.push(opaqueAjaxSignal(relative(this.projectDir, carrier), opaqueAjaxSourceLine(readFileSync(carrier, 'utf-8'))))
    }
    for (const f of features) this.pendingFeatures.add(f)
    // symboles du CONTRAT — jumeau de compileMjsCold (cf. core-contract.ts). Le manifeste externe
    // n'a pas d'entrée de cache : rien à réinjecter ailleurs, il est reconstruit à chaque tour.
    for (const c of collectCoreCalls(concatenated)) this.pendingCoreCalls.add(c)
    // sur le code NON MINIFIÉ (cf. bandeau de compileMjsCold) — pas besoin d'attendre la
    // minification différée plus bas.
    const deps = this.extractPlaceholderDeps(concatenated)
    this.manifest['__external'] = this.placeholderPath('mjs_external', '.js')
    // Minification DIFFÉRÉE (cf. bandeau de `pendingMinifyTasks` sur compileMjsCold), noms
    // d'instance relevés sur le code NON MINIFIÉ comme pour toute unité — jamais en cache, ils
    // sont relevés à chaque tour.
    this.pendingMinifyTasks.push({
      stem: 'mjs_external',
      names: this.shouldMinify() ? collectInstanceNames(concatenated) : [],
      minify: async names => {
        return minifyJs(concatenated, {
          force: this.shouldMinify(),
          filename: 'mjs_external.js',
          mangleCache: names ?? this.mangleCache,
          logLevel: this.prodLogLevel(),
          dev: !this.isProd(),
        })
      },
      finish: minified => {
        this.pendingUnits.set('mjs_external', { kind: 'cold', file: this.manifestExternal, stem: 'mjs_external', ext: '.js', code: minified.code, deps, features })
      },
    })
  }

  private async _processManifestNode(
    filePath: string,
    visited: Set<string>,
    buffer: string[],
    isManifestRoot: boolean,
  ): Promise<void> {
    if (!existsSync(filePath)) return
    // chemin RÉEL : le même fichier vu par deux chemins (lien) n'est lu qu'une fois
    const real = realpathSync(filePath)
    if (visited.has(real)) return
    visited.add(real)

    const ext = extname(real)
    const content = readFileSync(real, 'utf-8')
    const fromDir = dirname(real)

    const codeLines: string[] = []
    const deps: string[] = []

    for (const line of content.split('\n')) {
      let m: RegExpMatchArray | null
      if ((m = line.match(/^\s*#=\s*require\s+(.+?)\s*$/))) {
        deps.push(...this._confineManifestDeps(this._resolveRequire(m[1], fromDir), line, real))
      } else if ((m = line.match(/^\s*#=\s*require_dir\s+(.+?)\s*$/))) {
        deps.push(...this._confineManifestDeps(this._resolveRequireDir(m[1], fromDir, false), line, real))
      } else if ((m = line.match(/^\s*#=\s*require_tree\s+(.+?)\s*$/))) {
        deps.push(...this._confineManifestDeps(this._resolveRequireDir(m[1], fromDir, true), line, real))
      } else {
        codeLines.push(line)
      }
    }

    // Dépendances d'abord (ordre topologique)
    for (const dep of deps) {
      await this._processManifestNode(dep, visited, buffer, false)
    }

    // Code restant de CE fichier (les directives ont été stripées)
    const code = codeLines.join('\n').trim()
    if (code === '') return

    // Si c'est le manifest racine et qu'il n'y a que des directives, le code
    // restant est typiquement vide → skip. Sinon on compile selon l'extension.
    // même remarque qu'au chemin des modules autonomes : seul `code` sert ici, ces fichiers étant
    // concaténés dans un buffer commun où aucune carte individuelle n'aurait de sens
    let js: string = code
    if (ext === '.coffee') {
      const adapter = getAdapter('coffee')
      js = (await adapter.compileToJs(code, { fileName: real })).code
    } else if (ext === '.civet') {
      const adapter = getAdapter('civet')
      try {
        js = (await adapter.compileToJs(code, { fileName: real })).code
      }
      catch (e) {
        // paramètre lu autrement par Civet : cité à la ligne du fichier, pas à celle du texte compilé
        if (e instanceof ParamReadOtherwiseError && e.param.line !== null) throw new ParamReadOtherwiseError(e.param, real, e.js, manifestLine(content, e.param.line))
        throw e
      }
      // constante `:=` réaffectée : même refus que pour un module `.civet` autonome
      const constant = findConstReassignment(js)
      if (constant) throw new Error(t('bundler.index.civet-reassignment-constant', { file: real, name: constant.name, line: constant.line }))
    } else if (ext === '.ts') {
      const adapter = getAdapter('ts')
      js = (await adapter.compileToJs(code, { fileName: real })).code
    }
    // .js : tel quel
    const label = isManifestRoot ? '(manifest)' : real.split('/').slice(-3).join('/')
    buffer.push(`// === ${label} ===\n${js}`)
  }

  private _resolveRequire(spec: string, fromDir: string): string[] {
    const cleaned = spec.replace(/^['"]|['"]$/g, '').trim()
    const candidates: string[] = []
    if (extname(cleaned)) {
      candidates.push(resolve(fromDir, cleaned))
    } else {
      for (const e of ['.js', '.coffee', '.civet', '.ts']) {
        candidates.push(resolve(fromDir, cleaned + e))
      }
    }
    for (const c of candidates) {
      if (existsSync(c)) return [c]
    }
    this.lintBuildWarn('require', t('bundler.index.require-not-found', { spec, dir: fromDir }))
    return []
  }

  private _resolveRequireDir(spec: string, fromDir: string, recursive: boolean): string[] {
    const cleaned = spec.replace(/^['"]|['"]$/g, '').trim()
    const dirPath = resolve(fromDir, cleaned)
    if (!existsSync(dirPath)) {
      this.lintBuildWarn('require', t('bundler.index.require-dir-not-found', { spec, dir: fromDir }))
      return []
    }
    const exts = ['.js', '.coffee', '.civet', '.ts']
    return this._listFiles(dirPath, exts, recursive).sort()
  }

  // racines du projet : le dossier de mjs.config.json (cf. projectDir), le dossier parent de sourceDir et celui du manifeste externe
  private projectRoots(): string[] {
    return [this.projectDir, dirname(this.sourceDir), dirname(this.manifestExternal)]
  }

  // _confineManifestDeps() : un fichier lu par le manifeste externe reste DANS le projet — sous une de ses racines (dossier de
  // mjs.config.json, même quand la commande est lancée d'un sous-dossier ; dossier parent de sourceDir ; dossier du manifeste).
  // Viser hors de sourceDir est voulu (vendor/, lib/),
  // hors du projet non : `#= require ../../…` lisait sinon n'importe quel fichier de la machine et le publiait en clair. Chemin
  // RÉEL : un lien posé dans le projet qui pointe dehors est refusé de même
  private _confineManifestDeps(deps: string[], line: string, manifestFile: string): string[] {
    const roots = [...new Set(this.projectRoots().filter(r => existsSync(r)).map(r => realpathSync(r)))]
    for (const dep of deps) {
      const real = realpathSync(dep)
      if (!roots.some(r => real === r || real.startsWith(r + sep))) {
        throw new Error(t('bundler.index.require-outside-project', { directive: line.trim(), file: manifestFile, target: real }))
      }
    }
    return deps
  }

  // dossiers RÉELS déjà parcourus : un lien vers soi-même ou vers un parent (arborescences pnpm, liens de travail) redescendait
  // sinon jusqu'à la limite du système (ELOOP après plusieurs secondes) — même garde que findFiles(). Entrée cassée : sautée
  private _listFiles(dir: string, exts: string[], recursive: boolean, seenRealDirs: Set<string> = new Set()): string[] {
    if (!existsSync(dir)) return []
    let realDir: string
    try {
      realDir = realpathSync(dir)
    } catch {
      return []
    }
    if (seenRealDirs.has(realDir)) return []
    seenRealDirs.add(realDir)
    const out: string[] = []
    const entries = readdirSync(dir)
    for (const entry of entries) {
      const p = join(dir, entry)
      let st
      try {
        st = statSync(p)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        if (recursive) out.push(...this._listFiles(p, exts, true, seenRealDirs))
      } else if (exts.includes(extname(p))) {
        out.push(p)
      }
    }
    return out
  }

  // --------------------------------------------------------------------------
  // i18n façon Rails. Scanne `sourceDir/i18n/` :
  //   - fichiers racine <langue>.yml|.yaml|.json  → `root[langue]` (embarqué
  //     dans le manifeste, en clair) ;
  //   - sous-dossiers <langue>/<section>.yml|.yaml|.json → émis en JSON
  //     compact dans `outputDir/i18n/<langue>/<nom>.json` (fetchés par le
  //     runtime au 1er montage), `sections[langue][section]` = chemin public.
  // Contrat FIGÉ avec `mjs_i18n.ts` (runtime) : cf. `I18nManifestData`.
  // --------------------------------------------------------------------------

  /** Charge paresseusement le parseur YAML — le paquet `yaml` est une
   *  peerDependency OPTIONNELLE (cf. package.json) : un projet 100% `.json`
   *  ne le require jamais. Mémoïse le résultat (une seule tentative de
   *  require par process). Erreur de build explicite si le paquet est
   *  absent du node_modules de l'utilisateur. */
  private _loadYamlParser(path: string): (raw: string) => any {
    if (this._yamlParser) return this._yamlParser
    try {
      this._yamlParser = createRequire(import.meta.url)('yaml').parse
    } catch {
      const rel = relative(this.sourceDir, path)
      throw new Error(t('bundler.index.i18n-yaml-missing', { file: rel }))
    }
    return this._yamlParser!
  }

  // --------------------------------------------------------------------------
  // assertRealUnder() : MÊME confinement RÉEL que
  // findFiles()/resolveOneAsset() (realpathSync, pas seulement lexical), factorisé ICI pour ses
  // deux nouveaux appelants (parseI18nFile, bundleSharedStyles/emitSplitStyles/emitLazyStyles) —
  // ceux-là énumèrent un dossier FIXE (i18nDir, stylesheetsDir) par readdirSync : le chemin
  // TEXTUEL de chaque entrée est déjà confiné par construction, seul un symlink posé DANS ce
  // dossier peut évader — au REALPATH. `root` est le dossier RÉELLEMENT scanné (i18nDir pour
  // l'i18n, stylesheetsDir pour les feuilles — jamais sourceDir en dur : stylesheetsDir peut être
  // configuré HORS de sourceDir, cf. BundlerOpts.stylesheetsDir, auquel cas c'est LUI la racine de
  // confinement légitime, comme findFiles(dir, …) confine à SON `dir`, jamais à sourceDir).
  // --------------------------------------------------------------------------
  private assertRealUnder(path: string, root: string): void {
    // Lien PENDANT (cible absente) :
    // realpathSync lève un ENOENT Node BRUT, jamais catalogué avant — le confinement ne se
    // prouve que si la cible EXISTE, sinon message nommant le lien fautif.
    let realPath: string
    try {
      realPath = realpathSync(path)
    } catch (e: any) {
      if (e && e.code === 'ENOENT') throw new Error(t('bundler.index.symlink-dangling', { link: path }))
      throw e
    }
    const realRoot = realpathSync(root)
    if (realPath !== realRoot && !realPath.startsWith(realRoot + sep)) {
      throw new Error(t('bundler.index.symlink-outside-root', { link: path, target: realPath }))
    }
  }

  /** Parse un fichier i18n (`.yml`/`.yaml` via le paquet `yaml`, `.json` via
   *  `JSON.parse`) — erreur claire (fichier + cause) si invalide. */
  private parseI18nFile(path: string): any {
    // sourceDir/i18n/<x> (racine ET fragments) est énuméré par readdirSync
    // (scanI18n), mais rien n'empêchait un symlink DANS ce dossier de pointer HORS de sourceDir —
    // son contenu réel était lu et publié en clair (bundle.js pour la racine, JSON émis dans
    // outputDir/i18n/<langue>/ pour un fragment de section).
    // Confinement à i18nDir (sourceDir/i18n), PAS sourceDir entier (le
    // commentaire d'assertRealUnder promet déjà i18nDir comme racine légitime pour cet appelant) :
    // un lien posé DANS i18n/ mais pointant vers un AUTRE fichier de sourceDir (hors i18n/)
    // passait ce garde à tort, accepté comme traduction légitime.
    this.assertRealUnder(path, join(this.sourceDir, 'i18n'))
    const raw = readFileSync(path, 'utf-8')
    const ext = extname(path)
    let data: any
    if (ext === '.json') {
      try {
        data = JSON.parse(raw)
      } catch (e: any) {
        throw new Error(t('bundler.index.i18n-file-invalid', { path, error: e.message ?? e }))
      }
    }
    else {
      const parseYaml = this._loadYamlParser(path)
      try {
        data = parseYaml(raw)
      } catch (e: any) {
        throw new Error(t('bundler.index.i18n-file-invalid', { path, error: e.message ?? e }))
      }
      // YAML vide (ou commentaires seuls) : dictionnaire vide, comme avant
      if (data === null || data === undefined) data = {}
    }
    // un dictionnaire, rien d'autre : un `null` JSON, une liste ou un scalaire tombaient plus loin sur un TypeError sans nom de fichier
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(t('bundler.index.i18n-file-invalid', { path, error: t('bundler.index.i18n-not-a-dictionary') }))
    }
    return data
  }

  /** Sérialisation CANONIQUE d'une valeur i18n analysée — clés d'objet triées
   *  RÉCURSIVEMENT avant `JSON.stringify` : deux dictionnaires qui disent la même
   *  chose en YAML et en JSON, ou dans un ordre de clés différent, tombent sur la
   *  MÊME chaîne. Seul un changement de TEXTE la fait bouger. */
  private canonicalizeI18n(value: any): any {
    if (Array.isArray(value)) return value.map(v => this.canonicalizeI18n(v))
    if (value !== null && typeof value === 'object') {
      const out: Record<string, any> = {}
      for (const k of Object.keys(value).sort()) out[k] = this.canonicalizeI18n(value[k])
      return out
    }
    return value
  }

  /** Empreinte d'un dictionnaire i18n source : 12 hex du MD5 de sa sérialisation
   *  canonique (cf. `canonicalizeI18n`) — c'est la valeur attendue dans `__source`
   *  côté traduction (contrôle d'empreinte, `i18n.source`). */
  private fingerprintI18n(data: any): string {
    return createHash('md5').update(JSON.stringify(this.canonicalizeI18n(data))).digest('hex').slice(0, 12)
  }

  /**
   * scanI18n() : peuple `this.i18nManifestData` (undefined si `sourceDir/i18n/`
   * est absent — aucune clé i18n émise, zéro octet pour les apps sans i18n).
   * `sourceDir/i18n/` présent SANS `i18n.default` (mjs.config.json) → erreur de
   * build explicite. `i18n` configuré SANS `sourceDir/i18n/` → warning non
   * bloquant (retourné, pas lancé). Nom de section invalide ou YAML/JSON
   * invalide → erreur de build claire (fichier + cause).
   */
  scanI18n(): { warnings: string[] } {
    const warnings: string[] = []
    this.i18nDefault = null
    const i18nDir = join(this.sourceDir, 'i18n')
    const dirExists = existsSync(i18nDir) && statSync(i18nDir).isDirectory()

    if (!dirExists) {
      this.i18nManifestData = undefined
      if (this.i18n !== undefined) {
        this.lintPush(warnings, 'i18n', t('bundler.index.i18n-dir-missing', { dir: i18nDir }))
      }
      return { warnings }
    }
    if (!this.i18n?.default) {
      throw new Error(t('bundler.index.i18n-default-missing'))
    }

    const I18N_EXTS = ['.yml', '.yaml', '.json']
    const SECTION_NAME_RE = /^[a-z0-9_-]+$/
    // hash md5 DU CONTENU (pas aléatoire) — même contenu ⇒ même nom d'un build à l'autre
    // (cache navigateur préservé), contenu modifié ⇒ nom nouveau, orphelins purgés
    // (unlink des anciens .json avant écriture).
    // `i18n.hash` : `'auto'` (défaut) = en prod seulement, noms clairs en dév ; `true` = TOUJOURS,
    // y compris en dév — utile sur un site servi localement par un vrai serveur, où un nom clair
    // laisse le navigateur resservir une prose périmée ; `false` = jamais.
    const useHash = this.i18nHashed()

    // tables par langue sans prototype, comme rawSections : une langue `valueOf` ou `toString` (noms admis par LANG_NAME_RE) n'y lit
    // jamais une méthode d'Object.prototype, et n'y écrit rien
    const root: Record<string, Record<string, any>> = Object.create(null)
    // chemin relatif RÉEL du fichier racine par langue (extension d'origine, pour les messages).
    const rootFile: Record<string, string> = Object.create(null)
    // rawSections[langue][section] = { data, outDir, rel } — collectées AVANT écriture disque, le
    // contrôle d'empreinte (ci-dessous) doit pouvoir rejeter un fragment sans jamais l'émettre.
    // table interne sans prototype : un nom de section ne touche jamais Object.prototype
    const rawSections: Record<string, Record<string, { data: any, outDir: string, rel: string }>> = Object.create(null)
    // nom de langue : la forme d'une étiquette de langue (`fr`, `pt-BR`, `zh_Hant`, `reel-fr`), un premier sous-libellé de 2 à 8
    // lettres, puis des lettres et des chiffres après `-` ou `_` ; jamais `__proto__`, `..` ni une barre
    const LANG_NAME_RE = /^[A-Za-z]{2,8}(?:[-_][A-Za-z0-9]+)*$/

    // `readdirSync` NE GARANTIT
    // AUCUN ORDRE (cf. commentaire jumeau ~2209 `bundleSharedStyles`) : sans
    // `.sort()`, l'ordre des langues/sections alimente `i18nManifestData` →
    // `JSON.stringify` dans `bundle_modular.js` (nom FIXE, pas haché) de façon
    // non déterministe, en conflit avec le skip-write byte-identique de
    // `writeManifest` (~2998). Même correctif, même raison, tri explicite.
    for (const entry of readdirSync(i18nDir).sort()) {
      const entryPath = join(i18nDir, entry)
      const st = statSync(entryPath)
      if (st.isFile()) {
        const ext = extname(entry)
        if (!I18N_EXTS.includes(ext)) continue
        const lang = basename(entry, ext)
        if (!LANG_NAME_RE.test(lang)) throw new Error(t('bundler.index.i18n-lang-invalid', { lang, path: entryPath }))
        root[lang] = this.parseI18nFile(entryPath)
        rootFile[lang] = `i18n/${entry}`
        continue
      }
      if (!st.isDirectory()) continue
      const lang = entry
      const sectionFiles = readdirSync(entryPath).filter(f => I18N_EXTS.includes(extname(f))).sort()
      if (sectionFiles.length === 0) continue
      if (!LANG_NAME_RE.test(lang)) throw new Error(t('bundler.index.i18n-lang-invalid', { lang, path: entryPath }))
      const outDir = join(this.outputDir, 'i18n', lang)
      // dossier de sortie dans le dossier des traductions (sortie = sources, chemins réels) : chaque fragment y réécrirait la
      // traduction de l'auteur du même nom, et y serait relu comme une section au build suivant. Refusé avant toute écriture
      if (pathInDir(outDir, i18nDir)) throw new Error(t('bundler.index.i18n-output-in-sources', { dir: outDir, sources: i18nDir }))
      // dossier de sortie : jamais vidé ici. Les anciens fragments que le BUILD a écrits sont retirés par
      // pruneOrphans() (registre `.mjs-outputs.json`), jamais un fichier posé là par l'utilisateur
      if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true })
      for (const sf of sectionFiles) {
        const sectionExt = extname(sf)
        const section = basename(sf, sectionExt)
        if (!SECTION_NAME_RE.test(section)) {
          throw new Error(t('bundler.index.i18n-section-invalid', { section, path: join(entryPath, sf) }))
        }
        const data = this.parseI18nFile(join(entryPath, sf))
        if (!rawSections[lang]) rawSections[lang] = Object.create(null)
        rawSections[lang][section] = { data, outDir, rel: `i18n/${lang}/${sf}` }
      }
    }

    // Contrôle d'empreinte (opt-in, `i18n.source`) — le français (ou toute langue choisie comme
    // source) fait foi ; une traduction en retard sur elle n'est ni émise ni servie, cf.
    // docs/29-i18n.md § Contrôle d'empreinte.
    const sourceLang = this.i18n.source
    if (sourceLang !== undefined) {
      const hasRootSource = Object.prototype.hasOwnProperty.call(root, sourceLang)
      const hasSectionSource = Object.keys(rawSections).includes(sourceLang)
      if (!hasRootSource && !hasSectionSource) {
        throw new Error(t('bundler.index.i18n-source-lang-unknown', { lang: sourceLang }))
      }
      // racine — la source elle-même ne se scelle jamais
      if (hasRootSource && Object.prototype.hasOwnProperty.call(root[sourceLang], '__source')) {
        this.lintPush(warnings, 'i18n', t('bundler.index.i18n-source-sealed', { file: rootFile[sourceLang] }))
        delete root[sourceLang].__source
      }
      const rootSourceFingerprint = hasRootSource ? this.fingerprintI18n(root[sourceLang]) : null
      for (const lang of Object.keys(root)) {
        if (lang === sourceLang) continue
        const data = root[lang]
        const has = Object.prototype.hasOwnProperty.call(data, '__source')
        const seal = has ? data.__source : undefined
        delete data.__source
        if (rootSourceFingerprint === null) {
          this.lintPush(warnings, 'i18n', t('bundler.index.i18n-source-not-found', { file: rootFile[lang], lang: sourceLang }))
          delete root[lang]
        } else if (!has) {
          this.lintPush(warnings, 'i18n', t('bundler.index.i18n-hash-missing', { file: rootFile[lang], expected: rootSourceFingerprint }))
          delete root[lang]
        } else if (seal !== rootSourceFingerprint) {
          this.lintPush(warnings, 'i18n', t('bundler.index.i18n-hash-stale', { file: rootFile[lang], expected: rootSourceFingerprint }))
          delete root[lang]
        }
      }
      // sections — même sceau, section par section
      const sourceSections = rawSections[sourceLang] ?? {}
      if (rawSections[sourceLang]) {
        for (const section of Object.keys(rawSections[sourceLang])) {
          const secEntry = rawSections[sourceLang][section]
          if (Object.prototype.hasOwnProperty.call(secEntry.data, '__source')) {
            this.lintPush(warnings, 'i18n', t('bundler.index.i18n-source-sealed', { file: secEntry.rel }))
            delete secEntry.data.__source
          }
        }
      }
      for (const lang of Object.keys(rawSections)) {
        if (lang === sourceLang) continue
        for (const section of Object.keys(rawSections[lang])) {
          const entry = rawSections[lang][section]
          const data = entry.data
          const has = Object.prototype.hasOwnProperty.call(data, '__source')
          const seal = has ? data.__source : undefined
          delete data.__source
          const sourceEntry = sourceSections[section]
          const file = entry.rel
          if (!sourceEntry) {
            this.lintPush(warnings, 'i18n', t('bundler.index.i18n-source-not-found', { file: file, lang: sourceLang }))
            delete rawSections[lang][section]
            continue
          }
          const expected = this.fingerprintI18n(sourceEntry.data)
          if (!has) {
            this.lintPush(warnings, 'i18n', t('bundler.index.i18n-hash-missing', { file: file, expected: expected }))
            delete rawSections[lang][section]
          } else if (seal !== expected) {
            this.lintPush(warnings, 'i18n', t('bundler.index.i18n-hash-stale', { file: file, expected: expected }))
            delete rawSections[lang][section]
          }
        }
      }
    }

    // Émission des fragments retenus (RIEN d'écrit pour un fragment rejeté ci-dessus).
    // `sections[langue][section]` garde le seul NOM du fragment (hash en prod, nom clair
    // en dév), jamais son URL entière : le préfixe (`<urlPrefix>/i18n`) est publié UNE
    // fois dans le manifeste et l'URL se reconstitue côté runtime (__i18nSectionUrl,
    // mjs_i18n.ts) — 356 sections par langue répétaient sinon le même préfixe 356 fois.
    const sections: Record<string, Record<string, string>> = Object.create(null)
    const takenNames = new Map<string, string>()
    for (const lang of Object.keys(rawSections)) {
      for (const section of Object.keys(rawSections[lang])) {
        const { data, outDir } = rawSections[lang][section]
        const serialized = JSON.stringify(data)
        // hash DU CONTENU (pas aléatoire) — même contenu ⇒ même nom d'un build à
        // l'autre (cache navigateur préservé), contenu modifié ⇒ nom nouveau.
        const stem = useHash ? nameI18nFragment(serialized, takenNames) : section
        // nom à empreinte : même nom = même contenu, l'écriture saute dès que le fichier existe ;
        // nom clair (la section) : stable alors que le contenu change, réécrit seulement s'il diffère (cf. writeI18nFragment)
        if (useHash) this.writeFileAtomic(join(outDir, `${stem}.json`), serialized)
        else this.writeDeferredOutput(join(outDir, `${stem}.json`), serialized, 'translation')
        const written = this.i18nWritten.get(lang) ?? new Set<string>()
        written.add(`${stem}.json`)
        this.i18nWritten.set(lang, written)
        if (!sections[lang]) sections[lang] = Object.create(null)
        sections[lang][section] = stem
      }
    }

    // UN FICHIER PAR LANGUE — `root` + table des sections de CETTE langue seulement,
    // dans `outputDir/mjs_i18n-<langue>-<hash>.js` (module ES à export par défaut, haché sur
    // son contenu comme un composant : même nom tant que la prose ne bouge pas). Le
    // runtime l'importe une fois la langue décidée (mjs_i18n.ts) ; la coquille de l'hôte,
    // qui connaît la langue avant tout JS, peut le précharger dans la première vague.
    // Langues : union racine + sections — une langue qui n'a que des fragments garde sa
    // table (repli de section), même si elle n'est pas SÉLECTIONNABLE (cf. `langs`).
    // PRÉFIXE `mjs_` OBLIGATOIRE — une unité de sortie nommée `i18n-<langue>` était celle
    // qu'un composant `i18n-fr.mjs` porte aussi (même base, même extension) : la purge des
    // anciennes empreintes d'une unité (cleanupOldHashes) supprimait alors le composant
    // compilé, sans erreur ni avertissement, manifeste pointant dans le vide. Le souligné
    // est hors d'atteinte d'un nom de composant (COMPONENT_FILE_NAME_RE : minuscules,
    // chiffres et tirets), comme pour `mjs_core`/`mjs_styles`/`mjs_anims`.
    const files: Record<string, string> = {}
    const allLangs = [...new Set([...Object.keys(root), ...Object.keys(sections)])].sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
    if (allLangs.length > 0 && !existsSync(this.outputDir)) mkdirSync(this.outputDir, { recursive: true })
    for (const lang of allLangs) {
      // une clé `__proto__` d'un dictionnaire, écrite telle quelle dans un objet littéral, en deviendrait le prototype dans le navigateur :
      // le texte passe alors par JSON.parse, qui la garde comme une clé ; sans elle, le littéral, à l'octet près celui d'avant
      const json    = JSON.stringify({ root: root[lang] ?? {}, sections: sections[lang] ?? {} })
      const content = `export default ${json.includes('"__proto__"') ? `JSON.parse(${JSON.stringify(json)})` : json};\n`
      files[lang]   = this.writeHashed(`mjs_i18n-${lang}`, '.js', content)
      if (this.cssOnlyTracking) this.hotI18nFiles[lang] = files[lang]
    }

    // le dictionnaire de la langue par défaut, tel que lu (contrôle i18nKeyUnknown, cf. runBuildChecks)
    const fallback        = this.i18n.default
    const defaultSections = Object.create(null) as Record<string, { data: any, rel: string }>
    for (const [name, sec] of Object.entries(rawSections[fallback] ?? {})) defaultSections[name] = { data: sec.data, rel: sec.rel }
    this.i18nDefault = { lang: fallback, root: root[fallback] ?? null, rootFile: rootFile[fallback] ?? null, sections: defaultSections }

    const wait = parsePlaceholder(this.i18n.placeholder ?? 'wait', PLACEHOLDER_CONFIG)
    const backup = durationInMs(this.i18n.timeout)
    this.i18nManifestData = {
      dev: !this.isProd(),
      default: this.i18n.default,
      placeholder: wait.mode,
      ...wait.settings ? { fx: wait.settings } : {},
      ...backup !== null && Math.round(backup) !== 3000 ? { timeout: Math.round(backup) } : {},
      persist: this.i18n.persist ?? false,
      detect: this.i18n.detect ?? false,
      urlParam: this.i18n.urlParam ?? false,
      prefix: `${this.urlPrefix}/i18n`,
      // SÉLECTIONNABLES : dictionnaire racine présent — même domaine de validation
      // qu'avant pour `?lang=`/localStorage/navigator (le runtime testait `root`).
      langs: Object.keys(root).sort((a, b) => a < b ? -1 : a > b ? 1 : 0),
      files,
      root,
      sections,
    }
    return { warnings }
  }

  /** Part du bloc i18n RÉELLEMENT publiée dans le manifeste : tout sauf `root` et
   *  `sections`, partis dans les fichiers de langue (cf. `I18nManifestData`). */
  i18nPublicData(): I18nPublicData | undefined {
    if (!this.i18nManifestData) return undefined
    const { root: _root, sections: _sections, ...published } = this.i18nManifestData
    return published
  }

  // --------------------------------------------------------------------------
  // manifeste et fichier unique : le travail vit dans manifest.ts (l'écriture atomique du manifeste, dans outputs.ts) ; chaque
  // méthode garde son nom et sa signature et passe l'instance à la fonction du même nom
  // --------------------------------------------------------------------------
  private manifestBodyLines(pathsLine: string): string[] {
    return manifest.manifestBodyLines(this, pathsLine)
  }

  pathsCompaction(): { prefix: string; compact: boolean } {
    return manifest.pathsCompaction(this)
  }

  writeManifest(): void {
    manifest.writeManifest(this)
  }

  private bundleUnitOrder(): string[] {
    return manifest.bundleUnitOrder(this)
  }

  private bundleLazyOnlyModules(): Set<string> {
    return manifest.bundleLazyOnlyModules(this)
  }

  private buildBundleSetupBody(): string {
    return manifest.buildBundleSetupBody(this)
  }

  private buildBundleEntry(unitOrder: string[]): string {
    return manifest.buildBundleEntry(this, unitOrder)
  }

  private runBundleEsbuild(): Promise<{ code: string; map?: string; chunks: Array<{ name: string; code: string; map?: string }> }> {
    return manifest.runBundleEsbuild(this)
  }

  // --------------------------------------------------------------------------
  // writeBundleChunks(chunks) : mode 'bundle' avec des modules chargés à la demande — écrit les fichiers que
  // le fichier unique importe (le code partagé, un fichier par module chargé à la demande) À CÔTÉ du manifeste :
  // l'entrée les cite par un chemin relatif (`./<fichier>`), qui se lit depuis l'adresse du manifeste, quelle
  // que soit la base de la page. Écrits AVANT l'entrée (jamais d'entrée qui cite un fichier absent). Leurs
  // anciennes versions partent après la publication du manifeste (cf. flushPendingHashCleanup) ; ceux de ce
  // tour rejoignent les sorties du build (précache, tailles) quand le manifeste est dans le dossier de sortie.
  // --------------------------------------------------------------------------
  private bundleChunkFiles: Set<string> = new Set()

  private writeBundleChunks(chunks: Array<{ name: string; code: string; map?: string }>): void {
    manifest.writeBundleChunks(this, chunks)
  }

  private writeBundleManifest(): Promise<void> {
    return manifest.writeBundleManifest(this)
  }

  // un fichier de l'appli : ni du catalogue du cœur ni d'un paquet installé (`node_modules`), seul il reçoit l'avertissement µinspect
  private isAppFile(filePath: string): boolean {
    const file = resolve(filePath)
    return !file.startsWith(this.coreModulesDir + sep) && !file.split(sep).includes('node_modules')
  }

  private writeFileAtomicAlways(target: string, content: string | Buffer): void {
    outputs.writeFileAtomicAlways(target, content)
    outputs.DeliveredFiles.note(this.outputDir, target)
  }

  // --------------------------------------------------------------------------
  // watch() : surveille sourceDir + runtimeDir (+ stylesheetsDir + deps du
  // manifest externe) et recompile au changement. Effectue aussi le BUILD
  // INITIAL (voir commentaire détaillé plus bas — avant, c'était au caller
  // de le faire séparément, AVANT d'appeler watch()).
  // Optionnel : `onRecompile` est appelé après chaque (re)compile, initiale
  // incluse (pour HMR) — 2e argument : les CompileStats du tour (dont
  // `cssOnly`, pour router reload complet vs hot-swap CSS). Des fichiers modifiés
  // ensemble partent dans un seul tour : `onRecompile` reçoit alors le dernier.
  // --------------------------------------------------------------------------
  async watch(opts: { onRecompile?: (changedPath: string, stats?: CompileStats) => void } = {}): Promise<void> {
    // un seul observateur par instance : deux files de constructions indépendantes lanceraient deux compile() en même temps
    if (this.stopWatching !== null) throw new Error(t('bundler.index.watch-already-active'))
    const chokidar = await import('chokidar')
    // arme le suivi "css-only" (diff par fichier entre deux compiles
    // consécutifs). Uniquement en watch : hors watch, compile() est one-shot,
    // aucune continuité entre deux appels — le verdict resterait toujours null.
    this.cssOnlyTracking = true
    // `stylesheetsDir` n'était jamais
    // surveillé : éditer un style partagé (@css) ne déclenchait AUCUNE
    // recompilation, contrairement à un composant .mjs. Les deps du
    // manifest externe (souvent HORS sourceDir) sont ajoutées dynamiquement
    // plus bas, après le premier calcul de `externalManifestDeps`.
    // les dossiers d'images de assetDirs aussi : une image ajoutée ou modifiée y est vue comme une image de sourceDir
    // le runtime installé (sous node_modules/) ne bouge pas pendant une session : il n'est pas surveillé
    const runtimeInstalled = /(^|[\/\\])node_modules([\/\\]|$)/.test(this.runtimeDir)
    const watchPaths = [this.sourceDir, ...runtimeInstalled ? [] : [this.runtimeDir], this.stylesheetsDir, ...this.assetDirs]
    // exclusions : segment qui commence par un point, node_modules, .git. Chaque chemin se teste RELATIVEMENT au dossier surveillé qui le
    // contient : sur le chemin complet, un projet rangé sous `moi.github.io/` ou `~/.projets/` (ou un `node_modules/` plus haut) n'était
    // jamais surveillé, contenu compris. Seuls les fichiers cachés DU PROJET sont ignorés. Un chemin hors de tout dossier surveillé
    // (fichier du manifeste externe, un `vendor/` du projet) se teste relativement à la racine du projet qui le contient
    // (cf. projectRoots) ; hors du projet, sur le chemin complet
    const ignoredPatterns = [/(^|[\/\\])\../, /node_modules/, /\.git/]
    const projectRoots  = this.projectRoots()
    const ignore        = (path: string): boolean => {
      const full = resolve(path)
      let root: string | null = null
      for (const roots of [watchPaths, projectRoots]) {
        for (const r of roots) {
          if ((full === r || full.startsWith(r + sep)) && (root === null || r.length > root.length)) root = r
        }
        if (root !== null) break
      }
      const seen = root !== null ? relative(root, full) : path
      return ignoredPatterns.some(pattern => pattern.test(seen))
    }
    const watcher = chokidar.watch(watchPaths, {
      ignoreInitial: true,
      ignored: ignore,
      // Attendre la fin d'écriture : l'événement `change` part dès le truncate
      // (éditeurs non atomiques) → on lisait un fichier VIDE/partiel, compilé
      // et mis en cache ; si le 2e événement était coalescé, la sortie restait
      // figée jusqu'à un `touch` manuel (2e mécanisme du symptôme observé).
      awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 20 },
    })
    // ENOSPC inotify (limite de watches) et autres erreurs étaient avalés
    // sans signal : dossiers non surveillés en silence.
    // poignée rendue à close() : l'observateur s'arrête, une construction en attente ne part plus
    let stops = false
    this.stopWatching = async () => {
      stops = true
      if (timer !== null) clearTimeout(timer)
      timer = null
      await watcher.close()
    }
    watcher.on('error', (err: unknown) => {
      // eslint-disable-next-line no-console
      console.error(t('bundler.index.watch-error'), err instanceof Error ? err.message : err)
    })

    // Le watcher n'est pas fiable À LA MILLISECONDE où il démarre. Deux
    // temps distincts : chokidar balaie d'abord l'arborescence (`ready`, 2-12ms
    // ici), puis `awaitWriteFinish` compare des `stat` pour décider qu'une
    // écriture est TERMINÉE. Une modification qui tombe dans le premier
    // `stabilityThreshold` après ce balayage court dans les pattes de cette
    // comparaison et peut être AVALÉE — mesuré : événement jamais livré, alors
    // qu'un simple `touch` sur le même fichier une seconde plus tard passe, et
    // que le dossier est bien resté surveillé. Symptôme exact du commentaire
    // ci-dessous, une couche plus bas : « j'ai sauvegardé, rien ne s'est
    // passé ». On ne rend donc la main (ni n'annonce « Watching ») qu'une fois
    // le seuil écoulé. Garde-fou : jamais de blocage indéfini si `ready` se
    // perd (watcher en erreur, dossier disparu).
    const SETTLE_MS = 100
    const watcherReady = new Promise<void>((res) => {
      const done = (): void => { setTimeout(res, SETTLE_MS).unref?.() }
      watcher.once('ready', done)
      setTimeout(done, 5000).unref?.()
    })

    // Sentinelle distincte de tout chemin de fichier réel — désigne le build
    // INITIAL (pas déclenché par un changement précis).
    const INITIAL = Symbol('initial-build')
    const runCompile = async (changed: string[] | typeof INITIAL) => {
      if (changed !== INITIAL) {
        // Si le fichier modifié est un partial (`_xxx.mjs`), on invalide le
        // cache de tous les parents qui le référencent (via `<@include>` OU
        // `@import` d'un module .civet/.coffee) — sinon leur cache mtime reste
        // valide et leur output figé sur l'ancien hash de la dépendance.
        // La compile() qui suit recompilera l'ensemble.
        // … et le même chemin sous les autres dossiers d'images (assetDirs) : une image ajoutée dans un dossier prioritaire,
        // ou retirée de sourceDir, change l'image que les composants qui la citent résolvent
        // … et les parents de ces parents, de proche en proche : un module recompilé (un *.types.mjs changé, un partial qu'il
        // inclut) change d'empreinte, et le composant qui l'importe doit importer la neuve, pas l'ancienne qui n'existe plus
        for (const path of changed) {
          const pending = [...this.assetTwins(resolve(path))]
          const seen    = new Set<string>()
          while (pending.length > 0) {
            for (const parent of this.partialDependents.get(pending.pop()!) ?? []) {
              if (seen.has(parent)) continue
              seen.add(parent)
              this.cache.delete(parent)
              pending.push(parent)
            }
          }
          // un fichier entré dans le dossier d'un motif de µasset ou sorti : les unités qui écrivent le motif refont leur table
          for (let dir = dirname(resolve(path)); dir !== dirname(dir); dir = dirname(dir)) {
            const users = this.partialDependents.get(dir)
            if (users) for (const parent of users) this.cache.delete(parent)
          }
          // eslint-disable-next-line no-console
          console.log(t('bundler.index.watch-recompilation', { file: relative(process.cwd(), path) }))
        }
      } else {
        // eslint-disable-next-line no-console
        console.log(t('bundler.index.watch-build-initial'))
      }
      const start = Date.now()
      const stats = await this.compile()
      // eslint-disable-next-line no-console
      console.log(t('bundler.index.watch-build-finished', { written: stats.written, duration: Date.now() - start, errors: stats.errors.length }))
      for (const e of stats.errors) console.error('  ', e.message)
      // Les deps de l'external manifest peuvent changer À CHAQUE compile
      // (nouveau `#= require` ajouté/retiré) — `watcher.add()` sur des
      // chemins déjà surveillés est un no-op sûr (chokidar dédoublonne).
      if (this.externalManifestDeps.size > 0) watcher.add([...this.externalManifestDeps])
      if (changed !== INITIAL) {
        // « rien de changé » seulement pour des sources dont toute la sortie est suivie (composants, modules .civet/.coffee, feuilles
        // partagées) : un autre fichier (asset copié tel quel) garde le rechargement complet
        const tracked = (p: string) => /\.(?:mjs|civet|coffee)$/.test(p) || (/\.(?:s[ac]ss|css)$/.test(p) && !relative(this.stylesheetsDir, resolve(p)).startsWith('..') && !isAbsolute(relative(this.stylesheetsDir, resolve(p))))
        if (stats.unchanged && !changed.every(tracked)) delete stats.unchanged
        // un autre tour est déjà demandé : celui-ci ne notifie rien, ce qu'il a changé part avec le suivant
        if (waiting.size > 0 && stats.errors.length === 0) {
          this.deferHotRound(stats)
          return
        }
      }
      opts.onRecompile?.(changed === INITIAL ? '<initial>' : changed[changed.length - 1], stats)
    }
    // AVANT ce fix, le CALLER (cli.ts)
    // faisait `await bundler.compile()` (build initial) PUIS SEULEMENT
    // `await bundler.watch()` : fenêtre entre les deux où AUCUN watcher
    // n'existe encore. Un fichier modifié PENDANT le build initial (réaliste
    // — un dev commence à éditer dès que `mjs dev` démarre, avant que la 1ʳᵉ
    // compilation, potentiellement longue sur un gros projet, ne finisse) ne
    // déclenchait ALORS aucune recompilation, silencieusement, jusqu'à une
    // PROCHAINE édition — "j'ai sauvegardé mais rien ne s'est passé".
    // Fix : le watcher est créé et ARMÉ (listeners attachés) AVANT même de
    // lancer le build initial, qui passe désormais par LA MÊME file
    // `inFlight` que les recompiles — un changement survenant PENDANT le
    // build initial est mis en attente (pas perdu) et déclenche sa propre
    // recompile juste après, au lieu d'être silencieusement ignoré.
    let inFlight = runCompile(INITIAL)
    // Une rafale d'écritures (rechercher-remplacer, changement de branche, formateur) part en UN tour, au lieu d'une
    // construction complète et d'un rechargement par fichier : les chemins s'accumulent tant qu'ils arrivent à moins de
    // BATCH_MS les uns des autres (BATCH_MAX_MS au plus depuis le premier), et pendant une construction en vol ; le tour
    // suivant les prend tous, invalidations des parents comprises.
    const BATCH_MS                                  = 50
    const BATCH_MAX_MS                              = 1000
    let waiting: Set<string>                        = new Set()
    let timer: ReturnType<typeof setTimeout> | null = null
    let batchStart                                  = 0
    // `.catch` OBLIGATOIRE : sans lui, la première exception de recompile()
    // (statSync TOCTOU, symlink cassé…) laissait `inFlight` rejetée pour
    // toujours → plus aucune recompilation (watcher mort en silence) + crash
    // unhandledRejection sur Node ≥ 15.
    const launch = (): void => {
      timer = null
      inFlight = inFlight.then(async () => {
        const batch = [...waiting]
        waiting     = new Set()
        if (batch.length > 0 && !stops) await runCompile(batch)
      }).catch((e) => {
        // eslint-disable-next-line no-console
        console.error(t('bundler.index.watch-recompilation-failed'), e instanceof Error ? e.message : e)
      })
    }
    const enqueue = (p: string) => {
      if (stops) return
      waiting.add(p)
      if (timer !== null) clearTimeout(timer)
      else batchStart = Date.now()
      timer = setTimeout(launch, Date.now() - batchStart >= BATCH_MAX_MS ? 0 : BATCH_MS)
    }
    watcher.on('change', enqueue)
    watcher.on('add', enqueue)
    watcher.on('unlink', enqueue)

    try {
      await watcherReady
      // eslint-disable-next-line no-console
      console.log(t('bundler.index.watch-watching', { paths: watchPaths.join(' + ') }))
      await inFlight
    }
    catch (e) {
      // le premier build a rejeté : l'observateur se ferme avant que l'erreur ne remonte, l'appelant n'ayant aucune poignée
      // pour le faire
      this.stopWatching = null
      if (timer !== null) clearTimeout(timer)
      await watcher.close()
      throw e
    }
  }

  // --------------------------------------------------------------------------
  // compileSingle() : helper utilitaire pour compiler une source brute. `warnings`, s'il est fourni, reçoit les avertissements du
  // fichier que la construction range dans stats.warnings (réglage `proxy: false`, styles, réglages du gabarit…). `filePath`, le
  // fichier de la source : ses partiels (`<@include>`) sont lus depuis son dossier, comme à la construction
  // --------------------------------------------------------------------------
  async compileSingle(source: string, opts: { fileName: string, warnings?: string[], filePath?: string }): Promise<string> {
    const { output, data } = await transpile(source, {
      baseDir: opts.filePath ? dirname(opts.filePath) : undefined,
      sourceDir: opts.filePath ? this.sourceDir : undefined,
      moduleName: pageAwareBaseName(opts.fileName),
      isPageModule: isPageFile(opts.fileName),  // même garde que le chemin bundler
      sourceFileName: basename(opts.fileName),
      defaultScriptLang: this.defaultScriptLang,
      templateLang: this.templateLang,
      sigil: this.sigil,
      contextAlias: this.contextAlias,
      varPrefix: this.varPrefix,
      maxStateVars: this.maxStateVars,
      a11y: this.a11y,
      ujsForm: this.ujsForm,
      lint: this.lint,
      colorsEnabled: this.colorsEnabled,
      responsiveFontSize: this.fontSizeSettings,
      typeDefs: this.typeDefs,
      classes: this.classes,
      effectDefs: this.effectDefs,
      typesText: !this.isProd() || (this.typesReport === undefined ? false : 'names'),
      devWarnings: !this.isProd(),
      serverRendered: this.rendersOnServer(),
      skeleton: this.effectsConf?.skeleton,
      guard: this.effectsConf?.guard,
      typedStores: this.typedStores,
      models: this.componentModels,
      derivedPrecise: this.derivedPrecise,
      reffetsAll: this.reffetsAll,
      routesPreload: this.routesPreload,
      routesPreloadExcept: this.routesPreloadExcept,
      proxy: !this.withoutProxy,
    })
    // même erreur que la construction : un partiel introuvable ou une macro fautive n'est jamais un succès
    if (data.macroErrors.length > 0) throw new Error(t('bundler.index.error-file-detail', { file: opts.filePath ?? opts.fileName, detail: data.macroErrors.join(' ; ') }))
    if (opts.warnings) opts.warnings.push(...data.sectionWarnings)
    return output
  }

  // --------------------------------------------------------------------------
  // findFiles() : récursif, garde l'extension matching.
  //
  // 3 défauts liés, même fonction :
  //   1. Symlink CASSÉ (cible inexistante) : `statSync` (qui SUIT les
  //      symlinks) throw ENOENT — une SEULE entrée pourrie faisait planter
  //      TOUT le build, sans indiquer laquelle.
  //   2. Cycle de symlinks (dossier qui se référence lui-même, directement
  //      ou via une chaîne) : sans suivi des dossiers déjà visités, la
  //      boucle redescend indéfiniment dans le même sous-arbre → `stack`
  //      grossit sans borne, le build ne se termine JAMAIS.
  //   3. `node_modules` jamais exclu : si `sourceDir` contient (ou est
  //      positionné pour englober) un `node_modules`, la recherche
  //      descendait DEDANS — des milliers de fichiers non pertinents
  //      scannés, potentiellement des `.mjs`/`.civet` internes à une
  //      dépendance ramassés par erreur.
  //
  // Fix : (a) `realpathSync` résout la cible RÉELLE de chaque dossier avant
  // de le marquer visité — détecte un cycle même à travers des symlinks
  // syntaxiquement différents pointant vers le même dossier réel ; un
  // `realpathSync`/`statSync` qui échoue (lien cassé, race de suppression
  // concurrente) fait sauter SEULEMENT cette entrée, jamais tout le build ;
  // (b) `node_modules` exclu explicitement de la descente.
  // --------------------------------------------------------------------------
  private findFiles(dir: string, exts: string[]): string[] {
    // un parcours par dossier et par construction (cf. BuildRun) : chaque liste d'extensions se tire du même relevé, un fichier créé
    // pendant la construction est vu à la suivante ; hors d'une construction, un parcours à chaque appel
    const run = this.buildRunStorage.getStore()
    let walk  = run?.walks.get(dir)
    if (walk === undefined) {
      walk = this.walkFiles(dir)
      run?.walks.set(dir, walk)
    }
    const out: string[] = []
    for (const p of walk.files) {
      if (!exts.includes(extname(p))) continue
      // un FICHIER lien suit la même règle qu'un dossier ou un asset : sa cible réelle reste sous la racine du scan, sinon
      // build en échec — jamais un fichier hors du projet compilé et publié. Un partiel (`_nom.mjs`, pas un module `_x.js.mjs`,
      // `.civet.mjs` ou `.coffee.mjs`, compilé et publié) n'est lu que par <@include>, qui le confine lui-même et nomme
      // l'inclusion fautive : une seule erreur, la sienne
      if (basename(p).startsWith('_') && extname(p) === '.mjs' && !isModuleFile(p)) { out.push(p); continue }
      let realP = walk.real.get(p)
      if (realP === undefined) {
        try {
          realP = realpathSync(p)
        } catch {
          realP = null  // cible disparue entre statSync et ici — ignore CETTE entrée
        }
        walk.real.set(p, realP)
      }
      if (realP === null) continue
      if (realP !== walk.root && !realP.startsWith(walk.root + sep)) throw new Error(t('bundler.index.symlink-outside-root', { link: p, target: realP }))
      out.push(p)
    }
    // un dossier lien sorti de la racine a arrêté le parcours : sa faute vient après celles des fichiers vus avant lui
    if (walk.escape !== null) throw new Error(t('bundler.index.symlink-outside-root', walk.escape))
    // `readdirSync` ne garantit
    // AUCUN ordre (varie entre machines/FS). Sans tri : ordre de compilation
    // et « dernier compilé gagne » des collisions non déterministes, et surtout
    // le PREMIER build (sans `.mangle-cache.json`) découvre les props `_mjs_*`
    // dans un ordre variable → hashes différents pour un source identique. Tri
    // final → build reproductible (cohérent avec les tris déjà posés sur les
    // styles/anims/require_dir).
    return out.sort()
  }

  // walkFiles(dir) : le parcours de findFiles — chaque fichier, toute extension, dans l'ordre du parcours ; un dossier dont la cible
  // réelle sort de la racine l'arrête (findFiles en fait l'erreur)
  private walkFiles(dir: string): DirWalk {
    const walk: DirWalk = { root: '', files: [], real: new Map(), escape: null }
    if (!existsSync(dir)) return walk
    const stack = [dir]
    const visitedRealDirs = new Set<string>()
    // Confinement RÉEL, pas seulement lexical : un symlink de dossier
    // posé DANS `dir` et pointant HORS de `dir` était suivi normalement (readdirSync/statSync
    // résolvent les liens) — tout .mjs qu'il contenait finissait compilé et publié dans
    // outputDir. `realRoot` est calculé une seule fois sur la racine du scan ; chaque dossier
    // visité doit y rester confiné, sinon build en échec (jamais un silence).
    let realRoot: string
    try {
      realRoot = realpathSync(dir)
    } catch {
      return walk  // racine elle-même disparue/cassée — rien à scanner
    }
    walk.root = realRoot
    while (stack.length > 0) {
      const cur = stack.pop()!
      let realCur: string
      try {
        realCur = realpathSync(cur)
      } catch {
        continue  // dossier disparu / symlink cassé — ignore cette branche
      }
      if (realCur !== realRoot && !realCur.startsWith(realRoot + sep)) {
        walk.escape = { link: cur, target: realCur }
        return walk
      }
      if (visitedRealDirs.has(realCur)) continue  // cycle détecté — déjà descendu ici
      visitedRealDirs.add(realCur)
      for (const entry of readdirSync(cur)) {
        if (entry === 'node_modules') continue
        const p = join(cur, entry)
        let st
        try {
          st = statSync(p)
        } catch {
          continue  // symlink cassé — ignore CETTE entrée, pas tout le build
        }
        if (st.isDirectory()) stack.push(p)
        else walk.files.push(p)
      }
    }
    return walk
  }
}
