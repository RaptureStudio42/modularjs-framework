// bundler/minify — minification via esbuild (remplace le terser daemon V1).
//
// esbuild est ~10-100× plus rapide que terser et toujours en process (pas de socket).
// Pour des perfs encore meilleures on pourrait utiliser le mode "minify only"
// d'esbuild qui skip parsing complet, mais on a besoin du parse pour DCE.
//
// Sans avis de l'appelant (`force` absent) : minification si NODE_ENV === 'production',
// sinon passthrough. Le Bundler, lui, passe TOUJOURS un booléen explicite (cf. shouldMinify).
// En prod : drop console + DCE + mangle des identifiers locaux + mangle des
// propriétés internes `_mjs_*` (via mangleCache partagé entre fichiers).
//
// Le mangle de prop `_mjs_*` repose sur un INVARIANT : aucun accès via string
// (`obj['_mjs_intro']`) dans le runtime ou les bindings générés. L'invariant
// est vérifié automatiquement par `assertNoStringIndexedMjsAccess()` avant
// chaque minify avec mangleCache (cf. infra). Tout violation throw au build
// avec un message clair pointant le fichier et la ligne fautive.

import { transform } from 'esbuild'
import * as acorn from 'acorn'
import * as walk from 'acorn-walk'
import { t } from '../messages/index.js'
import { KEPT_MJS_COMMENT, maskInertSameLength } from '../lexer/index.js'
import type { LogLevelName } from './config.js'

export interface MinifyResult {
  code: string
  map?: string
}

// le texte tel qu'esbuild l'a rendu, par résultat de minifyJs : hors du résultat, que le paquet exporte (cf. esbuiltText)
const esbuiltTexts = new WeakMap<MinifyResult, string>()

/** @internal le texte tel qu'esbuild l'a rendu pour ce résultat de minifyJs (le même que `code`), absent quand rien n'est compacté :
 *  écrit à l'identique, le contrôle ESM ne le relit pas (cf. Bundler.writeHashed) */
export function esbuiltText(result: MinifyResult): string | undefined {
  return esbuiltTexts.get(result)
}

/** Liste `pure` au niveau `'warn'` : retire les traces (log/info/debug) et `µ.log`, garde avertissements et erreurs. */
export const LOG_LEVEL_PURE_BASE = ['console.log', 'console.info', 'console.debug', 'µ.log']

/**
 * Liste `pure` (retrait du bundle, cf. `minifyJs`) pour un niveau de PROD donné (clé `logLevel`
 * de mjs.config.json, cf. bundler/config.ts) :
 *   - `'log'`    : liste VIDE — rien n'est retiré.
 *   - `'warn'`   : `LOG_LEVEL_PURE_BASE`.
 *   - `'error'`  : + `console.warn`/`µ.warn` (défaut de production).
 *   - `'silent'` : + `console.error`/`µ.error`.
 */
export function buildPureList(level: LogLevelName): string[] {
  if (level === 'log') return []
  const list = [...LOG_LEVEL_PURE_BASE]
  if (level === 'error' || level === 'silent') list.push('console.warn', 'µ.warn')
  if (level === 'silent') list.push('console.error', 'µ.error')
  return list
}

// ============================================================================
// traces du runtime — retrait du code envoyé
//
// `pure` ne vaut que pour un nom GLOBAL : esbuild laisse `µ.log(…)` entier dès que `µ` est un nom du fichier
// (variable du cœur, liaison importée d'un composant ou d'un morceau d'effet), donc toujours : les traces du
// runtime ne partaient jamais, texte compris
// pour le texte du runtime (option `runtimeSource`) on réécrit l'appelé, et lui seul, en un identifiant libre
// que `define` pose à null : `MJS_TRACE?.(…)` est un appel optionnel sur null, qu'esbuild retire avec ses
// arguments, en instruction comme dans un return ou une expression à virgule
// les arguments ne sont jamais lus : appels imbriqués, chaînes et gabarits restent exacts ; la recherche se fait
// sur la vue masquée (chaînes, morceaux de gabarit, commentaires, expressions régulières blanchis, expressions
// `${…}` gardées) pour ne rien toucher de ce qui dit `µ.log(` sans l'appeler ; le masque se lit sur les jetons
// d'acorn, qui sait qu'une barre après `)` ou `}` ouvre une expression régulière quand l'instruction le veut (le
// masque du lexer la prend pour une division, et réécrirait le `µ.log(` qu'elle contient)
//
// une trace du runtime ne porte aucun effet de bord (tests/runtime-traces-sans-effet-de-bord.test.ts) : ses
// arguments partent avec elle ; celles dont le texte coûte (µ._mjs_txt inscrit une entrée d'attente et pose des
// écouteurs) s'écrivent µ._mjs_logger()?.(…) : coupées, elles n'évaluent rien, même sans minification
//
// avertissements et erreurs du runtime, même méthode : `µ.warn(` part aux niveaux 'error' et 'silent', `µ.error(`
// au niveau 'silent' (cf. runtimeCallsCut), avec leurs arguments — le texte tiré de la table (µ._mjs_txt, µ._mjs_msg)
// ne sert qu'à l'écriture, le reste ne fait que lire (même garde que les traces). Le journal des erreurs
// (mjs_journal.ts) enveloppe µ.error pour envoyer chaque erreur au serveur : un cœur qui l'embarque garde ses µ.error
//
// messages du développement seul (cf. DEV_ONLY_MESSAGES) : un appel µ.warn(…) ou µ.error(…) du runtime qui lit l'un de leurs textes
// part dès que le niveau coupe les traces, à 'warn' comme au-dessus, journal ou non (méthode `dev`, cf. runtimeCallsCut)
// ============================================================================

// repères de l'aide `µ._mjs_logger` (mjs_init.ts) : le bloc part avec les traces qu'elle garde
const TRACE_LOGGER_BLOCK_RE = /^\/\/ <trace-logger>\n[\s\S]*?^\/\/ <\/trace-logger>\n?/m

/** les appels du runtime que la construction peut retirer du code envoyé : ceux des méthodes de console `log`, `warn` et `error`, et
 *  `dev` : les appels µ.warn(…) / µ.error(…) qui lisent un message du développement seul (cf. DEV_ONLY_MESSAGES) */
export type RuntimeConsoleMethod = 'log' | 'warn' | 'error' | 'dev'

/** les appels du runtime qu'un niveau de PROD retire du code envoyé (cf. cutRuntimeTraces) : les traces `log` au-dessus de
 *  'log', et avec elles les messages du développement seul (`dev`) ; les avertissements `warn` aux niveaux 'error' et 'silent',
 *  les erreurs `error` au niveau 'silent' quand le cœur n'embarque pas le journal des erreurs (`journal` faux), qui les lit pour
 *  les envoyer au serveur */
export function runtimeCallsCut(level: LogLevelName, journal = true): RuntimeConsoleMethod[] {
  if (!levelCutsTraces(level)) return []
  if (level === 'warn') return ['log', 'dev']
  if (level === 'error' || journal) return ['log', 'warn', 'dev']
  return ['log', 'warn', 'error', 'dev']
}

// l'appelé d'un appel retiré : `µ.<méthode>` suivi d'une parenthèse, ou `µ._mjs_logger()` suivi de `?.(` avec les traces (`log`) ;
// `dev` n'est pas une méthode, ses appels se cherchent à part (cf. readsDevMessage)
function calleeRe(methods: readonly RuntimeConsoleMethod[]): RegExp {
  const named = methods.filter(m => m !== 'dev')
  const parts = [...(named.length > 0 ? [`(?:${named.join('|')})(?=\\s*\\()`] : []), ...(methods.includes('log') ? ['_mjs_logger\\(\\)(?=\\?\\.\\()'] : [])]
  return parts.length > 0 ? new RegExp(`(?<![\\w$µ.])µ\\.(?:${parts.join('|')})`, 'g') : /(?!)/g
}

// un appel µ.warn(…) ou µ.error(…), que la méthode `dev` retire quand il lit un message du développement seul
const DEV_CALLEE_RE = /(?<![\w$µ.])µ\.(?:warn|error)(?=\s*\()/g

// une lecture de la table des messages, cherchée sur la vue masquée ; sa clé se lit sur le texte réel, juste après la parenthèse
const MSG_READ_RE = /µ\._mjs_(?:msg|txt)\(/g
const MSG_KEY_RE  = /^\s*(['"])([\w$.]+)\1/

// parenthèse fermante de celle qui s'ouvre en `open`, sur la vue masquée (chaînes, gabarits, commentaires blanchis) ; -1 sans fermante
function closingParen(masked: string, open: number): number {
  let depth = 0
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === '(') depth++
    else if (masked[i] === ')' && --depth === 0) return i
  }
  return -1
}

// l'appel dont l'appelé finit en `end` lit-il, par µ._mjs_msg ou µ._mjs_txt, n'importe où dans ses arguments, un message du
// développement seul : une clé de DEV_ONLY_MESSAGES, ou du groupe `dev` des libellés (`dev.<clé>`)
function readsDevMessage(source: string, masked: string, end: number): boolean {
  const open  = masked.indexOf('(', end)
  const close = open < 0 ? -1 : closingParen(masked, open)
  if (close < 0) return false
  for (const m of masked.slice(open, close).matchAll(MSG_READ_RE)) {
    const at  = open + m.index! + m[0].length
    const key = MSG_KEY_RE.exec(source.slice(at, at + 120))?.[2]
    if (key !== undefined && (key.startsWith('dev.') || DEV_ONLY_MESSAGES.includes(key))) return true
  }
  return false
}

// le nom `_mjs_logger`, seul ou derrière un point
const TRACE_LOGGER_NAME_RE = /(?<![\w$])_mjs_logger(?![\w$])/g

// ce que le texte doit porter pour qu'il y ait quelque chose à lire : un appel de ces méthodes (avec `dev`, un µ.warn ou un
// µ.error), l'aide ou ses repères
function hintRe(methods: readonly RuntimeConsoleMethod[]): RegExp {
  const named = methods.includes('dev') ? [...new Set([...methods.filter(m => m !== 'dev'), 'warn', 'error'])] : methods
  return new RegExp(`µ\\.(?:${named.join('|')})|_mjs_logger|<trace-logger>`)
}

// `µ.debug = …` écrit en instruction, retiré de la production : `void 0;` à sa place, sur toute son étendue (`if (x)⏎ µ.debug = true⏎ suite()` :
// la suite ne passe pas sous le `if` ; `µ.debug = cfg⏎ .lire('debug')` : l'appel part avec lui). Seule une instruction qui est exactement
// cette affectation (opérateur `=`, à gauche `µ.debug`) : prise dans une expression (`x = c ? µ.debug = 7 : 0`), dans une suite
// (`µ.debug = true, s = 1`), elle reste. Lu sur le fichier entier par acorn (en module, puis en script, `await` permis hors fonction),
// `µ` écrit échappé compris ; un fichier sans `debug` n'est pas lu, un fichier qu'acorn ne lit pas reste tel quel (le minifieur dit la vraie erreur)
function withoutDebugAssignments(source: string): string {
  if (!source.includes('debug')) return source
  let ast: acorn.Node | null = null
  for (const sourceType of ['module', 'script'] as const) {
    try {
      ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType, allowAwaitOutsideFunction: true })
      break
    }
    catch {
      continue
    }
  }
  if (!ast) return source
  const spans: Array<[number, number]> = []
  walk.simple(ast, {
    ExpressionStatement(n: any) {
      const e = n.expression
      if (e.type === 'AssignmentExpression' && e.operator === '=' && e.left.type === 'MemberExpression' && !e.left.computed && e.left.object.type === 'Identifier' && e.left.object.name === 'µ' && e.left.property.name === 'debug') spans.push([n.start, n.end])
    },
  })
  if (spans.length === 0) return source
  let out    = ''
  let cursor = 0
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    // une instruction prise dans une autre déjà retirée (fonction du membre de droite) part avec elle
    if (start < cursor) continue
    out   += source.slice(cursor, start) + 'void 0;'
    cursor = end
  }
  return out + source.slice(cursor)
}

