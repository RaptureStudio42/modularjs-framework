// État du compilateur — classe `CompilerState` + isolation par flux async
// pour permettre des `compileMjs` concurrents sans race condition.
//
// Architecture :
//   - `CompilerState` : classe avec toutes les ivars + méthodes (reset,
//     genId, getEffectVars). Instantiable pour usages isolés.
//   - `state` : Proxy exporté pour compat avec les ~110 sites existants
//     qui font `state.counter`, `state.events`, etc. Le Proxy redirige
//     dynamiquement vers le store async courant.
//   - `withState(fn)` : exécute `fn` avec un nouveau `CompilerState` isolé.
//     Tous les `await` à l'intérieur de `fn` propagent automatiquement le
//     contexte via Node's `AsyncLocalStorage`. Le bundler appelle ça par
//     fichier pour permettre `Promise.all([compile(f1), compile(f2), ...])`
//     sans corruption mutuelle.
//
// Le Proxy ajoute ~5-10ns par accès ; pour ~100k accès par compile, c'est
// négligeable (1ms cumulé). V8 inline les Proxy quand le handler est stable.
//
// V2 — dispatch direct sans bitmask :
//   - `effectsByVar: Map<varName, code[]>` accumule le code de chaque update
//     indexé par la liste des vars dont il dépend.
//   - Plus de `useBigInt`/`n`/`m1` (suffixes BigInt) : ces champs ont disparu
//     avec le bitmask.

import { tokenize } from '../lexer/index.js'
import { emittedDepCode, convertCoffeeInterpolations, javaScriptShape, dependenciesJs, templateLocalsInScope } from './utils.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { analyzeSnippetOrNull } from '../analyzer/index.js'
import { t } from '../messages/index.js'
import { maskNonCode } from '../mask.js'
import { typedLine, printDiagnostic, type LintToggles } from '../diagnostics.js'
import type { HandlerReference } from '../handler-reference.js'

// raccourci `$var` dans un TEXTE d'attribut (`title="de $min à $max"`) : même repère que `parseMixedString`
// (utils.ts), qui écrit la variable dans le texte — lettre ou `_` après le `$` (« 5$ » est un prix), pas collé
// à un mot, ni après un point seul (`a.$b`) mais bien après `..` ou `...` (« $min..$max », « Chargement...$n »)
const SHORTCUT_TEXT_RE = /(?<![\w$]|(?<!\.)\.)\$\$?[a-zA-Z_][a-zA-Z0-9_$]*/g

export interface ResetOpts {
  analyzer?: any
  externalVars?: string[]
  // les noms que le <script>, le <script module> et les imports fournissent aux gestionnaires (cf. CompilerState.handlerScope)
  handlerScope?: Set<string> | null
  // les constantes du <script> et du <script module> (cf. CompilerState.handlerConsts)
  handlerConsts?: string[]
  // les fonctions et les méthodes du fichier qui peuvent annuler l'événement (cf. CompilerState.preventingNames)
  preventingNames?: ReadonlySet<string>
  // la langue du <script> du composant (cf. CompilerState.scriptLang)
  scriptLang?: string
  /** Nom du module compilé — best-effort, utilisé UNIQUEMENT pour enrichir les
   * messages d'erreur (ex. échec de compilation Civet d'une expression de
   * template, cf. generator/utils.ts:cleanJsExpr). Absent en dehors du
   * transpiler complet (ex. appels directs à `compile()` dans les tests). */
  moduleName?: string
  /** coupe individuellement l'avertissement `reactivity` émis ici — reset à CHAQUE compile
   *  (isolé par flux async, cf. le bandeau du fichier), jamais un état global partagé entre
   *  deux compilations concurrentes. */
  lint?: LintToggles
  colorsEnabled?: boolean
  /** noms posés sur l'instance par le <script> (`@sock = …`) — un effet en direct sans `sock` écrit
   *  prend sa connexion dans `@sock` : sans lui, erreur du build (cf. attributes/index.ts) */
  instanceProps?: string[]
  /** build de développement : le code émis dit en plus, par mjs_debug.ts, une attache qui rend autre chose qu'une fonction et
   *  une prop à sens unique que l'enfant écrit lui-même ; absent ou `false` (production) : rien de plus n'est émis */
  devWarnings?: boolean
  /** construction qui peut rendre côté serveur : la route de la liaison d'un champ porte la marque 4 (cf. registerEventRoute,
   *  attributes/index.ts) ; absent ou `false`, le code émis est le même */
  serverRendered?: boolean
  /** valeurs calculées précises (option d'appli `derived: "precise"`) : l'écho d'une liaison `!{}` s'écrit `µ._set(…, 0)`, que le cœur
   *  ne prend pas pour une écriture du composant ; absent ou `false` (défaut) : l'affectation ordinaire */
  derivedPrecise?: boolean
  /** objets de l'état (option d'appli `proxy`) : `false`, rangés sans enveloppe — l'écriture d'un rappel de transition (`@introend={$o.n++}`)
   *  passe par le suivi des chemins avec ce réglage (cf. TranspileOpts.proxy) ; absent ou `true` (défaut) : le code de toujours */
  proxy?: boolean
}

/** Route d'événement telle qu'émise vers le runtime (`_mjs_bindEvents`) — 3 formes :
 *  `idx`               un seul handler, aucun modificateur (le cas courant) ;
 *  `[idx, flags]`      un seul handler + bitmask (bit 0 `.propagate`, bit 1 `.once`) ;
 *  `[[idx, flags], …]` PLUSIEURS handlers sur le même couple (événement, nœud) —
 *                      liaisons two-way d'abord, directives `@événement` ensuite.
 *  Les deux formes tableau se distinguent par `Array.isArray(slot[0])`. */
export type EventRoute = number | [number, number] | [number, number][]