// le texte avec chaînes, morceaux de gabarit, expressions régulières et commentaires blanchis (même longueur, retours
// à la ligne gardés), d'après les jetons d'acorn ; un code qu'acorn ne lit pas (en module, puis en script) retombe sur
// le masque du lexer
function maskInertTokens(text: string): string {
  const spans: Array<[number, number]> = []
  const types                          = acorn.tokTypes
  for (const sourceType of ['module', 'script'] as const) {
    spans.length = 0
    try {
      acorn.parse(text, {
        ecmaVersion: 'latest',
        sourceType,
        onToken: (token) => { if (token.type === types.string || token.type === types.regexp || token.type === types.template) spans.push([token.start, token.end]) },
        onComment: (_block, _text, start, end) => { spans.push([start, end]) },
      })
    }
    catch {
      continue
    }
    let out    = ''
    let cursor = 0
    for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
      out   += text.slice(cursor, start) + text.slice(start, end).replace(/[^\n]/g, ' ')
      cursor = end
    }
    return out + text.slice(cursor)
  }
  return maskInertSameLength(text)
}

// `µ.log(` devient `MJS_TRACE?.(` et `µ._mjs_logger()?.(` aussi ; `µ.warn(` et `µ.error(` de même quand `methods` les
// nomme (cf. runtimeCallsCut), ou, avec `dev`, quand l'appel lit un message du développement seul ; l'appelant pose
// `define: { MJS_TRACE: 'null' }` (minifyJs, option runtimeSource), sans lui le résultat ne tourne pas
// le bloc de l'aide `µ._mjs_logger` (repères `// <trace-logger>`) est retiré, ses lignes laissées vides, quand
// plus rien d'autre ne la nomme ; un autre usage la garde en place
export function cutRuntimeTraces(source: string, methods: readonly RuntimeConsoleMethod[] = ['log']): string {
  // ni appel retiré, ni aide, ni repères dans ce texte (la plupart des morceaux d'effets) : rien à lire, rien à retirer
  if (!hintRe(methods).test(source)) return source

  const masked = maskInertTokens(source)
  const calls  = [...masked.matchAll(calleeRe(methods))]
  const helper = TRACE_LOGGER_BLOCK_RE.exec(source)
  if (methods.includes('dev')) {
    const taken = new Set(calls.map(m => m.index))
    for (const m of masked.matchAll(DEV_CALLEE_RE)) if (!taken.has(m.index) && readsDevMessage(source, masked, m.index! + m[0].length)) calls.push(m)
  }

  let edits: Array<[number, number, string]> = calls.map(m => [m.index!, m.index! + m[0].length, m[0].endsWith(')') ? 'MJS_TRACE' : 'MJS_TRACE?.'])
  if (helper !== null) {
    const from  = helper.index
    const to    = from + helper[0].length
    const named = [...masked.matchAll(TRACE_LOGGER_NAME_RE)].some(m => (m.index! < from || m.index! >= to) && !calls.some(c => m.index! >= c.index! && m.index! < c.index! + c[0].length))
    if (!named) edits = [...edits.filter(([start, end]) => end <= from || start >= to), [from, to, helper[0].replace(/[^\n]/g, '')]]
  }
  let out    = ''
  let cursor = 0
  for (const [start, end, text] of edits.sort((a, b) => a[0] - b[0])) {
    out   += source.slice(cursor, start) + text
    cursor = end
  }
  return out + source.slice(cursor)
}

// ============================================================================
// textes des traces du runtime — les messages que des traces sont seules à lire
//
// le routeur, le bloc {await} et la poignée de salon partie (mjs_socket.ts) écrivent leurs traces avec un texte du groupe `err` de la table des messages (µ._mjs_txt) ; en production ce groupe
// vit dans un fichier par langue, chargé quand un message s'écrit. selon le niveau de console :
//   - 'warn', 'error' (défaut), 'silent' : la construction retire les traces du code envoyé, personne ne lira leur texte :
//     les fichiers de messages ne le portent plus (messagesWithoutTraces) ; aux niveaux 'error' et 'silent', les avertissements
//     partent aussi, et les textes qu'eux seuls lisent avec eux (WARNING_ONLY_MESSAGES) ; à ces trois niveaux, les messages du
//     développement seul partent du code envoyé et des fichiers de messages (DEV_ONLY_MESSAGES)
//   - 'log' : les traces restent, leur texte part avec le manifeste (traceMessages) : sans lui la première trace sortirait
//     en clés, puis serait rejouée dans le désordre à l'arrivée du fichier de messages. Les fichiers restent complets, sauf
//     les textes que seul un bloc du développement lit (DEV_BLOCK_MESSAGES) : ils partent à tous les niveaux
// tests/runtime-messages-des-traces.test.ts relit le runtime et garde ces listes
// ============================================================================

/** clés du groupe `err` que seules des traces lisent : celles du routeur, celle d'un {await} rejeté sans branche {error}, celle d'une poignée de salon partie,
 *  celle d'une clé refusée (traces de µ.state, de µ.smooth et du socket) */
export const TRACE_ONLY_MESSAGES: readonly string[] = [
  'routerLogRegister', 'routerLogInit', 'routerLogNavigate', 'routerLogCurtain', 'routerLogViewTransition', 'routerLogNative', 'routerLogNoRoutes',
  'routerLogAnalyze', 'routerLogMatch', 'routerLogNothingToInject', 'routerNoRouteLog', 'routerLogViewCleared', 'routerLogCacheHit', 'routerLogCreate',
  'awaitUnhandled', 'sockHandleGone', 'runesKey',
]

/** clés du groupe `err` que seuls des avertissements du runtime lisent (appels `µ.warn(…)` directs, effets et animations compris) :
 *  aux niveaux 'error' et 'silent', la construction retire ces avertissements du code envoyé, personne ne lira plus leur texte ;
 *  une clé lue aussi par une erreur, une trace, un module cœur ou tout autre code reste (tests/runtime-messages-des-avertissements.test.ts) */