// liste d'une variable nue, candidate à la mise à jour fine (cf. CompilerState.fineLists) : `id` du `{for}`, `v` la variable
export interface FineList {
  v: string
  id: string
  plain: string
  fine: () => { code: string, table: Record<string, number> } | null
}

/** Essai RÉEL (tokenize + forme de JavaScript), même recette que la tentative
 * « whole » de `getEffectVars` juste en dessous — sert à trancher si un
 * candidat (bloc de décomposition, avec ou sans ses accolades) est un
 * élément de tableau JS valide une fois isolé dans `[${candidate}]`.
 * Aucun effet de bord : un candidat invalide n'est qu'une hypothèse rejetée. */
function canParseAsArrayElement(candidate: string, externalVars: string[]): boolean {
  return javaScriptShape(tokenize(`[${candidate}]`, { externalVars }))
}

export class CompilerState {
  counter: number = 0
  events: Record<string, Record<string, EventRoute>> = {}
  /** Combien de LIAISONS occupent déjà un couple (événement, nœud) — clé
   * `evt id` (l'événement et l'id du nœud, séparés par une espace). Sert au seul point d'insertion des routes : une liaison
   * s'insère derrière la dernière liaison, une directive s'ajoute à la fin.
   * Interne au compilateur, jamais sérialisé. */
  eventBindCount: Record<string, number> = {}
  /** Types d'événements (parmi touchstart/touchmove/wheel) dont AU MOINS un
   * handler appelle preventDefault (modifier `.prevent` ou appel direct).
   * Sert à décider si le listener délégué de ce type peut être `passive`. */
  eventsWithPrevent: Set<string> = new Set()
  /** Fonctions et méthodes du <script> et du <script module> qui peuvent annuler l'événement (cf. collectPreventingNames,
   * transpiler/lint.ts) : un handler touchstart/touchmove/wheel qui en nomme une compte dans `eventsWithPrevent`. Vide hors du
   * transpileur */
  preventingNames: ReadonlySet<string> = new Set()
  inlines: string[] = []
  /** Locaux de gabarit EN PORTÉE de chaque gestionnaire de `inlines` (même index) :
   * variable et index des `{for}` englobants, argument de branche `{await}`/`{then}`,
   * nom d'un `{const}` du bloc courant. Liste vide pour un gestionnaire hors de tout
   * bloc. Le transpileur ne retire ces noms de la liste prédéclarée que du gestionnaire
   * qui les voit VRAIMENT (cf. CompilerState.templateLocals, l'union globale) — un
   * gestionnaire situé ailleurs garde la variable du `<script>`. */
  inlineLocals: string[][] = []
  /** La ligne du fichier de la balise qui porte chaque gestionnaire de `inlines` (même index) ;
   * `undefined` quand le nœud n'a pas de ligne. Lue par l'avertissement de l'événement brut. */
  inlineLines: Array<number | undefined> = []
  // le texte écrit de chaque gestionnaire (valeur de son attribut), même rang : une faute de Civet y est située
  inlineSources: string[] = []
  // les champs liés (`value=!{$r}`, `:group=!{$r}`, `files=!{$r}`) : l'attribut et sa variable tels qu'écrits, la ligne de la balise ;
  // lus par le refus d'une valeur qui attend liée à un champ (transpiler/await-derived.ts)
  boundFields: Array<{ field: string, written: string, line?: number }> = []
  // la tête de chaque bloc {await} : son id dans le code, son expression telle qu'écrite, effet compris (`$fiche *skeleton`), son option
  // `.keep` ; lue par le refus d'un bloc sur une valeur qui attend (transpiler/await-derived.ts), qui cite la tête telle qu'écrite
  awaitBlocks: Array<{ id: string, expr: string, keep: boolean }> = []
  // la faute de syntaxe de chaque gestionnaire écrit que Civet ne lit pas, même rang (null : aucune) : dite avant le lot (transpileur)
  inlineFaults: Array<Error | null> = []
  /** réglage `proxy: false` : élément d'une boucle `{for}` sur une liste CALCULÉE (`$l.filter(f)`) écrit par un gestionnaire (`inline` :
   *  son rang dans `inlines`) — écriture que le compilateur ne voit pas, signalée par le transpileur à la ligne de la balise */
  loopNotice: { inline: number, name: string, root: string }[] = []
  /** réglage `proxy: false` : écriture que le compilateur ne voit pas dans un rappel de transition (`@introstart`, `@introend`,
   *  `@outrostart`, `@outroend`), à la ligne de la balise qui le porte (cf. AvisInvisible ; élément d'une boucle `{for}` : forme 1) */
  callbackNotice: { line?: number, shape: number, name: string, root: string }[] = []
  // références de gestionnaire faites d'un nom seul (`@click=nom`, `@click={nom}`, `@click=@nom`), vérifiées par le transpileur
  handlerRefs: HandlerReference[] = []
  // les noms que le <script>, le <script module> et les imports fournissent aux gestionnaires, null hors du transpileur : un
  // nom seul qui n'en est pas et que le navigateur fournit (`@click=alert`) est appelé sans la balise pour `this`
  handlerScope: Set<string> | null = null
  // les constantes du <script> et du <script module> (`n := …`) : un rappel de transition ne les réaffecte pas, comme un gestionnaire
  handlerConsts: string[] = []
  // la langue du <script> du composant (`civet`, `coffee`, `js`, `ts` ; sans <script>, celle du projet, `defaultScriptLang`, Civet par
  // défaut), absente hors du transpileur : dans un composant en JavaScript ou en TypeScript, un gestionnaire ou un rappel de transition
  // garde sa lecture de `µafter (d), 1`, sans refus (cf. cleanJsHandler)
  scriptLang: string | undefined = undefined
  analyzer: any | null = null
  // avertissements d'un nom du `<script>` que la construction ne sait pas lire, déjà dits (expression et nom, cf. getEffectVars)
  toldUnreadableFunctions: Set<string> = new Set()
  externalVars: string[] = []
  isPrePass: boolean = false
  snippetRegistry: string[] = []
  hasFlip: boolean = false
  /** les tailles réservées des balises `@offscreen` du composant (`'24px'`, `'3rem'`) : une règle `content-visibility` par taille,
   * ajoutée au style de base (transpiler/index.ts) ; vide sans `@offscreen`, et le style ne change pas */
  offscreen: Set<string> = new Set()
  /** Attributs `on…` à `$x` sans accolades déjà signalés dans cette construction (`ligne\0nom`) : un avertissement par attribut. */
  warnedAttrs: Set<string> = new Set()
  /** les places gardées des balises `@size` du composant (`'320x48'`, `'x48'`) : une règle par valeur, ajoutée au style de base
   * (transpiler/index.ts, cf. sizeCss) ; vide sans `@size`, et le style ne change pas */
  sizes: Set<string> = new Set()
  hasDynamicSlots: boolean = false
  /** Dispatch direct V2 : map varName → liste de codes JS d'effects.
   * Chaque update text/attr/binding s'enregistre ici pour CHAQUE var dont
   * il dépend. Le runtime expose ça via `_mjs_effectsByVar[k]` et n'invoque que
   * les effects abonnés à la var muée. */
  effectsByVar: Map<string, string[]> = new Map()
  /** dédup O(1) de `registerEffect` : un Set PAR LISTE de `effectsByVar` (WeakMap clé =
   * la liste elle-même) — l'`Array.includes` par var devenait quadratique sur un composant
   * à beaucoup d'effects pour la MÊME var (~480 ms → 4 ms à 20 000 effects/var). Attaché à
   * la liste et non à la var : quand `effectsByVar` est remplacé (reset, fin de pré-passe
   * dans compile.ts), les listes neuves repartent avec un Set neuf — un miroir indexé par
   * var restait peuplé et faisait sauter tous les effects du vrai passage. */
  effectsSeen: WeakMap<string[], Set<string>> = new WeakMap()
  /** Effects sans dépendance réactive (ex: `{name}` où `name` est une const
   * locale `:=` non-réactive). Exécutés UNE FOIS au mount initial via
   * `_mjs_effectsAll`, jamais re-fired. */
  mountOnlyEffects: string[] = []
  /** miroir Set de `mountOnlyEffects` pour la dédup O(1) dans
   * `registerEffect` (l'`Array.includes` devenait quadratique sur un gros
   * composant). Le tableau reste la source de vérité (ordre sérialisé) ; ce Set
   * ne sert QU'au test d'appartenance. Reset partout où le tableau l'est. */
  mountOnlyEffectsSet: Set<string> = new Set()
  /** liaisons two-way vers un composant ENFANT (`<@x value=!{$y}>`),
   * root uniquement : le MÊME code que l'effect correspondant (`node._set(...)`),
   * mais rejoué SYNCHRONEMENT juste après sa définition (`init()`, avant que le
   * constructeur ne rende la main) — un enfant fraîchement créé peut recevoir
   * SON PROPRE connectedCallback avant celui du parent (ordre non garanti par le
   * moteur, constaté DOM natif ET happy-dom (`<@@color value=!{$panel} editable>`,
   * garde `µmount` "value requis")).
   * Poser la prop AVANT tout connectedCallback (donc avant TOUT rendu de
   * n'importe quel composant du sous-arbre) supprime la course, quel que soit
   * l'ordre réel des callbacks. */
  initialPropBinds: string[] = []
  /** Props livrées aux composants de la RACINE du gabarit (hors bloc) : jouées par connectedCallback à la fin de la reprise des props du
   * composant, avant que ses enfants n'entrent dans la page (`_mjs_kb`, compile.ts) — un enfant déjà chargé les a dès son `µawake` */
  kidBinds: string[] = []
  /** Vars qui pilotent les blocs structurels (`{if}`, `{for}`,
   * `{await}`, `{key}`). Si une mutation NE concerne PAS une de ces vars,
   * `_mjs_renderStruct` peut être skip au runtime (gain massif sur select1k :
   * `selected` ne pilote PAS l'iterable du for → skip _mjs_updFor × 1000).
   *
   * Si une var « globale » non-trackable mute (ex: `µ.state.X`), on ne sait
   * pas si elle pilote la struct → `_mjs_renderStruct` doit tourner par défaut.
   * Le runtime gère ça via un flag `_renderStructAlwaysRun`. */
  structVars: Set<string> = new Set()
  /** mise à jour fine : `{for}` de racine sur une variable nue (`$.v`) — la fermeture de ligne émise (`plain`) et, calculée à la
   * demande, sa forme gardée par les masques des champs que lit chaque liaison, avec la table champ → masque (`fine`, null : la
   * liste garde le chemin ordinaire). Le transpileur ne la demande que pour une variable dont un champ est écrit par un chemin
   * compilé (transpiler/index.ts, tableFine) */
  fineLists: FineList[] = []
  /** Vars qui posent une prop sur un composant enfant (`<@x p={$v}>`, `p=!{$v}`, `{...$o}`, à la racine ou dans une branche) : la prop
   * est de l'état de l'enfant, pas un attribut du DOM. Une boucle qui écrit une de ces vars la lui livre à chaque écriture, comme hors
   * boucle : une méthode de l'enfant appelée dans la boucle lit la valeur du tour. Émises dans `_mjs_renderStructVars` avec la valeur 2
   * (aucun bloc à redessiner), lue par la file des boucles (`_mjs_invalidate`, mjs_element.ts) ; une ligne de `{for}` passe déjà par
   * `structVars` */
  propVars: Set<string> = new Set()
  /** Noms que le TEMPLATE introduit lui-même : variable et index de chaque `{for}`,
   * nom d'un `{const}`, argument d'un `{then}`/`{catch}`. Sert à filtrer les vars du
   * `<script>` passées en `predeclared` au batch inline — elles DOIVENT y rester locales.
   * Deux raisons distinctes, même remède : la variable de boucle est réassignée en tête de
   * handler par le squelette de reconstruction (`item = __arr_0[__idx_0]`) ; le `{const}` et
   * l'argument d'un `{then}`, eux, n'existent PAS DU TOUT dans le corps du handler. Sans ce
   * filtre, un `<script>` portant un homonyme se ferait ÉCRASER à chaque clic — muet. */
  templateLocals: Set<string> = new Set()
  /** Pile des gardes de branche `{if}` actives — empilée/dépilée par
   * `compileIf` (branche root) autour du walk de CHAQUE branche. Entrées de
   * la forme `this._mjs_old?.ifN === i`. `registerEffect` enveloppe le code
   * enregistré avec ces gardes : la copie qui finit dans `_mjs_effectsAll`
   * (mount) ET dans `_mjs_effectsByVar` (dispatch ciblé sur mutation) ne
   * s'exécute plus que si la branche est RÉELLEMENT active — jusqu'ici seule
   * la copie de `_mjs_renderStruct` (branchExecBlock) portait la condition,
   * l'autre tournait NUE. `this._mjs_old.ifN` est déjà à jour au moment où ces
   * copies tirent : struct tourne TOUJOURS avant les effects (mount et
   * update, cf. invalidate-struct-before-effects.test.ts). */
  effectGuardStack: string[] = []
  /** codes enregistrés en effet pendant le walk d'une branche gardée : le `{if}` de racine
   * sait ainsi quelles mises à jour de sa branche ont déjà leur jumeau (monté, puis rejoué
   * à chaque changement de variable) et ne les calcule pas une seconde fois */
  effectTwins: Set<string> = new Set()
  usedAnimations: Set<string> = new Set()
  /** transitions hors bibliothèque écrites avec un réglage sans nom (`*nom(down)`) : la construction juge leur nom (inconnu, ou créé par µanim.create) */
  unnamedSettingAnimations: Set<string> = new Set()
  /** cf. TranspileOpts.deferUnnamedSettings, posé par transpile() pour tout l'appel : un réglage sans nom est relevé pour la construction ; sinon, refusé */
  deferUnnamedSettings = false
  transitionsProcessed: Set<string> = new Set()
  /** le composant pose un effet de l'appli (fichier *.effects.mjs) */
  usesProjectEffects = false
  /** cf. ResetOpts.instanceProps */
  instanceProps: Set<string> = new Set()
  /** cf. ResetOpts.devWarnings */
  devWarnings = false
  /** cf. ResetOpts.serverRendered */
  serverRendered = false
  /** cf. ResetOpts.derivedPrecise */
  derivedPrecise = false
  /** cf. ResetOpts.proxy : `proxy: false`, objets de l'état sans enveloppe */
  withoutProxy = false
  /** Refs DOM `@this=!{nom}` au top-level avec une variable NUE (sans `$`,
   * donc non réactive). Le compilateur AUTO-DÉCLARE ces variables (`let nom`)
   * en tête de `init` si le script ne les déclare pas — sinon `nom = node`
   * (binding) et `nom.getContext(…)` (script) référencent une var inexistante
   * → ReferenceError. Dédupliqué contre les vars déjà déclarées par le script. */
  refVars: Set<string> = new Set()
  /** Signal compile-time : le composant déclare-t-il AU MOINS un
   * `@transition/@in/@out/@intro/@outro/@attach/@this=!/@flip` ?
   * Si false, le destroy peut bypass le walk DFS et faire `node.remove()`
   * direct (gain replace1k / clear1k massif sur listes pures). */
  hasDestroyHooks: boolean = false
  /** Le composant porte un `{for}` dans un bloc de ligne (liste imbriquée) : le mode direct de sa réconciliation est coupé
   * (`_mjs_noDestroyHooks = false`, cf. compileFor) ; la pose initiale reste fusionnée dans le gabarit des lignes
   * qui livrent des props à un composant enfant, renvoyée après l'insertion pour les autres. */
  hasNestedFor: boolean = false
  /** Le gabarit porte une balise qui en remplace une autre (`<@element>`, repère `mjs-el` ; `<@module>`, repère `mjs-mod`) ou un `*marquee`, qui copie ses enfants : la
   * description d'une ligne à plus de quatre niveaux nomme les rangs profonds de ses balises (`ix`, cf. compileFor), que la balise neuve et
   * la copie reprennent (runtime/mjs_dynamic.ts, runtime/mjs_fx_marquee.ts). */
  idxCopied: boolean = false
  /** Best-effort, cf. ResetOpts.moduleName. */
  moduleName: string | undefined = undefined
  /** cf. ResetOpts.lint/colorsEnabled — reset à CHAQUE compile, jamais un état partagé. */
  lint: LintToggles | undefined = undefined
  colorsEnabled = false

  reset(opts: ResetOpts = {}): void {
    this.counter                  = 0
    this.events                   = {}
    this.eventBindCount           = {}
    this.eventsWithPrevent        = new Set()
    this.preventingNames          = opts.preventingNames ?? new Set()
    this.inlines                  = []
    this.inlineLocals             = []
    this.inlineLines              = []
    this.inlineSources            = []
    this.boundFields              = []
    this.awaitBlocks              = []
    this.inlineFaults             = []
    this.loopNotice               = []
    this.callbackNotice           = []
    this.handlerRefs              = []
    this.handlerScope             = opts.handlerScope ?? null
    this.handlerConsts            = opts.handlerConsts ?? []
    this.scriptLang               = opts.scriptLang
    this.analyzer                 = opts.analyzer ?? null
    this.externalVars             = opts.externalVars ?? []
    this.moduleName               = opts.moduleName
    this.lint                     = opts.lint
    this.colorsEnabled            = opts.colorsEnabled ?? false
    this.isPrePass                = false
    this.snippetRegistry          = []
    this.hasFlip                  = false
    this.offscreen                = new Set()
    this.sizes                    = new Set()
    this.hasDynamicSlots          = false
    this.effectsByVar             = new Map()
    this.effectsSeen              = new WeakMap()
    this.mountOnlyEffects         = []
    this.mountOnlyEffectsSet      = new Set()
    this.initialPropBinds         = []
    this.kidBinds                 = []
    this.structVars               = new Set()
    this.fineLists                = []
    this.propVars                 = new Set()
    this.templateLocals           = new Set()
    this.effectGuardStack         = []
    this.effectTwins              = new Set()
    this.usedAnimations           = new Set()
    this.unnamedSettingAnimations = new Set()
    this.transitionsProcessed     = new Set()
    this.usesProjectEffects       = false
    this.instanceProps            = new Set(opts.instanceProps ?? [])
    this.devWarnings              = opts.devWarnings === true
    this.derivedPrecise           = opts.derivedPrecise === true
    this.serverRendered           = opts.serverRendered === true
    this.withoutProxy             = opts.proxy === false
    this.refVars                  = new Set()
    this.hasDestroyHooks          = false
    this.hasNestedFor             = false
    this.idxCopied                = false
  }