export const WARNING_ONLY_MESSAGES: readonly string[] = [
  'adoptSheetNoShadow',
  'ajaxBinVersionDiff', 'ajaxCrossOrigin', 'ajaxOldName', 'ajaxUnseen',
  'animCreateOverride',
  'autoloaderStale',
  'awaitedEarly', 'awaitedEarlyField',
  'backlightNone',
  'behindEdge', 'behindImage',
  'blendCsp', 'blendFilter', 'blendImage', 'blendNoSrc',
  'chromaticFilter',
  'collNotNamed',
  'crossfadeFallbackFailed',
  'dynAccept', 'dynBadName', 'dynInstance', 'dynNotListed', 'dynRefused',
  'effectInit',
  'storeDestroyed', 'storeDestroyedRead',
  'derivedAccessor', 'derivedPrecise', 'elCycle', 'elHydrate', 'elHydrateMismatch', 'elLoop', 'elOrphanInherited', 'elOrphanLocal', 'elProto', 'elStructLoop', 'elTeardown',
  'everyError', 'everyHash', 'everyId', 'everyIgnored', 'everyInit', 'everyOptType', 'everySyntax', 'everyTimes', 'everyUnknownOpt', 'everyUnseen', 'everyUnseenId', 'everyWhileAsync',
  'fluidColor', 'fluidNoContext', 'fluidTextComponent',
  'focusHost',
  'forDupKeys',
  'formMasked',
  'fxBrought', 'fxEveryRefused', 'fxRefused',
  'gradientImage',
  'hoverIgnored', 'hoverOf', 'hoverOfAlone',
  'i18nMissing', 'i18nNoData', 'i18nRescue',
  'initAttrName', 'initFn', 'initFnCtor', 'initHtmlKey', 'initPath', 'initReadOnly',
  'interpNonFinite',
  'layoutFile',
  'lazyCss',
  'lifeHook', 'lifeOnDestroy', 'lifeRun',
  'liquidFilter',
  'loadArgs', 'loadClearArgs', 'loadOption', 'loadPlace', 'loadPlaceEffect', 'loadPlaceFor', 'loadPlaceHelper', 'loadPlaceTemplate', 'loadRefresh',
  'lruEvictError',
  'mapKeyBothForms',
  'modalNotifyFlow', 'modalNotifyPos', 'modalSoundPath', 'modalSoundUnknown', 'modalUnknownIcon', 'modalUnknownInput',
  'optimisticBadStore',
  'pathStays',
  'physicsHeight',
  'pileOverflow',
  'pixelateFilter',
  'reflectNone',
  'refreshCompute',
  'refreshRender',
  'routerHistoryRefused', 'routerSlashRefused',
  'runesCycle', 'runesInspectInit',
  'schemaUnknownIdReceived',
  'scratchBadMany', 'scratchBadOne', 'scratchColors', 'scratchIgnMany', 'scratchIgnNone', 'scratchIgnOne', 'scratchImage',
  'sigCycle', 'sigLoop',
  'smoothNonFinite',
  'sockBinaryNoSchema', 'sockDuplicateAuth', 'sockOpenStorm', 'sockOptionInvalid', 'sockQueueDenied', 'sockQueueFull', 'sockSendDropped',
  'spotlightWhere',
  'spriteFps', 'spriteImage', 'spritePoses', 'spriteRow',
  'storeGCycle', 'storeGKey', 'storeGResKey', 'storeGResTag', 'storeGTheme', 'storeGWatch', 'storeKey', 'storeProto',
  'transitionNone',
  'travelNone',
  'ttPolicy',
  'txBezierRange', 'txCssSharedThrew', 'txCssThrew', 'txEasingUnknown', 'txSetupThrew', 'txTickThrew',
  'typesDerived',
  'ujsCallbackMissing', 'ujsConfirmNoModal', 'ujsConfirmRetry', 'ujsConfirmRetryFailed', 'ujsConfirmValue', 'ujsFlashNoModal', 'ujsFlashUnknown', 'ujsHardNavOutside', 'ujsHardNavProtocol', 'ujsMethodNative', 'ujsMethodNoUjs', 'ujsNoAjaxNav', 'ujsPermanentDupId', 'ujsPermanentNoId', 'ujsReplaceNoTarget', 'ujsScriptSwapped', 'ujsSubmitFailed', 'ujsSubmitNoBody', 'ujsSubmitNotHtml', 'ujsTargetMissing', 'ujsTargetMissingReceived', 'ujsUnknownCache', 'ujsUnknownMethod', 'ujsVerbUnknown',
  'vtBadDir', 'vtBadDur', 'vtBadPrio', 'vtDirName', 'vtDupKey', 'vtLevitation', 'vtLevitationIn', 'vtMalformed', 'vtOptMalformed', 'vtUnknownKey', 'vtUnknownPreset',
]

/** clés du groupe `err` des messages du développement seul : un conseil d'écriture, une mauvaise utilisation que la construction
 *  de développement signale déjà (le code tel qu'il est écrit la déclenche, pas les données, le réseau ni le navigateur du visiteur),
 *  ou un message que seule une construction de développement peut écrire (bloc µ.debug, section `// @@ dev`, bloc `<development>` du
 *  runtime, drapeau `dev` de l'i18n). Un appel µ.warn(…) ou µ.error(…) du runtime qui lit l'une d'elles est du développement seul : en production, dès que le
 *  niveau coupe les traces ('warn', 'error', 'silent'), la construction le retire du code envoyé avec ses arguments, et ces textes
 *  des fichiers de messages ; au niveau 'log', ils restent. Même règle pour le groupe `dev` des libellés, que la production n'écrit
 *  jamais. Dans le doute (une valeur qui peut venir d'une variable, des données reçues ou de la page), le message reste en production.
 *  Une clé lue hors d'un tel appel, ou nommée ailleurs, ne peut pas y être (tests/bundler-messages-du-developpement-en-production.test.ts) */
export const DEV_ONLY_MESSAGES: readonly string[] = [
  'adoptSheetNoShadow',
  'ajaxOldName', 'ajaxUnseen',
  'awaitedEarly', 'awaitedEarlyField', 'awaitedUnread',
  'blendFilter', 'chromaticFilter', 'liquidFilter', 'pixelateFilter',
  'collNotNamed',
  'dynAccept',
  'effectInit',
  'sockOpenStorm', 'storeDestroyed', 'storeDestroyedRead',
  'everyHash', 'everyInit', 'everyUnknownOpt', 'everyWhileAsync',
  'fluidTextComponent',
  'fxBrought', 'fxEveryRefused', 'fxRefused',
  'hoverIgnored', 'hoverOfAlone',
  'i18nMissing', 'i18nRescue',
  'loadPlace', 'loadPlaceEffect', 'loadPlaceFor', 'loadPlaceHelper', 'loadPlaceTemplate',
  'mapKeyBothForms',
  'modalNotifyFlow', 'modalNotifyPos', 'modalSoundUnknown', 'modalUnknownInput',
  'optimisticBadStore',
  'pileOverflow',
  'runesInspectInit',
  'spotlightWhere',
  'spriteFps', 'spriteRow',
  'txBezierRange', 'txEasingUnknown',
  'ujsCallbackMissing', 'ujsConfirmValue', 'ujsFlashUnknown', 'ujsMethodNoUjs', 'ujsVerbUnknown',
  'vtDirName', 'vtDupKey', 'vtMalformed', 'vtOptMalformed', 'vtUnknownKey',
]

/** clés du groupe `err` que seul un bloc du développement lit : `<wait-dev>` (mjs_await_derived.ts, hors d'un appel µ.warn(…) ou
 *  µ.error(…)) et `<derived-check>` (contrôle des valeurs dérivées, mjs_types.ts et mjs_element.ts) ; aucune construction de
 *  production n'emporte ces blocs, aucun de ces messages ne peut s'y écrire : leurs textes quittent ses fichiers de messages à TOUS
 *  les niveaux de console, 'log' compris (tests/messages-du-seul-bloc-du-developpement-hors-production.test.ts) */
export const DEV_BLOCK_MESSAGES: readonly string[] = ['awaitedRefused', 'derivedAccessor', 'derivedPrecise', 'typesDerived']

/** clés qu'une trace lit : les précédentes, et le texte d'UJS que sa trace du mode 'silent' partage avec son avertissement */
export const TRACE_READ_MESSAGES: readonly string[] = [...TRACE_ONLY_MESSAGES, 'ujsNoPage']

/** le niveau de console de production retire les traces du runtime (même critère que la liste `pure` : `µ.log` y figure à tout niveau sauf 'log') */
export function levelCutsTraces(level: LogLevelName): boolean {
  return buildPureList(level).includes('µ.log')
}

/** le groupe `err` d'une langue sans les textes que seul un bloc du développement lit (DEV_BLOCK_MESSAGES) : les fichiers de
 *  messages de production, à tous les niveaux */
export function messagesWithoutDevBlocks(messages: Record<string, string>): Record<string, string> {
  const rest = { ...messages }
  for (const key of DEV_BLOCK_MESSAGES) delete rest[key]
  return rest
}

/** le groupe `err` d'une langue sans les textes que seules des traces lisent, ni ceux du développement seul (DEV_ONLY_MESSAGES, et
 *  DEV_BLOCK_MESSAGES : un bloc que la production n'emporte pas) ; au niveau de PROD
 *  `level` 'error' ou 'silent', sans ceux que seuls des avertissements lisent non plus */
export function messagesWithoutTraces(messages: Record<string, string>, level: LogLevelName = 'warn'): Record<string, string> {
  const rest = messagesWithoutDevBlocks(messages)
  for (const key of TRACE_ONLY_MESSAGES) delete rest[key]
  for (const key of DEV_ONLY_MESSAGES) delete rest[key]
  if (level === 'error' || level === 'silent') for (const key of WARNING_ONLY_MESSAGES) delete rest[key]
  return rest
}

/** les textes de `keys` que le groupe `err` d'une langue porte */
export function traceMessages(messages: Record<string, string>, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of keys) if (key in messages) out[key] = messages[key]
  return out
}

/** les clés de traces que le texte du cœur nomme : une appli sans routeur n'a pas à porter leur texte */
export function traceKeysIn(core: string): string[] {
  return TRACE_READ_MESSAGES.filter(key => core.includes(key))
}

// ============================================================================
// minifications PARALLÈLES sur un
// mangleCache PARTAGÉ MUTABLE. `Bundler.compile()` traite les .mjs (et les
// modules .civet/.coffee) via `parallelMap` (jusqu'à PARALLEL_LIMIT fichiers
// EN VOL), et CHAQUE `minifyJs()` de ce lot reçoit le MÊME `this.mangleCache`.
// esbuild ne mute PAS le mangleCache passé en argument PENDANT le transform :
// il le lit en entrée, puis renvoie un `result.mangleCache` fusionné APRÈS
// coup (cf. plus bas). Deux transform() EN VOL SIMULTANÉMENT lisent donc tous
// les deux le MÊME état (encore incomplet) du cache, décident CHACUN DE LEUR
// CÔTÉ un nom court pour LEURS propriétés `_mjs_*` respectives sans se voir
// l'un l'autre, et peuvent assigner LE MÊME nom court à DEUX propriétés
// DIFFÉRENTES (ex. `_mjs_foo` → `a` dans le fichier A, `_mjs_bar` → `a` dans
// le fichier B) — un mapping incohérent, PERSISTÉ sur disque
// (`.mangle-cache.json`) et réutilisé dans TOUS les builds suivants. Si ces
// deux propriétés distinctes finissent lues/écrites sur le MÊME objet vivant
// à runtime, l'une écrase l'autre silencieusement — corruption difficile à
// diagnostiquer (le symptôme observé : re-rendu `{if}`/`{key}` cassé).
//
// Fix : mutex PAR mangleCache (WeakMap — pas de fuite si un mangleCache est
// abandonné) qui sérialise uniquement la fenêtre transform()+merge ci-dessous,
// pas tout le pipeline de compilation (parsing/transpilation restent
// parallèles, seule la minification avec mangleCache partagé est mise en
// file). Deux minifyJs() avec des mangleCache DIFFÉRENTS (ou sans mangleCache
// du tout) restent totalement indépendants.
const mangleCacheQueues = new WeakMap<object, Promise<unknown>>()