  genId(prefix: string): string {
    this.counter += 1
    return `${prefix}${this.counter}`
  }

  /** Récupère la closure transitive des state vars dont dépend une expression.
   * Utilise le cache `batchVarsCache` de l'analyzer (rempli durant la pre-pass).
   * Retourne [] si l'expression ne dépend d'aucune state var (constante pure).
   * `isRawText` : `expr` est du texte d'attribut BRUT (le raccourci `$var` nu hors
   * accolades, ex. `href="#$ancre"`), jamais de la vraie expression Civet/JS — un `#`/une
   * apostrophe y est un caractère LITTÉRAL, pas un commentaire/délimiteur de chaîne, donc
   * PAS masqué. Par défaut false (vraie expression de code : `{if}`/`{for}`/`!{...}`/
   * `{...}`) : un `$var` mentionné dans un commentaire Civet `#…` ou une chaîne littérale
   * ('texte #$exemple') y est neutralisé (maskNonCode) avant extraction — sinon fausse
   * dépendance silencieuse (effet réabonné à une var jamais lue). */
  // `attach` : l'expression est celle d'une attache, qui suit ses méthodes et ses fonctions du <script> comme des méthodes (cf. Analyzer.getEffectVars)
  // `fnWrites` : ce qu'une fonction de l'expression écrit par un `=` simple n'est pas une lecture (attache, prop d'un composant, `:emit`,
  // `{const}`, cf. Analyzer.getEffectVars)
  getEffectVars(expr: string | null | undefined, isRawText = false, attach = false, fnWrites = attach): string[] {
    const raw = (expr ?? '').toString().trim()
    if (raw === '') return []
    // même conversion Coffee `"...#{X}..."` →
    // gabarit `` `...${X}...` `` que cleanJsExpr (generator/utils.ts) : sans elle, un `$x`
    // textuellement présent DANS une interpolation `#{}` reste un caractère INERTE d'un
    // Literal JS pour `acorn` (jamais un vrai nœud `$.x`) — la tentative « whole » plus bas
    // PARSE quand même (une chaîne contenant `#{$.x}` est un JS parfaitement valide), donc
    // `analyzeSnippetOrNull` rend `[]` (pas `null`) : le repli Civet (plus bas) n'est JAMAIS
    // tenté, la dépendance est perdue EN SILENCE. `raw` (non converti) reste la référence
    // pour les messages d'erreur/le repli Civet (cleanJsExpr fait sa propre conversion,
    // idempotente sur un texte déjà converti).
    const str = convertCoffeeInterpolations(raw, undefined, true)

    let codeToAnalyze: string
    // les expressions que le tableau `codeToAnalyze` énumère, telles qu'écrites : le code qu'elles émettent est celui qu'on analyse
    // quand le texte n'est pas du JavaScript
    let pieces: string[]
    // ce que lit le repli Civet, et le texte où chercher une plage (`[1..$n]`) : l'expression entière pour du
    // code ; pour un texte d'attribut (`isRawText`), son code seul — l'intérieur des accolades —, jamais le
    // texte autour (les `..` d'un « $min..$max » n'y font pas une plage, l'apostrophe de « l'exemple » n'y
    // ouvre pas une chaîne)
    let sourceCivet  = raw
    let codeForRange = str
    const pureMatch  = str.match(/^!?\{(.+)\}$/)
    // GARDE (tooltip breadcrumb doc/tuto figé après nav client,
    // seul F5 rafraîchit) — un template MULTI-BLOCS type "{$a} — {$b}" matche AUSSI
    // cette regex (gourmande : du PREMIER `{` au DERNIER `}`), produisant un
    // `codeToAnalyze` invalide (accolades internes non refermées dans le tableau,
    // ex. `[$a} — {$b]`) → acorn.parse échoue plus bas → catch silencieux →
    // deps = [] → effet classé mountOnly à tort, JAMAIS re-déclenché. Le chemin
    // `else if` juste en dessous gère DÉJÀ correctement le cas multi-blocs (scan
    // équilibré) — n'emprunter ce fast-path que si la chaîne est un bloc UNIQUE
    // sans ambiguïté (exactement un `{` et un `}` dans toute la chaîne) ; sinon
    // repli sur le scan équilibré, qui gère aussi bien les accolades imbriquées
    // (`{foo({a:1})}`) que les blocs multiples.
    const isUnambiguousSingleBlock = pureMatch
      && (str.match(/\{/g) ?? []).length === 1
      && (str.match(/\}/g) ?? []).length === 1
    if (isUnambiguousSingleBlock) {
      codeToAnalyze = `[${pureMatch![1]}]`
      pieces        = [pureMatch![1]]
      if (isRawText) {
        sourceCivet   = pureMatch![1]
        codeForRange = pureMatch![1]
      }
    } else if (str.includes('{')) {
      // AVANT de décomposer en blocs
      // `{...}` séparés (pensé pour un TEMPLATE mixte `"préfixe {$a} suffixe
      // {$b}"`, où chaque `{...}` est syntaxiquement autonome une fois isolé),
      // on tente d'abord l'expression ENTIÈRE comme UN SEUL bloc cohérent.
      // Cas manqué par la décomposition : `fmt($price, {currency:'EUR'})` — un
      // OBJET LITTÉRAL en argument d'appel, pas un marqueur de template. La
      // décomposition en extrayait `{currency:'EUR'}` comme bloc À PART,
      // donnant `[currency:'EUR', $price]` — INVALIDE en JS (un « label »
      // ne peut pas être élément de tableau) → `acorn.parse` échoue →
      // `analyzeSnippet` retourne `[]` (catch silencieux) → `$price` jamais
      // détecté comme dépendance → effet classé "mountOnly" à tort (ne se
      // re-déclenche JAMAIS quand `$price` mute). Un objet/tableau littéral
      // AU NIVEAU RACINE d'une interpolation vivait ce bug ; À L'INTÉRIEUR
      // d'un `{for}` c'était masqué (le corps de boucle re-tourne
      // structurellement de toute façon).
      // un test de forme, JavaScript seul (javaScriptShape) : Civet lirait presque tout en une expression
      const whole = javaScriptShape(tokenize(`[${str}]`, { externalVars: this.externalVars })) ? `[${str}]` : null

      if (whole !== null) {
        codeToAnalyze = whole
        pieces        = [str]
      } else {
        // Scan ÉQUILIBRÉ (accolades imbriquées + quotes) : l'ancienne regex
        // `{[^}]+}` s'arrêtait au PREMIER `}` — un effet `doX({k: $b})` perdait
        // `$b` de ses deps → classé mountOnly à tort (updates manqués, muets).
        const blocks: string[] = []
        let leftover = ''
        let ci = 0
        const cn = str.length
        while (ci < cn) {
          if (str[ci] === '{') {
            let depth = 1
            let cj = ci + 1
            let inStr: string | null = null
            while (cj < cn && depth > 0) {
              const c = str[cj]
              if (inStr) {
                if (c === '\\') cj++
                else if (c === inStr) inStr = null
              } else if (c === '"' || c === "'" || c === '`') inStr = c
              else if (c === '{') depth++
              else if (c === '}') depth--
              cj++
            }
            if (depth === 0) {
              // réactivité `µt` sans parenthèses —
              // ce bloc a DEUX lectures possibles : marqueur de template (`{$a}` →
              // expression NUE `$a`, comportement historique ci-dessous) ou OBJET
              // LITTÉRAL (`{ x: $v }`, argument d'un appel Civet SANS parenthèses qui
              // a fait échouer la tentative « whole » ci-dessus — `µt 'clé', { x: $v }`
              // n'est compris QUE par une vraie compilation Civet, jamais par l'acorn
              // nu utilisé ici). La lecture NUE, ici, PERDAIT les accolades : `x: $v`
              // (LABEL, invalide comme élément de tableau) → `acorn.parse` échouait →
              // `analyzeSnippet` rendait `[]` (catch silencieux) → `$v` jamais détecté
              // comme dépendance, effet classé "mountOnly" à tort — SEULEMENT quand ce
              // bloc suit un appel sans parenthèses (avec parenthèses, la tentative
              // « whole » réussit déjà plus haut, cette décomposition n'est jamais
              // atteinte). Tranché par ESSAI RÉEL (acorn), pas par heuristique de
              // forme : si la lecture nue ne parse pas comme élément de tableau, on
              // retente EN GARDANT les accolades ; objet littéral valide → gardées.
              const interior = str.slice(ci + 1, cj - 1)
              if (canParseAsArrayElement(interior, this.externalVars)) {
                blocks.push(interior)
              } else {
                const fullBraced = str.slice(ci, cj)
                blocks.push(canParseAsArrayElement(fullBraced, this.externalVars) ? fullBraced : interior)
              }
            } else {
              blocks.push(str.slice(ci + 1, cj))
            }
            ci = cj
          } else {
            leftover += str[ci]
            ci++
          }
        }
        // `leftover` peut être du texte d'attribut PUR (sucre `$var` nu, `isRawText`) ou un
        // reste de CODE Civet (préfixe d'un appel sans parenthèses, ex. `µt 'clé', { … }` →
        // leftover = `µt 'clé', `) : dans ce 2e cas, un `$var` DANS la chaîne `'clé'` devient
        // une fausse dépendance si on scanne le texte brut — masqué (maskNonCode) sauf en mode texte.
        const matches = isRawText ? leftover.match(SHORTCUT_TEXT_RE) : maskNonCode(leftover).match(/(?<![\w.\$])\$[a-zA-Z0-9_$]+/g)
        if (matches) blocks.push(...matches)
        codeToAnalyze = `[${blocks.join(', ')}]`
        pieces        = blocks
        if (isRawText) {
          sourceCivet   = `[${blocks.join(', ')}]`
          codeForRange = blocks.join('\n')
        }
      }
    } else if (isRawText) {
      // texte d'attribut sans accolades : seul le raccourci `$var` y lit quelque chose, tout le reste est du
      // texte — un `#`, une apostrophe, les `..` d'un « $min..$max », les `...` d'un « Chargement...$n »
      pieces        = str.match(SHORTCUT_TEXT_RE) ?? []
      codeToAnalyze = `[${pieces.join(', ')}]`
      codeForRange  = ''
    } else {
      // un `#` HORS chaîne ouvre un commentaire (`$x > 0 # note sur $y`) : seul le code qui le précède
      // compte, par le chemin commun. Un `#` DANS une chaîne (couleur `'#333'`, texte `' #'`) n'en est pas
      // un : l'ancien repli, déclenché par tout `#`, ne gardait que les `$x` écrits en toutes lettres et
      // perdait les lectures d'une méthode (`@fmt($n)`), de `µlang`, d'un contexte
      const commentStart = hashCommentStart(str)
      pieces             = [commentStart === -1 ? str : str.slice(0, commentStart)]
      codeToAnalyze      = `[${pieces[0]}]`
    }

    // `tokenize` seul ne couvre que les sigils ($x → $.x). Pour que `acorn.parse`
    // ne plante pas silencieusement sur les snippets Coffee/Civet (`or`, `and`,
    // `not`, `is`...) — auquel cas analyzeSnippet retourne `[]` et l'effect
    // finit en `mountOnly` au lieu d'être re-fired sur mutation de sa dep —
    // un texte qui n'est pas du JavaScript est lu sur le code que ses morceaux émettent (dependenciesJs) : une dépendance y est
    // une lecture du code exécuté
    const tokenise      = tokenize(codeToAnalyze, { externalVars: this.externalVars })
    const cleanCode     = dependenciesJs(tokenise, pieces, this.externalVars, this.moduleName) ?? tokenise
    let cleanCodeForAst = cleanCode.replace(/===/g, '==').replace(/!==/g, '!=')

    // REPLI CIVET — un morceau qui ne se compile pas seul (dependenciesJs,
    // ligne au-dessus, rend null) laisse le texte du lexeur, que acorn peut refuser
    // alors que l'expression ENTIÈRE, elle, compile très bien (cleanJsExpr passe par le
    // VRAI compilateur Civet, generator/utils.ts). Sans repli, `analyzeSnippetOrNull`
    // rendait `null` avalé en `[]` par `analyzeSnippet` (avant ce correctif) —
    // dépendance perdue en SILENCE, effet classé « mountOnly » à tort. Ici, sur
    // ÉCHEC SEULEMENT (perf — la compilation Civet reste la branche rare, jamais
    // sur le chemin déjà vert) : on recompile `str` (l'expression BRUTE, pas
    // `codeToAnalyze` déjà mutilé par l'heuristique JS ci-dessus) via le MÊME
    // pipeline que l'émission — même normalisation `isnt`, même `coffeeEq`, même
    // cache (civetExprCache, utils.ts) — puis on retente le parse sur son
    // résultat. Si ÇA échoue aussi, l'expression est réellement incompilable :
    // le candidat d'origine est gardé tel quel (comportement identique à avant
    // ce correctif, `[]` in fine) et on avertit — une fois, au real pass — si un
    // `$xxx` textuel laisse deviner une dépendance qu'on ne pourra jamais suivre.
    // une plage de Civet (`[1..$n]`) PARSE aussi en JS — `1..$` : le nombre `1.`, puis une
    // propriété —, sans aucune dépendance : elle passe d'office par le vrai Civet
    const range = /(?<!\.)\.\.(?!\.)/.test(maskNonCode(codeForRange))
    if (range || analyzeSnippetOrNull(cleanCodeForAst) === null) {
      let civetOk = false
      // expression réellement incompilable (même par le vrai Civet) : null, repli conservé tel quel, cf. avertissement plus bas
      const civetCandidate = emittedDepCode([sourceCivet], this.externalVars, this.moduleName)
      if (civetCandidate !== null && analyzeSnippetOrNull(civetCandidate) !== null) {
        cleanCodeForAst = civetCandidate
        civetOk = true
      }
      if (!civetOk && !this.isPrePass && /\$[A-Za-z_]\w*/.test(raw)) {
        const moduleHint = this.moduleName ? t('generator.hint-in-module', { moduleName: this.moduleName }) : ''
        const line = typedLine('reactivity', t('generator.deps-not-analyzable', { expr: raw, moduleHint }), this.lint)
        if (line !== null) printDiagnostic(line, this.colorsEnabled)
      }
    }

    if (this.isPrePass) {
      this.snippetRegistry.push(cleanCodeForAst)
      return []
    }

    // noms que le gabarit met en portée ici (`{for}`, `{const}`, branche) : une fonction du `<script>` homonyme n'est pas celle
    // qu'appelle l'expression (Analyzer.getEffectVars)
    const masks = templateLocalsInScope()
    // une expression qui appelle un nom du `<script>` que la construction ne sait pas lire (valeur rendue par un appel, fonction
    // affectée deux fois au premier niveau) ne suit pas ce qu'il lit : dit une fois par expression et par nom, comme une dépendance non analysable
    for (const name of this.analyzer?.unreadableFunctions?.(cleanCodeForAst, masks) ?? []) {
      if (this.toldUnreadableFunctions.has(`${raw}\u0000${name}`)) continue
      this.toldUnreadableFunctions.add(`${raw}\u0000${name}`)
      const moduleHint = this.moduleName ? t('generator.hint-in-module', { moduleName: this.moduleName }) : ''
      const line = typedLine('reactivity', t('generator.script-function-unreadable', { expr: raw, name: name, moduleHint }), this.lint)
      if (line !== null) printDiagnostic(line, this.colorsEnabled)
    }
    return this.analyzer?.getEffectVars?.(cleanCodeForAst, masks, attach, fnWrites) ?? []
  }

  /** Enregistre un code d'update pour chaque var de la liste `vars`.
   * Utilisé par le generator + attributes pour le dispatch direct V2.
   * Si `vars` est vide, le code n'est associé à aucune var → il ne sera
   * exécuté qu'au mount initial (via `_mjs_effectsAll`).
   *
   * BUG : `code` est enregistré ICI tel
   * quel, alors que la MÊME expression, capturée par `compileIf` dans
   * `ctx.updates`, finit par ailleurs GARDÉE par la condition de branche
   * (`_mjs_renderStruct`/branchExecBlock). Sans `effectGuardStack`, ce 2e
   * enregistrement (celui-ci) était NU : `{if @x?.y} … {@x.y.z} … {end}`
   * enregistrait `this._mjs_updText('t', x.y.z)` SANS garde → exécuté par
   * `_mjs_effectsAll` au montage (et par le dispatch ciblé `_mjs_effectsByVar` sur
   * mutation ultérieure) même quand `x` est `null`, malgré le `?.` de la
   * condition qui protège pourtant `_mjs_renderStruct`. Fix : enveloppe `code`
   * avec la même garde que le bloc AVANT de le stocker — les deux copies
   * (celle de struct, celle-ci) partagent désormais la même condition.
   *
   * `unguarded` : effet qui tient un SOUVENIR à jour et ne lit que l'état (effets filtrés d'un
   * `{for}`, `@class{$x is item.key}` & co : la valeur précédente de `$x`, pour savoir quelle ligne
   * éteindre). Gardé par la branche, il s'arrêtait pendant qu'elle était cachée et son souvenir
   * restait en retard : à la réapparition, la mauvaise ligne était éteinte. */
  registerEffect(code: string, vars: string[], opts: { unguarded?: boolean } = {}): void {
    if (this.effectGuardStack.length > 0 && !opts.unguarded) this.effectTwins.add(code)
    const guarded = this.effectGuardStack.length === 0 || opts.unguarded
      ? code
      : this.effectGuardStack.reduceRight((acc, g) => `if (${g}) { ${acc} }`, code)
    if (vars.length === 0) {
      // Aucune var réactive → effect "mount only" (rendu une fois à l'init).
      // dédup via Set (l'ancien `Array.includes` était quadratique).
      if (!this.mountOnlyEffectsSet.has(guarded)) { this.mountOnlyEffectsSet.add(guarded); this.mountOnlyEffects.push(guarded) }
      return
    }
    for (const v of vars) {
      let list = this.effectsByVar.get(v)
      if (!list) { list = []; this.effectsByVar.set(v, list) }
      let seen = this.effectsSeen.get(list)
      if (!seen) { seen = new Set(list); this.effectsSeen.set(list, seen) }
      if (!seen.has(guarded)) { seen.add(guarded); list.push(guarded) }
    }
  }
}