// exportée pour bundler/index.ts (emitSingleFile, js: 'bundle') : son propre esbuild
// build() final partage le MÊME `this.mangleCache` que les minifyJs() de phase A — le
// sérialiser sous le même verrou évite la même course que celle documentée ci-dessus,
// si jamais un watch() enchaîne un nouveau compile() avant que le précédent n'ait fini
// d'assembler (cf. bundler/index.ts, bandeau d'emitSingleFile).
export function withMangleCacheLock<T>(cache: object | undefined, fn: () => Promise<T>): Promise<T> {
  if (!cache) return fn()
  const prev = mangleCacheQueues.get(cache) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  // `.catch(() => {})` : une erreur dans fn() ne doit PAS casser la file pour
  // les appels suivants sur ce même cache (sinon chaque `.then()` chaîné après
  // une Promise rejetée sauterait directement en erreur sans jamais exécuter
  // son propre fn()).
  mangleCacheQueues.set(cache, next.catch(() => {}))
  return next
}

// ============================================================================
// NOMS FIGÉS : copie du cache des noms courts qu'une minification lit sans y écrire ni attendre son tour
//
// Le bundler en donne une aux unités dont chaque propriété `_mjs_*` relevée a déjà son nom court (cf.
// Bundler.flushPendingMinifyTasks) : esbuild n'a aucun nom à y créer, le code rendu ne dépend que de ces noms,
// plusieurs de ces minifications partent donc ensemble, sans le verrou ci-dessus. Un nom créé malgré tout (propriété
// que le relevé n'a pas vue) aurait pu prendre celui qu'une autre minification en vol donne au même instant : rien
// n'est fusionné, la minification s'arrête sur FrozenNameCreatedError, que le bundler rattrape en la rejouant à son
// rang, sur le cache des noms lui-même.
// ============================================================================
const frozenCaches = new WeakSet<object>()

export function frozenMangleCache(cache: Record<string, string | false>): Record<string, string | false> {
  const copy = { ...cache }
  frozenCaches.add(copy)
  return copy
}

export class FrozenNameCreatedError extends Error {}

// ============================================================================
// NOMS RÉSERVÉS DU CACHE : les noms qu'une instance de composant porte PAR NOM
//
// Le runtime lit des propriétés d'instance par leur nom, sans qu'aucun accès pointé ne le dise au
// minifieur : la reprise des valeurs posées avant la mise à niveau (connectedCallback, `this[k]`
// pour chaque clé de `_mjs_var_bits`), les props écrites par un parent sur un enfant pas encore défini
// (`node[k] = v`), les méthodes et gestionnaires posés sur l'instance (`this.inc = function…`),
// qui masquent une méthode interne homonyme du prototype. Or esbuild ne réserve un nom de
// propriété que DANS la transformation qui le voit écrit, et n'inscrit jamais cette réserve dans
// le cache partagé : le cœur, minifié après les composants, pouvait donner à `_mjs_dead` le nom
// `g` d'un état `$g` — `connectedCallback` posait `this.g = false`, la reprise le prenait pour
// l'état, le composant affichait `false`.
//
// Remède côté construction : relever ces noms dans le code compilé NON minifié de chaque unité,
// puis les réserver dans le cache avant la première minification du tour (`nom: false`, qu'esbuild
// ne donne jamais à une propriété). Mesuré sur esbuild : une correspondance déjà en cache
// (`_mjs_dead: 'g'`) est gardée même quand `g: false` est ajouté — elle est donc retirée d'abord.
//
// Le relevé est textuel et large (commentaires et chaînes compris) : un nom réservé à tort coûte
// quelques octets, un nom manqué rouvre le bogue. Seuls comptent les noms que le raccourcisseur
// peut produire : 54 noms d'un caractère puis 3 456 de deux, puis de trois. Une petite appli porte
// environ 250 correspondances, une appli moyenne plus de 700 (2 caractères au plus) ; mesuré sur
// 20 000 propriétés de synthèse, aucun nom ne dépasse 3 caractères — 3 garde de la marge.
// ============================================================================
export const RESERVED_NAME_MAX_LENGTH = 3

const SHORT_NAME = `[A-Za-z_$][\\w$]{0,${RESERVED_NAME_MAX_LENGTH - 1}}`

const INSTANCE_NAME_PATTERNS: RegExp[] = [
  new RegExp(`(?<!\\.)\\.(?<name>${SHORT_NAME})(?![\\w$])`, 'g'),          // x.nom, x?.nom — jamais le ... d'un étalement
  new RegExp(`(?<![\\w$.])(?<name>${SHORT_NAME})\\s*:`, 'g'),              // clé d'objet nom:
  new RegExp(`(['"\`])(?<name>${SHORT_NAME})\\1`, 'g'),                    // littéral 'nom', "nom" ou entre accents graves
  new RegExp(`[{,]\\s*(?<name>${SHORT_NAME})\\s*(?=[,}(=])`, 'g'),         // { nom }, { a, nom }, { nom() {…} }, { nom = défaut }
]

/** Noms courts (au plus `RESERVED_NAME_MAX_LENGTH` caractères) qu'une instance peut porter par
 *  nom, relevés dans du code compilé NON minifié — triés, sans doublon. */
export function collectInstanceNames(code: string): string[] {
  const names = new Set<string>()
  for (const re of INSTANCE_NAME_PATTERNS) {
    for (const m of code.matchAll(re)) names.add(m.groups!.name)
  }
  return [...names].sort()
}

/** Réserve des noms dans le cache de raccourcissement : retire toute correspondance
 *  `_mjs_x → nom`, pose `nom: false`. Rend les propriétés dont la correspondance a été retirée,
 *  triées — tout code déjà minifié avec elles est désaccordé et doit être re-minifié. */
export function reserveMangleNames(cache: Record<string, string | false>, names: Iterable<string>): string[] {
  const reserved            = new Set(names)
  const withdrawn: string[] = []
  for (const [prop, short] of Object.entries(cache)) {
    if (typeof short === 'string' && reserved.has(short)) {
      delete cache[prop]
      withdrawn.push(prop)
    }
  }
  for (const name of reserved) cache[name] = false
  return withdrawn.sort()
}

// ============================================================================
// MARQUEURS LUS SUR UNE DONNÉE : nom long, toujours
//
// Une propriété `_mjs_*` lue ou écrite sur une VALEUR (état, prop, item de liste, JSON reçu) — et
// non sur un nœud ou une instance de composant — ne peut pas être raccourcie : son nom court tombe
// alors dans l'espace des clés que la donnée elle-même peut porter, et aucune réservation ne peut
// l'éviter (ces clés n'existent qu'à l'exécution, rien ne les écrit dans le code).
//
// `_mjs_c` marque l'enveloppe d'une valeur dérivée (`{ _mjs_c: true, f }`) et se lit sur la valeur
// d'un état à chaque assignation : raccourci en `u`, un JSON `{"x": "un", "u": 1}` passait pour une
// valeur dérivée et l'état ne se remplaçait plus jamais, sans la moindre erreur. Le nom long coûte
// quelques dizaines d'octets par construction.
// ============================================================================
export const DATA_MARKER_NAMES = ['_mjs_c']

/** Réserve les marqueurs lus sur une donnée dans le cache de raccourcissement : pose
 *  `marqueur: false` (jamais raccourci) et retire la correspondance héritée d'un cache plus ancien.
 *  Rend les marqueurs dont la correspondance a été retirée, triés — tout code déjà minifié avec
 *  elle est désaccordé et doit être re-minifié. */
export function reserveDataMarkers(cache: Record<string, string | false>): string[] {
  const withdrawn: string[] = []
  for (const name of DATA_MARKER_NAMES) {
    if (typeof cache[name] === 'string') withdrawn.push(name)
    cache[name] = false
  }
  return withdrawn.sort()
}

// ============================================================================
// AIDES DU CŒUR POSÉES SUR µ : leur nom ne peut pas devenir un nom court
//
// Le code que le compilateur ÉMET appelle des aides posées sur `µ` par le cœur : `µ._p` (i-ème
// enfant, de proche en proche) et `µ._tm` (marqueur texte) de mjs_dom.ts, `µ._def` (enregistrement de
// la balise d'un composant), `µ._al` (enregistrement de l'alias COURT, mjs_alias.ts, joint aux seuls
// projets qui en écrivent un — réservé même quand le module n'est pas du bundle), `µ._esc`
// (échappement des interpolations qui partent en innerHTML, mjs_esc.ts), `µ._set` (assignation depuis
// le code transformé du composant, mjs_init.ts), `µ._storeSet`/`µ._storeDeclare` (écriture notifiante
// et déclaration des clés du store), `µ._glCl`/`µ._glSt` (classe et propriété de style posées sur une
// cible GLOBALE par `@class{…}`/`@style.` de `<@body>`/`<@html>`, mjs_body.ts),
// `µ._updDynEl`/`µ._updModule` (balise et composant dynamiques de `<@element>`/`<@module>`,
// mjs_dynamic.ts), `µ._setHead`/`µ._clearHead` (injection et retrait du `<head>` vivant de `<@head>`,
// mjs_head.ts), `µ._vtPresets` (table des préréglages de `@viewTransition`, mjs_vt_presets.ts — que
// l'application garnit elle-même) et `µ._isServer` (le code émis pour un attribut réactif sérialise
// sa valeur dans le HTML au rendu serveur).
//
// Leur nom ne commence pas par `_mjs_` : elles ne sont jamais raccourcies — mais RIEN n'empêche le
// raccourcisseur de donner `_p`, `_set` ou `_setHead` à une propriété interne, et une propriété
// interne portée par µ lui-même (`µ._mjs_pending`, le registre des props en attente) écraserait
// alors l'aide : toute construction de composant crèverait, sans le moindre avertissement.
//
// La liste EST le relevé des aides que le compilateur cite, les noms internes `_mjs_*` mis à part :
// `rg -a -o "µ\._[A-Za-z]+" src/transpiler src/generator` rend 17 jetons distincts — ces 16 aides,
// plus `_mjs`, préfixe des propriétés internes que le raccourcisseur doit justement pouvoir
// raccourcir (le seul jeton écarté). Un relevé borné aux minuscules (`µ\._[a-z]+\(`) laissait
// dehors les dix aides à majuscule ; un relevé borné à la forme d'APPEL laisserait dehors
// `µ._vtPresets`, qui est une table. Le test de réservation re-relève cette liste sur les sources :
// une aide neuve fait rougir tant qu'elle n'est pas réservée.
//
// Le relevé des noms d'instance ne suffit pas : il ne voit que le code des composants, et un
// projet dont tous les gabarits sont plats (ou sans aucun alias) n'en cite aucune.
// ============================================================================
export const CORE_HELPER_NAMES = ['_p', '_tm', '_al', '_def', '_esc', '_set', '_storeSet', '_storeDeclare', '_glCl', '_glSt', '_updDynEl', '_updModule', '_setHead', '_clearHead', '_vtPresets', '_isServer']

// ============================================================================
// NOMS QUE LE RUNTIME POSE LUI-MÊME SUR µ : jamais donnés à une propriété interne
//
// Le cœur pose sur µ une API publique dont certains noms sont courts : `µ.t` (la traduction,
// mjs_i18n.ts), `µ.log`, `µ.nav`, `µ.res`, `µ.url`, `µ.raw`, `µ.det`. Or esbuild ne réserve un nom
// de propriété que dans la transformation qui le voit écrit : un composant qui n'en cite aucun est
// minifié AVANT le cœur, et peut donner l'un de ces noms à une propriété interne portée par µ
// (`µ._mjs_cloneTpl`, l'aide qui copie un gabarit, raccourcie en `t`). Le cœur, minifié ensuite,
// garde la correspondance du cache alors même qu'il écrit `µ.t` : ses deux définitions se suivent,
// la traduction prend la place de l'aide, et plus aucun composant ne se monte (« appendChild …
// not of type 'Node' »). Le relevé des noms d'instance ne protège que l'application dont un
// composant cite le nom (`µt 'clé'` compile en `µ.t(…)`) : une application traduite dont aucun
// composant ne traduit rien y tombait, selon le tirage des noms courts.
//
// La liste EST le relevé des accès `µ.<nom>` du runtime (src/runtime, commentaires compris) dont
// le nom tient en `RESERVED_NAME_MAX_LENGTH` caractères, les aides du cœur mises à part (elles ont
// leur liste). Large exprès : un nom réservé à tort coûte quelques octets, un nom manqué rouvre le
// bogue. Le test de réservation refait le relevé sur les sources : un nom court neuf posé sur µ
// fait rougir tant qu'il n'est pas ici.
// ============================================================================
export const CORE_API_NAMES = ['X', 't', 'on', 'CSS', 'UJS', 'app', 'det', 'log', 'nav', 'raw', 'res', 'url']

// ============================================================================
// NOMS QUE LE NAVIGATEUR PORTE DÉJÀ : jamais donnés à une propriété interne
//
// Les propriétés `_mjs_*` se posent sur des objets du navigateur : nœuds (`node._mjs_outro`, la sortie
// d'une balise), événements, feuilles de style, fenêtre, document, tableaux, fonctions. Le
// raccourcisseur, lui, ne sait rien du navigateur : il donne `x` à une propriété interne comme il
// donnerait `q`. Posée sur une `<img>`, elle écrit alors dans `HTMLImageElement.x`, en lecture seule
// — le cœur et les composants sont en mode strict, l'écriture lève (« Cannot set property x of
// #<HTMLImageElement> which has only a getter ») et le composant ne se construit plus. Sur un nom
// inscriptible c'est pire, parce que muet : `el.id = …` réécrit l'attribut, `liste.at = …` masque la
// méthode du tableau.
//
// Lequel des noms tombe sur quelle propriété dépend du nombre de propriétés internes du projet et de
// leur fréquence : une image qui porte `@out=…` marche tant que `x` nomme une propriété qu'on ne pose
// pas sur un nœud, et casse le jour où une propriété de plus décale les noms.
//
// La liste EST le relevé, dans Chromium, Firefox et WebKit (le moteur de Safari), des noms d'au plus `RESERVED_NAME_MAX_LENGTH`
// caractères portés par le prototype de chaque classe globale, et en propre par `window`, `document`
// et `navigator`. Elle est large exprès (matrices, points, constantes WebGL compris) : un nom réservé
// à tort coûte quelques octets, un nom manqué rouvre le bogue. Le test de réservation refait le relevé
// dans les navigateurs installés : un nom neuf du navigateur fait rougir tant qu'il n'est pas ici.
//
// Hors de cette liste : les accès NOMMÉS, qui dépendent de la page — un champ `name="q"` fait de
// `form.q` une propriété en lecture seule, un `id` ou un `<form name>` s'expose sur `window` ou
// `document`. Les noms écrits dans un gabarit sont déjà réservés par le relevé des noms d'instance
// (ils sont dans le code compilé) ; un nom qui n'existe qu'à l'exécution ne l'est pas. Le runtime ne
// pose aucune propriété interne sur `window` ni sur `document`. Un appelant de `minifyJs` qui passe
// son propre cache réserve lui-même ces noms (`reserveMangleNames(cache, PLATFORM_NAMES)`).
// ============================================================================
export const PLATFORM_NAMES = ['Q', 'a', 'b', 'c', 'd', 'e', 'f', 'r', 'w', 'x', 'y', 'z', 'CW', 'R8', 'RG', 'as', 'at', 'ax', 'ay', 'ch', 'cx', 'cy', 'db', 'dx', 'dy', 'fr', 'fx', 'fy', 'go', 'id', 'k1', 'k2', 'k3', 'k4', 'ok', 'p1', 'p2', 'p3', 'p4', 'r1', 'r2', 'rx', 'ry', 'to', 'x1', 'x2', 'y1', 'y2', 'CCW', 'CSS', 'INT', 'Ink', 'MAX', 'MIN', 'Map', 'NaN', 'ONE', 'R8I', 'RED', 'RG8', 'RGB', 'Set', 'URL', 'add', 'all', 'alt', 'arc', 'big', 'cmp', 'csp', 'cue', 'dir', 'div', 'end', 'gap', 'get', 'has', 'in1', 'in2', 'ink', 'key', 'low', 'm11', 'm12', 'm13', 'm14', 'm21', 'm22', 'm23', 'm24', 'm31', 'm32', 'm33', 'm34', 'm41', 'm42', 'm43', 'm44', 'map', 'max', 'mid', 'min', 'mul', 'now', 'pad', 'pan', 'pop', 'put', 'red', 'rel', 'rev', 'rtt', 'run', 'sdp', 'set', 'src', 'sub', 'sup', 'tag', 'tee', 'top', 'upX', 'upY', 'upZ', 'url', 'use']

// ============================================================================
// assertNoStringIndexedMjsAccess() : check au build qui fail si on détecte
// un accès string-indexé sur une prop `_mjs_*`. Garde-fou pour le mangleCache.
//
// Pourquoi : esbuild mangle les props `/^_mjs_/` via DOTTED access uniquement
// (`obj._mjs_intro` → `obj.a`). Un accès via string (`obj['_mjs_intro']`) ne
// participe PAS au mangle → après minification, la string `'_mjs_intro'` ne
// matche plus la clé manglée `'a'` → crash silencieux à runtime.
//
// Patterns détectés :
//   1. `obj['_mjs_X']` ou `obj["_mjs_X"]`  : accès indexé direct
//   2. `_mjs_${...}` dans template literal : interpolation de prop dynamique
//   3. `'_mjs_' + X`                       : concat string runtime
//   4. `Object.defineProperty(*, '_mjs_X', …)` / `Reflect.X(*, '_mjs_X', …)`
//   5. `'_mjs_X' in obj`                   : test d'existence par string
//   6. `Object.hasOwn(*, '_mjs_X')` / `hasOwnProperty.call(*, '_mjs_X')` : idem
//   7. `{ '_mjs_X': … }`                  : clé d'objet entre guillemets
//
// Faux positifs minimisés : le source est lu par `blankNonCode()` (infra), qui
// blanchit commentaires, chaînes de données et littéraux regex. Un de ces
// patterns écrit en commentaire de doc (cf. cet en-tête), en prose d'un
// composant ou dans la regex qui sert à le détecter est donc ignoré.
//
// Pas de Proxy runtime pour intercepter ces accès : ça défait un gain clé
// de V2 (suppression du Proxy). Le check build-time couvre 100%
// du code généré et minifié.
// ============================================================================

/** Chaîne qui EST un nom interne (`'_mjs_'` seule = base d'une concaténation, ou `'_mjs_foo'`) :
 *  gardée où qu'elle soit dans le source, c'est elle que les motifs cherchent. */
const MJS_NAME_STRING = /^_mjs_(?:[a-zA-Z_$][\w$]*)?$/

/** Mots-clés derrière lesquels un `/` ouvre un littéral regex (`return /x/`) et non une division
 *  (`total / n`) : hors de cette liste, un `/` qui suit un identifiant, un nombre, `)`, `]`, `}` ou
 *  une chaîne close divise. */
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'case', 'do', 'else', 'yield', 'await', 'throw'])
// un caractère de nom, lettres accentuées comprises (`unité / 2` divise, comme `unite / 2`)
const NAME_CHAR = /[\p{ID_Continue}$]/u

/** Fin d'une chaîne `'…'`/`"…"` ouverte en `start` : index APRÈS le guillemet fermant, `-1` si elle
 *  ne se ferme pas avant la fin de ligne (ce n'était pas une chaîne — un guillemet isolé ne doit
 *  alors rien décaler). */