// AsyncLocalStorage qui isole le `CompilerState` par flux async. Le bundler
// fait `withState(() => compileMjs(file))` par fichier — tous les `await`
// dedans propagent leur store automatiquement.
const stateStorage = new AsyncLocalStorage<CompilerState>()

// Singleton de repli quand aucun `withState` n'est actif (mode séquentiel
// historique, tests directs sans wrapper, etc.).
const fallbackState = new CompilerState()

/**
 * Exécute `fn` avec un `CompilerState` isolé. Tout code transitivement appelé
 * (sync ou async) verra `state.X` rediriger vers cette instance.
 *
 * Permet `Promise.all([withState(() => f1()), withState(() => f2())])` avec
 * zéro contamination entre les flux concurrents.
 */
export function withState<T>(fn: () => T | Promise<T>): T | Promise<T> {
  return stateStorage.run(new CompilerState(), fn)
}

/** Récupère l'instance courante (store async ou fallback singleton). */
function currentState(): CompilerState {
  return stateStorage.getStore() ?? fallbackState
}

/**
 * `state` : Proxy backward-compatible. Tous les sites historiques qui font
 * `state.counter`, `state.events.X`, `state.inlines.push(...)` continuent à
 * fonctionner. La lecture/écriture est redirigée vers le store courant.
 */