function scanQuoted(source: string, start: number, quote: string): number {
  let i = start + 1
  while(i < source.length) {
    const c = source[i]
    if(c === '\\') { i += 2; continue }
    if(c === '\n') return -1
    if(c === quote) return i + 1
    i++
  }
  return -1
}

/** Fin d'un littéral regex ouvert en `start` : index APRÈS le `/` fermant, `-1` si le motif franchit
 *  une fin de ligne (un littéral regex ne la franchit jamais → c'était une division). Les classes
 *  `[…]` peuvent contenir un `/` nu, les échappements sautent deux caractères. */
function scanRegexLiteral(source: string, start: number): number {
  let i       = start + 1
  let inClass = false
  while(i < source.length) {
    const c = source[i]
    if(c === '\\') { i += 2; continue }
    if(c === '\n') return -1
    if(inClass) {
      if(c === ']') inClass = false
      i++
      continue
    }
    if(c === '[') { inClass = true; i++; continue }
    if(c === '/') return i + 1
    i++
  }
  return -1
}

// ============================================================================
// blankNonCode() : neutralise tout ce qui n'est pas du code, SANS bouger une
// seule position (même longueur, `\n` gardés) — les motifs scannent donc du
// code, et la ligne citée par l'erreur reste celle du source.
//
// Une suite de `String.replace` ne peut pas rendre ce service : une regex ne
// sait pas dans quel contexte elle tombe, et chaque contexte manqué rend à la
// garde un silence indistinguable d'un fichier sain.
//   • `/*` cité dans un commentaire de LIGNE (`// repli '/*'`, mjs_init.ts)
//     ouvre un faux bloc avalé jusqu'au premier `*/` du fichier — des dizaines
//     de milliers de caractères de cœur jamais vérifiés.
//   • `//` dans une chaîne (`"a // b"`) blanchit la fin de la ligne.
//   • apostrophe dans un gabarit (`` `l'état` ``) ou guillemet dans une classe
//     regex (`/['"]/`) : toutes les chaînes suivantes décalées d'un cran.
//
// Ce que la lecture garde VOLONTAIREMENT :
//   • le texte des gabarits `` `…` `` — le motif nº2 a besoin de lire
//     `` [`_mjs_${…}`] `` ; les expressions `${…}`, elles, sont relues comme du
//     code (chaînes et commentaires dedans blanchis).
//   • une chaîne en position de CLÉ (précédée de `[` ou `,`) : motifs nº1 et nº4.
//   • une chaîne qui EST un nom interne, où qu'elle soit : motifs nº3, nº5, nº6 et nº7.
// Le reste des chaînes est de la DONNÉE (prose d'un composant, message citant
// un exemple) et part au blanc : un exemple en prose ne casse pas un build.
// ============================================================================
export function blankNonCode(source: string): string {
  const n   = source.length
  const out = source.split('')
  const blank = (from: number, to: number): void => {
    for(let k = from; k < to; k++) {
      if(out[k] !== '\n') out[k] = ' '
    }
  }
  // contextes traversés : un `` ` `` empile le code qui l'ouvre (avec ses accolades à rétablir), un
  // `${` empile le gabarit qui l'ouvre
  const stack: { tpl: boolean; depth: number }[] = []
  let inTpl  = false
  let depth  = 0
  let prev   = ''    // dernier caractère de CODE significatif (décide regex vs division)
  let prevAt = -1    // sa position, pour relire le mot-clé qui précède un `/`
  let i      = 0
  while(i < n) {
    const c = source[i]
    if(inTpl) {
      if(c === '\\') { i += 2; continue }
      if(c === '`') {
        const frame = stack.pop()
        inTpl  = frame ? frame.tpl : false
        depth  = frame ? frame.depth : 0
        prev   = '`'
        prevAt = i
        i++
        continue
      }
      if(c === '$' && source[i + 1] === '{') {
        stack.push({ tpl: true, depth })
        inTpl  = false
        depth  = 0
        prev   = '{'
        prevAt = i + 1
        i += 2
        continue
      }
      i++
      continue
    }
    if(c === '/' && source[i + 1] === '/') {
      let j = i + 2
      while(j < n && source[j] !== '\n') j++
      blank(i, j)
      i = j
      continue
    }
    if(c === '/' && source[i + 1] === '*') {
      let j = i + 2
      while(j < n && !(source[j] === '*' && source[j + 1] === '/')) j++
      j = Math.min(n, j + 2)
      blank(i, j)
      i = j
      continue
    }
    if(c === '/' && regexLiteralStarts(source, prev, prevAt)) {
      const end = scanRegexLiteral(source, i)
      if(end > 0) {
        blank(i + 1, end - 1)    // les deux `/` restent, le motif part au blanc
        prev   = '/'
        prevAt = end - 1
        i      = end
        continue
      }
    }
    if(c === '\'' || c === '"') {
      const end = scanQuoted(source, i, c)
      if(end > 0) {
        const body  = source.slice(i + 1, end - 1)
        const isKey = prev === '[' || prev === ','
        if(!isKey && !MJS_NAME_STRING.test(body)) blank(i, end)
        prev   = c
        prevAt = end - 1
        i      = end
        continue
      }
    }
    if(c === '`') {
      stack.push({ tpl: false, depth })
      inTpl = true
      i++
      continue
    }
    if(c === '{') depth++
    if(c === '}') {
      const frame = stack[stack.length - 1]
      if(depth === 0 && frame && frame.tpl) {
        stack.pop()
        inTpl = true
        depth = frame.depth
        i++
        continue
      }
      if(depth > 0) depth--
    }
    if(!/\s/.test(c)) { prev = c; prevAt = i }
    i++
  }
  return out.join('')
}

/** Vrai si le `/` rencontré ouvre un littéral regex, faux s'il divise — décidé sur le dernier
 *  caractère de code. Au moindre doute on tranche pour la DIVISION : prendre une division pour une
 *  regex blanchirait du vrai code, et une garde qui blanchit du code ne garde plus rien. Après un `++`
 *  ou un `--`, sa place tranche : posé après son opérande (`n++ / 2`, `t[i]-- / 2`, `(a.b)++ / 2`), la
 *  barre divise ; posé avant (`++/a/.lastIndex` : après un opérateur, un mot-clé ou un retour à la
 *  ligne), elle ouvre une regex. */
function regexLiteralStarts(source: string, prev: string, prevAt: number): boolean {
  if(prev === '') return true
  if(NAME_CHAR.test(prev)) return keywordEndsAt(source, prevAt)
  if((prev === '+' || prev === '-') && source[prevAt - 1] === prev) {
    let k = prevAt - 2
    while(k >= 0 && (source[k] === ' ' || source[k] === '\t')) k--
    if(k < 0) return true
    if(source[k] === ')' || source[k] === ']') return false
    return NAME_CHAR.test(source[k]) ? keywordEndsAt(source, k) : true
  }
  return !')]}\'"`'.includes(prev)
}

/** Vrai si le mot qui finit en `at` est un mot-clé après lequel une expression commence (`return /a/`) ; le mot se lit sur place, en
 *  remontant ses caractères, jamais sur tout le texte qui le précède. */
function keywordEndsAt(source: string, at: number): boolean {
  let start = at
  while(start > 0 && NAME_CHAR.test(source[start - 1])) start--
  return REGEX_AFTER_WORD.has(source.slice(start, at + 1))
}

/** Fin d'un gabarit `` `…` `` ouvert en `start` : index APRÈS le `` ` `` fermant (la fin du source si
 *  jamais fermé). Une expression `${…}` se lit comme du code. */
function skipTemplate(source: string, start: number, visit?: (at: number) => void): number {
  let i = start + 1
  while(i < source.length) {
    const c = source[i]
    if(c === '\\') { i += 2; continue }
    if(c === '`') return i + 1
    if(c === '$' && source[i + 1] === '{') {
      const group = scanGroup(source, i + 2, visit)
      if(group.close < 0) return source.length
      i = group.close + 1
      continue
    }
    i++
  }
  return source.length
}

/** Parcourt du code depuis `from` jusqu'au `)`, `]` ou `}` qui ferme le groupe ouvert juste avant :
 *  sa position (`-1` si le source finit avant) et celle des virgules de premier niveau. Chaînes,
 *  gabarits, regex et commentaires sont sautés d'un bloc ; `visit` reçoit la position de chaque `µ`
 *  rencontré dans du vrai code (expressions `${…}` des gabarits comprises). */
function scanGroup(source: string, from: number, visit?: (at: number) => void): { close: number; commas: number[] } {
  const commas: number[] = []
  let depth  = 0
  let prev   = ''
  let prevAt = -1
  let i      = from
  while(i < source.length) {
    const c = source[i]
    if(c === '/' && source[i + 1] === '/') {
      while(i < source.length && source[i] !== '\n') i++
      continue
    }
    if(c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      i = end < 0 ? source.length : end + 2
      continue
    }
    if(c === '/' && regexLiteralStarts(source, prev, prevAt)) {
      const end = scanRegexLiteral(source, i)
      if(end > 0) { prev = ')'; prevAt = end - 1; i = end; continue }
    }
    if(c === '\'' || c === '"') {
      const end = scanQuoted(source, i, c)
      if(end > 0) { prev = c; prevAt = end - 1; i = end; continue }
    }
    if(c === '`') {
      i      = skipTemplate(source, i, visit)
      prev   = '`'
      prevAt = i - 1
      continue
    }
    if(c === 'µ' && visit) visit(i)
    if(c === '(' || c === '[' || c === '{') depth++
    else if(c === ')' || c === ']' || c === '}') {
      if(depth === 0) return { close: i, commas }
      depth--
    }
    else if(c === ',' && depth === 0) commas.push(i)
    if(!/\s/.test(c)) { prev = c; prevAt = i }
    i++
  }
  return { close: -1, commas }
}

/** Retire, dans le source du runtime, le 3e argument (texte français de secours) de chaque appel
 *  `µ._mjs_msg(clé, variables, 'texte')` / `µ._mjs_txt(…)`. Seul un 3e argument qui est une chaîne
 *  littérale simple part ; un appel à 2 arguments, ou à 3e argument calculé (`fr`, concaténation,
 *  gabarit…), reste intact. Les appels cités dans un commentaire, une chaîne ou un gabarit ne sont
 *  pas des appels : ils ne bougent pas. */
export function stripMsgFallbacks(source: string): string {
  const call = /^µ\._mjs_(?:msg|txt)\s*\(/
  const cuts: Array<[number, number]> = []
  const visit = (at: number): void => {
    const m = call.exec(source.slice(at, at + 40))
    if(m === null) return
    const { close, commas } = scanGroup(source, at + m[0].length)
    if(close < 0 || commas.length !== 2) return
    const third = source.slice(commas[1] + 1, close).trim()
    if(!/^(?:'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*")$/.test(third)) return
    cuts.push([commas[1], close])
  }
  let pos = 0
  while(pos < source.length) {
    const group = scanGroup(source, pos, visit)
    if(group.close < 0) break
    pos = group.close + 1
  }
  let out    = ''
  let cursor = 0
  for(const [from, to] of cuts.sort((a, b) => a[0] - b[0])) {
    out   += source.slice(cursor, from)
    cursor = to
  }
  return out + source.slice(cursor)
}

export function assertNoStringIndexedMjsAccess(source: string, filename: string): void {
  // le source original sert à citer la ligne fautive ; le blanchi, de même longueur, à scanner
  const stripped = blankNonCode(source)

  // Patterns ciblés : uniquement les VRAIS accès string-indexés. On ne matche
  // PAS les valeurs string assignées (`el.id = '_mjs_X'`) car elles n'accèdent
  // pas à une prop _mjs_*.
  const patterns: { re: RegExp; label: string }[] = [
    {
      // `obj['_mjs_X']` ou `obj["_mjs_X"]` : accès indexé direct sur prop
      re: /\[\s*(['"])_mjs_[a-zA-Z_$][\w$]*\1\s*\]/,
      label: t('bundler.minify.label-access-indexed'),
    },
    {
      // `obj[`_mjs_${...}`]` : interpolation dynamique de prop _mjs_*
      re: /\[\s*`_mjs_\$\{[^`]*`\s*\]/,
      label: t('bundler.minify.label-access-template'),
    },
    {
      // `Object.defineProperty(*, '_mjs_X', ...)` : définit une prop par
      // string → la déclaration ne participe pas au mangle, le mangle des
      // accès dotted aboutit à un nom différent → la prop "déclarée" et la
      // prop "lue" sont DEUX entités distinctes après minify.
      re: /Object\.defineProperty\s*\([^,]+,\s*(['"])_mjs_[a-zA-Z_$][\w$]*\1/,
      label: t('bundler.minify.label-define-property'),
    },
    {
      // `Reflect.get/set/has/deleteProperty(obj, '_mjs_X', ...)`
      re: /Reflect\.(get|set|has|deleteProperty|defineProperty)\s*\([^,]+,\s*(['"])_mjs_[a-zA-Z_$][\w$]*\2/,
      label: t('bundler.minify.label-reflect'),
    },
    {
      // `'_mjs_' + X` : le nom est fabriqué à l'exécution, la base littérale ne participe pas au
      // mangle → la prop lue n'est jamais celle qu'un accès pointé a raccourcie
      re: /(['"])_mjs_[\w$]*\1\s*\+/,
      label: t('bundler.minify.label-concat'),
    },
    {
      // `'_mjs_X' in obj` : esbuild ne mangle pas la string d'un `in` (vérifié sur esbuild) alors
      // qu'il mangle l'écriture pointée voisine → le test ne trouve JAMAIS la prop
      re: /(['"])_mjs_[\w$]*\1\s*in\s/,
      label: t('bundler.minify.label-in'),
    },
    {
      // `Object.hasOwn(o, '_mjs_X')`, `hasOwnProperty.call(o, '_mjs_X')`, `o.hasOwnProperty('_mjs_X')` :
      // même raison que `in`, la string n'est pas manglée → le test ne trouve JAMAIS la prop
      re: /hasOwn(?:Property)?(?:\s*\.\s*(?:call|apply))?\s*\([^)]*?(['"])_mjs_[a-zA-Z_$][\w$]*\1/,
      label: t('bundler.minify.label-has-own'),
    },
    {
      // `{ '_mjs_X': … }` : une clé d'objet entre guillemets n'est pas manglée (esbuild sans
      // mangleQuoted) → la prop posée n'est jamais celle que lit l'accès pointé ; la correspondance
      // commence sur la clé, la ligne citée est la sienne
      re: /(?<=[{,]\s*)(['"])_mjs_[a-zA-Z_$][\w$]*\1\s*:/,
      label: t('bundler.minify.label-key-quotes'),
    },
  ]

  for (const { re, label } of patterns) {
    const m = stripped.match(re)
    if (m) {
      const idx = m.index ?? stripped.indexOf(m[0])
      const line = idx >= 0 ? stripped.slice(0, idx).split('\n').length : 0
      const lineContent = source.split('\n')[line - 1] ?? ''
      throw new Error(t('bundler.minify.mjs-prop-access-invalid', { file: filename, line, label, content: lineContent.trim() }))
    }
  }
}

export interface MinifyOpts {
  /** Veto explicite : `true` = minifie, `false` = ne minifie PAS (même si NODE_ENV=production),
   *  `undefined` = pas d'avis, on retombe sur `NODE_ENV === 'production'`. */
  force?: boolean
  /** Génère une source map. */
  sourceMap?: boolean
  /** Filename pour les erreurs et la map. */
  filename?: string
  /**
   * Cache partagé pour le mangle de propriétés `_mjs_*`. Mutateur : esbuild
   * ajoute les nouvelles entrées au cache fourni → la même prop est manglée
   * vers le même nom court à travers tous les fichiers du bundle.
   * Si undefined : pas de mangle de props (mangle seulement des identifiers locaux).
   */
  mangleCache?: Record<string, string | false>
  /**
   * Niveau de PROD (clé `logLevel` de mjs.config.json) qui détermine la liste `pure` ci-dessous
   * (cf. `buildPureList`) — TOUJOURS le niveau de prod, jamais celui de l'environnement en cours
   * de build. Sans effet avec `dev`. Absent : `'error'`, le défaut de production.
   */
  logLevel?: LogLevelName
  /**
   * Build de DÉVELOPPEMENT : minifier ne fait que minifier (noms, espaces). La ligne `µ.debug = …` reste, aucune
   * lecture de `µ.debug` n'est remplacée, la liste `pure` reste vide et `runtimeSource` ne retire rien : le niveau de
   * la console s'applique à l'exécution, `µ.debug = true` tapé dans la console garde son effet. Absent : production.
   */
  dev?: boolean
  /**
   * Le texte est celui du runtime du framework (cœur, morceau d'effet), jamais du code d'une appli, et le build
   * est un build de PRODUCTION (le développement garde ses traces, minifié ou non) : à un niveau de PROD qui
   * coupe `log` (cf. `logLevel`), ses traces `µ.log(…)` et `µ._mjs_logger()?.(…)` partent avec leurs arguments
   * et l'aide `µ._mjs_logger` avec elles (cf. `cutRuntimeTraces`), et ses appels `µ.warn(…)` / `µ.error(…)` qui écrivent un
   * message du développement seul (cf. `DEV_ONLY_MESSAGES`) ; aux niveaux 'error' et 'silent', ses appels `µ.warn(…)` aussi,
   * et au niveau 'silent' ses appels `µ.error(…)` (cf. `journal`, `runtimeCallsCut`). Absent : rien de plus que la liste `pure`.
   */
  runtimeSource?: boolean
  /**
   * Avec `runtimeSource` : le cœur de ce build embarque le journal des erreurs (mjs_journal.ts), qui enveloppe `µ.error`
   * pour envoyer chaque erreur au serveur — au niveau 'silent', les appels `µ.error(…)` du runtime restent alors en place.
   * Absent : ils restent aussi ; seul un `false` (le cœur n'a pas le journal) les retire.
   */
  journal?: boolean
  /**
   * Définitions supplémentaires (esbuild `define`), FUSIONNÉES à celles posées ci-dessous
   * (`'µ.debug'`) — jamais un remplacement. Sert `MJS_DEBUG` (identifiant LIBRE, contrairement à
   * `µ.debug` qui est une propriété derrière un `µ` local, cf. bandeau de `transform()` plus bas) :
   * l'appelant (bundler/index.ts, bundleRuntime) y passe `{ MJS_DEBUG: 'false' }` en prod.
   */
  define?: Record<string, string>
}

export async function minifyJs(
  source: string,
  opts: MinifyOpts = {}
): Promise<MinifyResult> {
  // `force` est un VETO explicite dans les deux sens : `false` n'était
  // jusque-là qu'un « je ne demande rien » que `NODE_ENV=production` écrasait, si bien
  // qu'un projet en `env: 'dev'` bâti sur une machine où NODE_ENV traîne à 'production'
  // se retrouvait minifié malgré sa config. `undefined` (aucun avis) retombe sur NODE_ENV,
  // comportement historique des appelants qui ne passent pas l'option.
  const shouldMinify = opts.force ?? (process.env.NODE_ENV === 'production')

  if (!shouldMinify) {
    return { code: source }
  }

  const useMangleCache = opts.mangleCache !== undefined

  // Garde-fou mangleCache : si un accès string-indexé `obj['_mjs_X']` traîne
  // dans le source, il ne participe pas au mangle et casse à runtime. On
  // throw IMMÉDIATEMENT avec un message clair pointant la ligne fautive.
  if (useMangleCache) {
    assertNoStringIndexedMjsAccess(source, opts.filename ?? '<unknown>')
  }

  // Strip de µ.debug en prod (cf. V1) : tout `if (µ.debug) {…}` est éliminé
  // par DCE, la déclaration/assignation ISOLÉE `µ.debug = …` retirée à part.
  //
  // les DEUX anciennes
  // substitutions regex étaient dangereuses en prod :
  //   • `[^;]+` acceptait les `\n` — un `µ.debug = true` SANS `;`
  //     final (Civet n'en émet pas) étendait le motif jusqu'au premier `;`
  //     trouvé PLUS BAS, AVALANT tout le code intermédiaire (suppression
  //     silencieuse d'instructions en prod, ou build cassé avec une erreur
  //     esbuild cryptique). Fix : `[^;\n]+` interdit le franchissement de
  //     ligne ; `[ \t]*$` (au lieu de `[\s]*$`) n'absorbe plus les lignes
  //     blanches suivantes (décalage de sourcemaps).
  //   • la 2e regex (`µ.debug` bare → `false`) opérait sur le
  //     texte brut, sans conscience des chaînes/templates (une chaîne
  //     contenant « µ.debug » était corrompue en `false`) NI des assignations
  //     composées (`µ.debug ||= …` → `false ||= …`, LHS invalide →
  //     transform() jette). REMPLACÉE par `define: { 'µ.debug': 'false' }`
  //     d'esbuild ci-dessous : substitution AST (JAMAIS dans une chaîne /
  //     template / commentaire) qui laisse une CIBLE d'assignation TELLE
  //     QUELLE (esbuild ne remplace pas un LHS) — plus aucun crash sur
  //     `µ.debug = x` inline ou composé, et les `if (µ.debug)` partent en DCE.
  //
  // On garde donc UNIQUEMENT le retrait de l'instruction `µ.debug = …` ci-dessous (`void 0;` à sa place) ; les
  // LECTURES (→ false → DCE) sont déléguées au `define`. `pure:` (plus bas)
  // remplace par ailleurs l'ancienne regex `µ.log(...) → void 0` (qui
  // cassait les appels imbriqués `µ.log(fn(g(y)))`) ; il ne vaut que pour un `µ`
  // libre, les traces du runtime passent par `cutRuntimeTraces` (cf. plus haut).
  //
  // L'instruction est cherchée dans l'arbre du fichier (cf. withoutDebugAssignments) : une ligne de DOCUMENTATION montrant
  // « µ.debug = true » dans un gabarit littéral (guide de débogage exporté par un module) n'en est pas une, elle reste affichée.
  //
  // En développement (`dev`), rien n'est cherché : la ligne reste, comme sans minification.
  const dev     = opts.dev === true
  const cleaned = dev ? source : withoutDebugAssignments(source)

  // traces du texte du runtime : retirées du code envoyé quand le niveau de PROD coupe `log` (même
  // critère que la liste `pure`, `µ.log` y figure à tout niveau sauf 'log'), avec les messages du développement seul ; ses avertissements aux niveaux
  // 'error' et 'silent', ses erreurs au niveau 'silent' sans le journal, cf. `cutRuntimeTraces` ; en développement,
  // le niveau 'log' : ni liste `pure`, ni trace retirée
  const level      = dev ? 'log' : (opts.logLevel ?? 'error')
  const cut        = opts.runtimeSource === true ? runtimeCallsCut(level, opts.journal !== false) : []
  const cutsTraces = cut.length > 0
  const text       = cutsTraces ? cutRuntimeTraces(cleaned, cut) : cleaned

  // le transform() + merge ci-dessous
  // touche `opts.mangleCache`, un objet PARTAGÉ MUTABLE entre tous les appels
  // de compilation en vol (cf. le commentaire détaillé en tête de fichier) —
  // sérialisé PAR mangleCache pour empêcher deux fichiers compilés en
  // parallèle de s'assigner le MÊME nom court à deux propriétés `_mjs_*`
  // DIFFÉRENTES. Sans mangleCache (dev, ou minify sans mangle de props), pas
  // de verrou : `withMangleCacheLock` exécute alors directement, sans file.
  // copie figée du cache des noms (cf. frozenMangleCache) : ni verrou ni fusion, le cache rendu doit être celui donné
  const frozen = useMangleCache && frozenCaches.has(opts.mangleCache!)
  return withMangleCacheLock(useMangleCache && !frozen ? opts.mangleCache : undefined, async () => {
    const result = await transform(text, {
      minify: true,
      target: 'es2022',
      format: 'esm',
      sourcemap: opts.sourceMap ? 'external' : false,
      sourcefile: opts.filename,
      treeShaking: true,
      // µ.debug → false en
      // prod via define AST : jamais dans une chaîne/template, jamais sur un
      // LHS (cf. le commentaire de `cleaned` plus haut). La clé non-ASCII
      // `µ.debug` est acceptée par esbuild et les chaînes littérales restent intactes.
      //
      // CE `define`-ci ne substitue RIEN dans le cœur : `µ` y est déclaré localement
      // (`var MetaViewStub, µ;`, mjs_init.ts), et esbuild n'applique pas `define`
      // derrière une déclaration locale — un cœur de prod garde donc `if (µ.debug)` partout où
      // cette FORME LITTÉRALE est encore écrite. Sans conséquence observable pour cette clé-là :
      // la ligne d'initialisation `µ.debug = false` est retirée par le strip ci-dessus, le
      // drapeau vaut `undefined` (faux), et `window.µ` n'étant pas exposé en prod, il n'y a de
      // toute façon aucun moyen de le rallumer. Laissé en place pour une éventuelle chaîne/
      // propriété littérale résiduelle, et pour redevenir utile si `µ` passait un jour en global.
      //
      // C'est `MJS_DEBUG` (`opts.define`, posé par l'appelant), un IDENTIFIANT LIBRE et non une
      // propriété d'objet, qui porte réellement l'élimination : aucune déclaration locale ne le
      // masque, `define` le remplace donc PARTOUT dans le cœur où les sources du runtime lisent
      // `µ.debug` (converties à `MJS_DEBUG` — cf. mjs_easing/mjs_for/mjs_if/mjs_init/mjs_router/
      // mjs_destroy_hooks/mjs_debug/mjs_devinspect/mjs_devpanel.ts), et chaque `if (MJS_DEBUG)`
      // part en DCE avec `opts.define = { MJS_DEBUG: 'false' }`. En développement (`dev`), `µ.debug` reste lu.
      define: { ...(dev ? {} : { 'µ.debug': 'false' }), ...(cutsTraces ? { MJS_TRACE: 'null' } : {}), ...opts.define },
      // `pure` plutôt que `drop: ['console']` : `drop` vide TOUJOURS les corps de µ.error/µ.warn,
      // sans distinction de niveau — contrat trahi (« les erreurs ne doivent JAMAIS être
      // silencieuses », mjs_init) si le projet n'a rien demandé de tel. `pure` retire au
      // contraire EXACTEMENT ce que la clé `logLevel` (mjs.config.json) autorise pour le niveau
      // de PROD (cf. `buildPureList`) : au niveau `'warn'`, seuls les niveaux de TRACE
      // (log/info/debug) partent, et `µ.log` quand `µ` est un nom libre (jamais le cas dans le
      // cœur ni dans un composant : les appels du runtime partent par `cutRuntimeTraces`, cf.
      // `runtimeSource`) — `console.warn`/`µ.warn` rejoignent la liste au niveau `'error'`
      // (le défaut de production), `console.error`/`µ.error` au niveau `'silent'`.
      //
      // MESURÉ (sonde esbuild isolée) — marquer `console.warn`/`console.error`
      // pur (niveaux `'error'`/`'silent'`) vide aussi l'appel INTERNE `console.warn(...)`/
      // `console.error(...)` dans le CORPS de `µ.warn`/`µ.error` eux-mêmes (mjs_init.ts, concaténé
      // dans ce même mjs_core.js) — exactement comme `console.log` vide déjà celui de `µ.log` au
      // niveau `'warn'` (cf. le commentaire `define`/µ.debug ci-dessus, même famille de problème).
      // Les CALL SITES `µ.warn(...)`/`µ.error(...)` ailleurs dans le bundle (composants : `µ` y
      // est une liaison IMPORTÉE, pas une globale) ne sont eux JAMAIS retirés par `pure` — sondé
      // séparément, aucune régression de flux applicatif possible : ceux du code d'une appli restent,
      // rendus muets à l'exécution ; ceux du runtime partent par `cutRuntimeTraces` (cf. `runtimeSource`).
      pure: buildPureList(level),
      // Mangle des propriétés internes `_mjs_*` cohérent inter-fichiers
      // via mangleCache. L'API publique (`µ.X`, `$.X`) reste préservée par
      // le regex (qui matche uniquement le préfixe `_mjs_`).
      mangleProps: useMangleCache ? /^_mjs_/ : undefined,
      mangleCache: useMangleCache ? opts.mangleCache : undefined,
      keepNames: false,
      // seul commentaire encore là : le `//!` MJS (les autres sont retirés à la lecture du composant), gardé selon le réglage
      legalComments: KEPT_MJS_COMMENT ? 'inline' : 'none',
    })

    // Merge les nouvelles entrées du cache (esbuild en ajoute) dans l'objet
    // partagé pour que les compilations suivantes voient les mêmes mappings ; copie figée : rien à fusionner, un nom créé est une erreur
    // (FrozenNameCreatedError) que le bundler rattrape en rejouant la minification sur le cache des noms
    if (useMangleCache && result.mangleCache) {
      const given   = opts.mangleCache!
      const back    = result.mangleCache
      const created = frozen ? Object.keys(back).filter(prop => !Object.hasOwn(given, prop) || given[prop] !== back[prop]) : []
      if (created.length > 0) throw new FrozenNameCreatedError(t('bundler.minify.name-created-frozen', { file: opts.filename ?? '<unknown>', props: created.sort().join(', ') }))
      if (!frozen) Object.assign(given, back)
    }

    const out: MinifyResult = {
      code: result.code,
      map: opts.sourceMap ? result.map : undefined,
    }
    esbuiltTexts.set(out, result.code)
    return out
  })
}