export const state: CompilerState = new Proxy(fallbackState, {
  get(_target, prop) {
    return (currentState() as any)[prop]
  },
  set(_target, prop, value) {
    ;(currentState() as any)[prop] = value
    return true
  },
  has(_target, prop) {
    return prop in currentState()
  },
}) as CompilerState

// Helpers libres backward-compatibles — délèguent au store courant.
export function reset(opts: ResetOpts = {}): void {
  currentState().reset(opts)
}

export function genId(prefix: string): string {
  return currentState().genId(prefix)
}

/** Récupère la closure des state vars dont dépend une expression (V2). */
export function getEffectVars(expr: string | null | undefined, isRawText = false, attach = false, fnWrites = attach): string[] {
  return currentState().getEffectVars(expr, isRawText, attach, fnWrites)
}

/** Enregistre un code dans le dispatch direct (V2). */
export function registerEffect(code: string, vars: string[], opts: { unguarded?: boolean } = {}): void {
  currentState().registerEffect(code, vars, opts)
}

// dedent : utilitaire sans état (laissé hors classe).
export function dedent(str: string | null | undefined): string {
  if (str == null) return ''
  const lines = str.split('\n')
  const margins = lines
    .filter((l) => l.trim() !== '')
    .map((l) => {
      const m = l.match(/[^\s]/)
      return m ? m.index! : null
    })
    .filter((m): m is number => m !== null)
  const margin = margins.length > 0 ? Math.min(...margins) : 0
  return lines.map((l) => (l.length > margin ? l.slice(margin) : '')).join('\n')
}

// début d'un commentaire `#` hors chaîne (`$x > 0 # note`), ou -1 ; `#{` (interpolation) et `#nom` (champ
// privé, symbole) n'en ouvrent pas
function hashCommentStart(s: string): number {
  let quote: string | null = null
  for (let k = 0; k < s.length; k++) {
    const c = s[k]
    if (quote) {
      if (c === '\\') k++
      else if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'" || c === '`') quote = c
    else if (c === '#' && !/[a-zA-Z_{]/.test(s[k + 1] ?? '')) return k
  }
  return -1
}
