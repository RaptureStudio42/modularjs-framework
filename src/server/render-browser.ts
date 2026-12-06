// server/render-browser — MOTEUR NAVIGATEUR du rendu serveur (Option A : vrai
// Chromium, via Playwright).
//
// Complète renderToString.ts (moteur happy-dom, DOM simulé) par un SECOND moteur,
// à fidélité maximale : un VRAI Chromium charge le bundle compilé exactement comme
// le ferait un visiteur (mêmes fichiers, mêmes imports ES natifs, AUCUNE des
// transformations SSR-only de renderToString.ts — stripEsm/ssrScopeFile/topoSort
// n'existent QUE parce que happy-dom n'a pas de chargeur de modules ; un vrai
// navigateur en a un, natif, donc on sert le bundle TEL QUEL). Conséquence directe
// et VOULUE : `µmount`/`µawake` s'exécutent pour de vrai (contrairement au SSR
// happy-dom, où `µ._isServer=true` les court-circuite) — c'est tout le point de ce
// moteur. Corollaire à connaître : un composant dont `@mount` fait un vrai fetch()/
// ouvre un vrai WebSocket le fera aussi pendant CE rendu (prérendu ou par requête) —
// comportement attendu d'un « vrai client », pas une fuite à colmater ici.
//
// AMORÇAGE — `page.route` sur une origine FACTICE (`http://mjs-render.invalid`,
// TLD réservé RFC 2606 : ne résout jamais en DNS réel) qui sert les fichiers de
// `outputDir` tels qu'un serveur de prod le ferait, PLUTÔT que `page.setContent` +
// bundle inliné. Deux raisons :
//   1. Le bundle compilé référence ses propres imports par URL PUBLIQUE
//      (`${urlPrefix}/xxx-<hash>.js`, cf. Bundler.writeHashed) — les servir tels
//      quels évite toute réécriture d'import (ce que stripEsm/ssrScopeFile doivent
//      faire pour happy-dom) : zéro transformation, fidélité totale.
//   2. Sondé empiriquement : `page.setContent()` sur une
//      page qui n'a JAMAIS navigué ne déclenche pas de façon fiable les scripts
//      `addInitScript` — nécessaires ici pour forcer les Shadow DOM 'open' (cf.
//      plus bas). Une VRAIE navigation (`page.goto`), même vers une origine
//      interceptée, les déclenche systématiquement.
//
// SHADOW DOM — mjs_element.ts attache TOUJOURS le Shadow DOM en mode 'closed'
// (encapsulation cliente voulue, cf. son commentaire). Mais `getHTML()` (cf. plus
// bas) reflète le mode RÉEL du shadow au moment de l'appel — un DSD
// `shadowrootmode="closed"` est EXACTEMENT la forme que mjs_element.ts ne sait PAS
// adopter côté client (`.shadowRoot` renvoie toujours `null` en mode closed, même
// pour un shadow posé par le parseur) → hydratation cassée (cf. l'avertissement
// jumeau dans renderToString.ts). On applique donc le correctif déjà connu
// pour l'inspection d'un shadow closed : un `addInitScript` patche `Element.prototype.
// attachShadow` pour forcer `mode:'open'` AVANT que le bundle ne s'exécute — le
// shadow réellement attaché est donc 'open', et `getHTML()` émet alors
// `shadowrootmode="open"` NATIVEMENT, sans le moindre post-traitement de chaîne.
// Sans incidence fonctionnelle : MJS n'utilise JAMAIS `.shadowRoot` en interne
// (toujours sa propre référence `_shadow`) — 'closed' n'est qu'un choix
// d'encapsulation vis-à-vis d'un script TIERS, jamais une nécessité de son propre
// fonctionnement.
//
// SÉRIALISATION — `Element.prototype.getHTML({serializableShadowRoots,
// shadowRoots})` : sondé empiriquement disponible (Chromium bundlé par Playwright
// 1.59 — repli documenté si absent un jour : sérialiseur
// récursif manuel, cf. `mjsSsrPrepareAndSerialize` qui reste le point d'entrée
// unique à remplacer). Comme `serializeShadow` de renderToString.ts, qui recompose à
// la main le gabarit de chaque descendant (`el._shadow.innerHTML` ne traverse jamais
// l'ombre d'un descendant), `getHTML()` avec la liste EXPLICITE des shadow roots
// collectés (récursivement, même parcours que `collectAwaitStates`) sérialise l'arbre
// ENTIER, mais en un seul appel — sous-
// composants imbriqués inclus, avec leurs PROPRES gabarits `<template
// shadowrootmode>`. Amélioration NATURELLE (pas un hack) : c'est ce qu'un vrai
// navigateur sait faire nativement. `adoptedStyleSheets` reste hors du périmètre de
// `getHTML()` (comme de `innerHTML`) : le CSS scopé de CHAQUE composant rencontré
// est inliné comme un VRAI nœud `<style>` (1er enfant de son shadow) avant l'appel
// — capturé alors naturellement, à tous les niveaux. Même principe pour les champs de
// formulaire : un champ lié à une variable reçoit son état par PROPRIÉTÉ (`value`,
// `checked`, `selected`), invisible à `getHTML()` qui ne lit que les attributs — le parcours
// d'avant sérialisation recopie donc l'état courant de chaque champ dans ses attributs
// (`reflectFieldState`, partagée avec le moteur happy-dom, jamais pour un mot de passe).
//
// POOL — un navigateur Chromium (processus) coûte cher à lancer (~200-500ms) ; une
// PAGE beaucoup moins. `browserPool.size` emplacements (contexte + page) sont donc
// réutilisés (checkout/release façon pool de connexions) plutôt que recréés à
// chaque rendu ; chacun sur son PROPRE BrowserContext (isolation cookies/storage
// entre deux rendus qui partagent l'emplacement). Une re-NAVIGATION (pas une
// recréation) suffit à repartir d'un état JS vierge (nouveau Realm) entre deux
// rendus du MÊME emplacement — c'est elle qui fait le gros du travail d'isolation ;
// ce qui SURVIT à une navigation (même origine) est effacé en plus : après chaque rendu,
// tout le stockage de l'origine (IndexedDB, Cache Storage, service workers, localStorage,
// cookies, cf. `resetSlot`), et `window.name` à chaque nouvelle page. `keepAlive:false` désactive la réutilisation du
// PROCESSUS navigateur lui-même (fermé + relancé à chaque rendu — coûteux, isolation
// maximale). `maxAgeMs` recycle un emplacement trop ancien (hygiène mémoire sur un
// serveur longue durée).

import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { resolve, join, extname, basename } from 'node:path'
import { createRequire } from 'node:module'
import type { MjsConfig, RenderEngine, RenderBrowserPoolConfig } from '../bundler/config.js'
import { resolveBundlerOpts } from '../bundler/config.js'
import { Bundler } from '../bundler/index.js'
import { ssrCoreOf, collectAwaitStates, hasPendingAwait, settleRender, reflectFieldState, noteLightPage, lightPageFirst, type RenderOptions, type RenderResult } from './renderToString.js'
import { isServableFile, MIME } from './render-server.js'
import { writeRenderSheet, sheetsToBind, withoutImports } from './render-outputs.js'
import { rootProps } from './root-props.js'
import { openRenderCompileDir, reusableCompile, type RenderCompiled } from './render-compile-dir.js'
import { t, type MsgKey } from '../messages/index.js'
// (SSRF) — même défense en profondeur que renderToString.ts
// (cf. son commentaire d'import) : un `forwardedUrl` pointant vers une cible
// réseau interne ne doit JAMAIS armer le proxy `routeHandler`, même passé
// DIRECTEMENT à `renderPage` (API publique) sans passer par
// `computeForwardedOrigin`. Cf. forward-origin.ts pour le détail des plages.
import { isBlockedForwardTarget } from './forward-origin.js'
import { buildSeedRoot } from './i18n-seed-root.js'

// Alias LOCAUX — jamais `import type … from 'playwright'` : même en ABSENCE du
// paquet (npm i -D playwright non lancé), ce fichier doit rester typable
// (tsc --noEmit) — importer SES types casserait exactement la dégradation
// gracieuse que ce fichier construit plus bas (résolution paresseuse).
type PwBrowser = any
type PwBrowserContext = any
type PwPage = any

// ============================================================================
// 1. RÉSOLUTION PARESSEUSE DE PLAYWRIGHT
// ============================================================================
// JAMAIS d'import top-level dur : un projet 100% happy-dom ne doit jamais être
// contraint d'avoir Playwright résolvable. Mémoïsée (la résolution d'un module ne
// change pas en cours de process) — un seul essai réel, quel que soit le nombre
// d'appelants (resolveEngine ET createBrowserRenderer partagent ce cache).
let cachedPlaywright: Promise<any | null> | null = null

/**
 * Résout le module `playwright`, ou `null` si absent/non installé. Deux essais :
 * `import()` dynamique standard (résout depuis CE fichier — suffisant ici,
 * `playwright` est une devDependency du framework lui-même, présente dans SON
 * propre node_modules, retrouvée par la remontée standard de résolution ESM quel
 * que soit le cwd de l'appelant), puis repli `createRequire` scopé sur ce même
 * fichier — motif identique à un script qui vit HORS de l'arbre du framework et en
 * a besoin pour se résoudre, gardé ici en ceinture-bretelles pour des
 * résolutions ESM plus exotiques (pnpm strict,
 * symlinks…). Ne lève JAMAIS : une absence réelle se traduit par `null`, à charge
 * de l'appelant de décider (erreur franche si le moteur browser a été
 * explicitement demandé, repli silencieux vers happy-dom sinon — cf. `resolveEngine`).
 */
export async function resolveBrowserEngine(): Promise<any | null> {
  if (!cachedPlaywright) {
    cachedPlaywright = (async () => {
      try {
        return await import('playwright')
      } catch {
        try {
          return createRequire(import.meta.url)('playwright')
        } catch {
          return null
        }
      }
    })()
  }
  return cachedPlaywright
}

// ============================================================================
// 2. RÉSOLUTION DU MOTEUR — priorité route > config > défaut
// ============================================================================
// Avertissement UNE fois par process (jamais par page/route) : un `mjs dev` qui
// recompile en boucle sans Playwright installé ne doit pas spammer la console à
// chaque sauvegarde. Même motif que `warnedFiles` (languages/coffee.ts).
let warnedPrerenderFallback = false

export interface ResolveEngineOptions {
  /** Sonde injectable (tests) : remplace `resolveBrowserEngine()` par un stub — le
   *  test de résolution pure tourne alors sans Playwright ni navigateur réel. */
  probeBrowserAvailable?: () => Promise<boolean>
  /** Émetteur du message informatif de repli (défaut `console.log`, injectable
   *  pour les tests — jamais de log parasite dans une suite verte). */
  log?: (msg: string) => void
}

/**
 * Résout le moteur de rendu effectif pour un AXE (`prerender` au build/dev-
 * recompile, `request` au serveur par requête) : priorité `route.engine` >
 * `render.engine[kind]` (config globale) > défaut. Défauts DÉCIDÉS : `request` →
 * toujours `'happy-dom'` (jamais de navigateur en défaut IMPLICITE par requête —
 * trop coûteux à lancer à la volée sans configuration explicite de l'auteur du
 * projet) ; `prerender` → `'browser'` SI Playwright est résolvable, sinon repli
 * `'happy-dom'` (avec message informatif, une fois par process).
 *
 * `route` n'a besoin que du champ `engine` (accepte aussi bien un `RenderRoute`
 * qu'un `ResolvedPage` — les deux le portent, cf. render-routes.ts) : couplage
 * minimal, structurel plutôt que nominal.
 */
export async function resolveEngine(
  kind: 'prerender' | 'request',
  config: MjsConfig,
  route?: { engine?: RenderEngine },
  opts: ResolveEngineOptions = {},
): Promise<RenderEngine> {
  if (route?.engine) return route.engine
  const configured = config.render?.engine?.[kind]
  if (configured) return configured
  if (kind === 'request') return 'happy-dom'
  const probe = opts.probeBrowserAvailable ?? (async () => (await resolveBrowserEngine()) !== null)
  if (await probe()) return 'browser'
  if (!warnedPrerenderFallback) {
    warnedPrerenderFallback = true
    const log = opts.log ?? ((msg: string) => console.log(msg))
    log(t('server.browser-prerender-happydom-fallback'))
  }
  return 'happy-dom'
}

// ============================================================================
// 3. FONCTIONS PAGE-SIDE (exécutées DANS le navigateur, jamais ici)
// ============================================================================
// Écrites comme de VRAIES fonctions TS (typées `any` — aucune API Node dedans),
// injectées plus bas via `.toString()` dans la page réelle. Volontaire : écrire du
// JS-dans-une-chaîne-TS imposerait un double niveau d'échappement (regex/quotes
// dans une template string) fragile et illisible ; `.toString()` sur une VRAIE
// fonction reproduit son code source fidèlement, sans le moindre échappement manuel.

// Neutralise `</style` dans un CSS scopé avant de l'inliner (round-trip sûr : `\/`
// est un échappement CSS VALIDE, round-trip exact, aucun changement de valeur
// calculée) — même parade que renderToString.ts (m5), nécessaire ici aussi car le
// résultat repasse par une sérialisation `getHTML()` qui, comme `innerHTML`, ne
// ré-échappe pas le contenu d'un élément `<style>` (élément « raw text »).
function mjsSsrSafeCss(css: any): string {
  return String(css).replace(/<\/(style)/gi, '<\\/$1')
}

// Feuille scopée et mode light d'un composant monté, lus par l'accès à nom LONG que le runtime
// expose (`µ._ssrInfo`, runtime/mjs_element.ts — ici `window.__mjsCore`, cf. `bootHtml`). Les
// propriétés internes `_mjs_*` portent un nom RACCOURCI dès que le bundle est minifié (production,
// esbuild mangleProps) : cette page charge le bundle TEL QUEL, les nommer depuis ce code injecté ne
// rendrait rien — le `<style>` du `<template shadowrootmode>` comme le mode light partiraient en
// silence. `baseCss` est rendu BRUT (le trim appartient à chaque point d'usage).
// `layoutCss`/`layoutUrl` : le variant appliqué (`layout="x"` d'un `<style name="x">`, cf. runtime/mjs_layout_variant.ts), vide sans
// variant ; il suit la feuille propre, et la balise en ligne porte son adresse (`mjs-layout`), relue par le runtime avant la reprise
function mjsSsrInfo(el: any): { baseCss: string; sheets: string[]; isLight: boolean; nodes: any; layoutCss: string; layoutUrl: string } {
  const info = (window as any).__mjsCore._ssrInfo(el)
  return { baseCss: info.baseCss == null ? '' : String(info.baseCss), sheets: Array.isArray(info.sheets) ? info.sheets : [], isLight: info.isLight === true, nodes: info.nodes, layoutCss: typeof info.layoutCss === 'string' ? info.layoutCss : '', layoutUrl: typeof info.layoutUrl === 'string' ? info.layoutUrl : '' }
}

// Feuilles partagées d'une racine d'ombre (remise à zéro, thème, héritées d'une vue, déclarées par
// `@css`), dans l'ordre où le montage les adopte AVANT la feuille propre : le fragment les emporte,
// sinon la page prérendue change de géométrie quand le JavaScript les adopte. Le texte est celui que
// la feuille a reçu (cf. `mjsSsrNoteSheetText`), `@import` retirés comme `replaceSync` les ignore ;
// une feuille retouchée ensuite se relit par ses règles.
// Une feuille absente du registre (vide, différée) n'écrit rien. Le thème (clair/sombre embarqué,
// puis thème de l'application) se retrouve parmi les feuilles adoptées par le document : la première
// par la variable `--mjs-surface`, l'autre est celle qui la suit.
function mjsSsrSharedCss(el: any): { css: string; tag: string }[] {
  const registry = (window as any).__mjsCore.CSS
  const list: { css: string; tag: string }[] = []
  if (!registry) return list
  const text = (sheet: any): string => {
    if (typeof sheet.__mjsText === 'string') return withoutImports(sheet.__mjsText)
    try { return Array.from(sheet.cssRules).map((r: any) => r.cssText).join('') } catch (_e) { return '' }
  }
  const adopted: any[] = Array.from((document as any).adoptedStyleSheets || [])
  let iTheme = -1
  for (let k = 0; k < adopted.length && iTheme < 0; k++) if (text(adopted[k]).indexOf('--mjs-surface') > -1) iTheme = k
  const themes: { css: string; tag: string }[] = []
  if (iTheme > -1) {
    const embedded = text(adopted[iTheme])
    if (embedded.trim() !== '') themes.push({ css: embedded, tag: 'shared-theme' })
    const appCss = adopted[iTheme + 1] ? text(adopted[iTheme + 1]) : ''
    if (appCss.trim() !== '') themes.push({ css: appCss, tag: 'shared-theme-app' })
  }
  const names = mjsSsrInfo(el).sheets
  const afterReset = names[0] === 'mjs_reset' ? 1 : 0
  for (let i = 0; i <= names.length; i++) {
    if (i === afterReset) for (let t = 0; t < themes.length; t++) list.push(themes[t])
    if (i === names.length) break
    const sheet = registry[names[i]]
    if (!sheet) continue
    const css = text(sheet)
    if (css.trim() !== '') list.push({ css, tag: 'shared-' + String(names[i]).replace(/[^\w-]/g, '_') })
  }
  return list
}

// Marque chaque élément `mjs-*` de l'arbre rendu (attribut `mjs-ssr`, vide) : c'est ce que le
// bouclier anti-FOUC du cœur épargne (`:not(:defined):not([mjs-ssr])`, runtime/mjs_init.ts) — le
// balisage peint par le serveur reste à l'écran jusqu'à ce que le premier rendu client le remplace.
// Même convention que renderToString.ts (`markSsrTree`), posée ici dans le MÊME parcours que les
// `<style>` et les marqueurs d'hydratation.
function mjsSsrMarkTree(el: any): void {
  if (el.setAttribute && el.tagName && String(el.tagName).toUpperCase().indexOf('MJS-') === 0) el.setAttribute('mjs-ssr', '')
}

// Marque un nœud réactif pour l'hydratation 'markers' — même convention que
// renderToString.ts (attribut `mjs-h` sur élément, commentaire `mjs-h:<clé>` juste
// avant un nœud texte, commentaire `mjs-e:<clé>` quand ce nœud texte est vide : il ne
// s'écrit pas en HTML, le client en pose un à la place du commentaire).
function mjsSsrMarkNode(n: any, key: string): void {
  if (n.nodeType === 1 && n.setAttribute) {
    n.setAttribute('mjs-h', key)
  } else if (n.nodeType === 3 && n.parentNode) {
    n.parentNode.insertBefore(document.createComment((n.data === '' ? 'mjs-e:' : 'mjs-h:') + key), n)
  }
}

// Retient le texte que reçoit chaque `replaceSync` (même parade que `noteSheetTexts`,
// renderToString.ts) : une feuille construite ne rend que ses règles telles que le navigateur les
// AFFICHE, et Chromium en réécrit (`opacity 0s linear 1s` devient `opacity linear 1s`, qui change de
// sens une fois relu). Posée via `context.addInitScript`, AVANT le cœur. Une feuille retouchée après
// (`insertRule`, `deleteRule`, `replace`) perd ce texte et se relit par ses règles.
function mjsSsrNoteSheetText(): void {
  const proto: any = (window as any).CSSStyleSheet && (window as any).CSSStyleSheet.prototype
  if (!proto || typeof proto.replaceSync !== 'function') return
  const origin = proto.replaceSync
  proto.replaceSync = function (this: any, css: any) {
    const r = origin.call(this, css)
    Object.defineProperty(this, '__mjsText', { value: String(css), configurable: true, writable: true })
    return r
  }
  // une fonction passée en argument, jamais une fonction nommée : esbuild (`keepNames`, celui de tsx) enveloppe une fonction
  // nommée dans un appel `__name(…)` que ce texte, envoyé seul à la page, ne définit pas
  ;['insertRule', 'deleteRule', 'replace'].forEach(function (name: string): void {
    const f = proto[name]
    if (typeof f !== 'function') return
    proto[name] = function (this: any, ...args: any[]) {
      if (Object.prototype.hasOwnProperty.call(this, '__mjsText')) this.__mjsText = undefined
      return f.apply(this, args)
    }
  })
}

// Force TOUT Shadow DOM attaché dans cette page à 'open' — cf. en-tête de fichier
// (section SHADOW DOM). Posée via `context.addInitScript`, donc AVANT tout script
// de la page. Sans incidence fonctionnelle sur MJS (toujours `_shadow`, jamais
// `.shadowRoot`, en interne).
function mjsSsrForceOpenShadow(): void {
  const orig = Element.prototype.attachShadow
  Element.prototype.attachShadow = function (init: any) {
    return orig.call(this, Object.assign({}, init, { mode: 'open' }))
  }
}

// (mode `csp`) — PREMIÈRE PASSE, lecture seule (aucune mutation du DOM) : collecte le CSS
// scopé de chaque shadow rencontré, DANS L'ORDRE de `walk()` — le MÊME ordre que celui que
// `mjsSsrPrepareAndSerialize` reparcourt ensuite pour poser les `<link>` (cf. son propre
// commentaire). Nécessaire car les URLs hashées se calculent côté NODE (écriture fichier,
// `writeHashedAsset`, hors de la page) : impossible de les connaître AVANT ce premier passage.
function mjsSsrCollectCss(root: any): { css: string; tag: string }[] {
  const list: { css: string; tag: string }[] = []
  const seen: any = {}
  function walk(el: any): void {
    if (!el) return
    const isShadow = !!(el._shadow && el._shadow !== el)
    if (isShadow) {
      const shared = mjsSsrSharedCss(el)
      for (let k = 0; k < shared.length; k++) list.push(shared[k])
      const css = mjsSsrInfo(el).baseCss
      if (css.trim() !== '') list.push({ css, tag: String(el.tagName).toLowerCase() })
      const layout = mjsSsrInfo(el).layoutCss
      if (layout.trim() !== '') list.push({ css: layout, tag: String(el.tagName).toLowerCase() + '--modele' })
    } else {
      const orphan = mjsSsrOrphanLightCss(el, seen, true)
      if (orphan !== '') list.push({ css: orphan, tag: String(el.tagName).toLowerCase() })
    }
    if (isShadow) { for (let i = 0; i < el._shadow.children.length; i++) walk(el._shadow.children[i]) }
    if (el.children) { for (let j = 0; j < el.children.length; j++) walk(el.children[j]) }
  }
  walk(root)
  return list
}

// Feuille d'un composant LÉGER que le fragment doit emporter LUI-MÊME, chaîne vide sinon.
// Un léger n'a pas d'hôte à qui adopter sa feuille : le runtime la dépose dans le shadow de son
// ancêtre quand il en a un (elle est alors sérialisée avec ce shadow, rien à faire ici), sinon
// dans le `document.head` — que le fragment n'emporte pas. `:host` y est réécrit en nom de balise,
// comme le fait le runtime, faute d'hôte réel à désigner. Une balise n'est comptée qu'UNE fois
// (`vus`) : plusieurs instances d'un même composant léger ne dupliquent pas la règle.
// `vus` est propre à UNE passe : les deux passes du mode `csp` (collecte puis pose) parcourent le
// même arbre dans le même ordre avec leur propre table, et voient donc la MÊME liste — c'est ce qui
// apparie chaque feuille à son URL.
function mjsSsrOrphanLightCss(el: any, seen: any, mark?: boolean): string {
  if (!el._shadow || el._shadow !== el) return ''
  const root = el.getRootNode ? el.getRootNode() : null
  if (root && root.host) return ''
  const tag = String(el.tagName).toLowerCase()
  if (seen[tag]) return ''
  const css = mjsSsrInfo(el).baseCss
  if (css.trim() === '') return ''
  if (mark) seen[tag] = true
  return String((window as any).__mjsCore._lightHostCss(css, tag))
}

// Parcourt la RACINE + tous les sous-composants (shadow ET light — même structure
// que `collectAwaitStates` : `_shadow !== el` évite de redescendre deux fois en
// mode light, où `_shadow === el`) : inline le CSS scopé de chaque shadow
// rencontré (adoptedStyleSheets invisible à `getHTML()`, comme à `innerHTML` — cf.
// en-tête de fichier), pose les marqueurs 'markers' si demandé, recopie l'état de chaque
// champ de formulaire dans ses attributs (`reflectFieldState`, de renderToString.ts : la
// sérialisation n'écrit que les attributs, jamais la valeur posée par propriété), et collecte
// tous les ShadowRoot pour un SEUL appel `getHTML()` final à la racine (les shadows
// imbriqués y sont alors inclus nativement, cf. en-tête de fichier SÉRIALISATION).
// (mode `csp`) — `cssUrls` (undefined hors csp, chemin INCHANGÉ) : au lieu de créer un
// `<style>` en ligne (BLOQUÉ par `style-src` sans 'unsafe-inline', vérifié en navigateur),
// pose un `<link>` vers l'URL PRÉ-CALCULÉE (même ORDRE que `mjsSsrCollectCss`, cf. son
// commentaire) — un `<link>` s'applique dans une racine d'ombre, prouvé.
function mjsSsrPrepareAndSerialize(root: any, hydrateMode: string | undefined, cssUrls?: string[]): any {
  const shadowRoots: any[] = []
  const seen: any = {}
  let cssIndex = 0
  // composant léger bâti à plat (`@lightDom`, `mjs-light`, ou léger par sa seule classe) : `mjs-light` sur sa balise, et, en `markers`,
  // sa page devant le contenu glissé, après le repère `<!--mjs-l-->` (cf. `lightPageFirst`, renderToString.ts) ; racine légère exclue
  if (hydrateMode && root._shadow !== root) lightPageFirst(root, hydrateMode === 'a', true)
  function walk(el: any): void {
    if (!el) return
    const isShadow = !!(el._shadow && el._shadow !== el)
    mjsSsrMarkTree(el)
    reflectFieldState(el)
    if (isShadow) {
      shadowRoots.push(el._shadow)
      // feuilles partagées d'abord, feuille propre en dernier (même cascade que le montage) :
      // chacune est posée AVANT le premier enfant d'origine, dans l'ordre de `mjsSsrCollectCss`
      const info = mjsSsrInfo(el)
      const css = info.baseCss
      const sheets: { css: string; tag: string; layout?: string }[] = mjsSsrSharedCss(el)
      if (css.trim() !== '') sheets.push({ css, tag: String(el.tagName).toLowerCase() })
      if (info.layoutCss.trim() !== '') sheets.push({ css: info.layoutCss, tag: String(el.tagName).toLowerCase() + '--modele', layout: info.layoutUrl })
      if (sheets.length > 0 && !el._shadow.querySelector('style[data-mjs-ssr], link[data-mjs-ssr]')) {
        const first = el._shadow.firstChild
        for (let f = 0; f < sheets.length; f++) {
          const url = cssUrls ? cssUrls[cssIndex++] : ''
          if (url) {
            const linkEl = document.createElement('link')
            linkEl.setAttribute('data-mjs-ssr', '')
            linkEl.setAttribute('rel', 'stylesheet')
            linkEl.setAttribute('href', url)
            el._shadow.insertBefore(linkEl, first)
          } else {
            const styleEl = document.createElement('style')
            styleEl.setAttribute('data-mjs-ssr', '')
            if (sheets[f].layout !== undefined) styleEl.setAttribute('mjs-layout', String(sheets[f].layout))
            styleEl.textContent = mjsSsrSafeCss(sheets[f].css)
            el._shadow.insertBefore(styleEl, first)
          }
        }
      }
    } else {
      // composant LÉGER hors de tout shadow (racine `light`, ou son sous-composant léger) : sa
      // feuille vit dans le `document.head` de CETTE page, que le fragment n'emporte pas — cf.
      // mjsSsrOrphanLightCss. Posée en premier enfant, même place que dans un shadow.
      const orphan = mjsSsrOrphanLightCss(el, seen, true)
      if (orphan !== '' && !el.querySelector('style[data-mjs-ssr], link[data-mjs-ssr]')) {
        const url = cssUrls ? cssUrls[cssIndex++] : ''
        if (url) {
          const linkEl = document.createElement('link')
          linkEl.setAttribute('data-mjs-ssr', '')
          linkEl.setAttribute('rel', 'stylesheet')
          linkEl.setAttribute('href', url)
          el.insertBefore(linkEl, el.firstChild)
        } else {
          const styleEl = document.createElement('style')
          styleEl.setAttribute('data-mjs-ssr', '')
          styleEl.textContent = mjsSsrSafeCss(orphan)
          el.insertBefore(styleEl, el.firstChild)
        }
      }
    }
    const hydrateNodes = mjsSsrInfo(el).nodes
    if (hydrateMode === 'a' && hydrateNodes) {
      for (const key in hydrateNodes) { if (hydrateNodes[key]) mjsSsrMarkNode(hydrateNodes[key], key) }
      // le parseur du navigateur fusionne deux nœuds texte voisins en un seul : un texte repris que suit un autre texte (« Bonjour {$nom}! ») ne s'en distinguerait plus au client, qui réécrirait aussi ce qui le suit. Un commentaire vide les sépare, le client le laisse en place
      for (const key in hydrateNodes) {
        const t = hydrateNodes[key]
        if (!t || t.nodeType !== 3 || t.data === '' || !t.parentNode) continue
        let following = t.nextSibling
        while (following && following.nodeType === 3 && following.data === '') following = following.nextSibling
        if (following && following.nodeType === 3) t.parentNode.insertBefore(document.createComment(''), t.nextSibling)
      }
      // les lignes des listes dont les ancres sont reprises : repérées à leur tour par le cœur (runtime/mjs_hydrate.ts), qui seul lit ses
      // listes ; le client les reprend au lieu de les refaire. Un cœur sans le module d'hydratation n'en repère aucune : le client les refait
      const core = (window as any).__mjsCore
      if (core && typeof core._ssrRows === 'function') core._ssrRows(el)
    }
    if (isShadow) { for (let i = 0; i < el._shadow.children.length; i++) walk(el._shadow.children[i]) }
    if (el.children) { for (let j = 0; j < el.children.length; j++) walk(el.children[j]) }
  }
  walk(root)
  // champ `shadowHtml` de RenderResult, le même que par le moteur happy-dom (`serializeShadow`, renderToString.ts) : l'ombre de la
  // racine avec celle de ses descendants, hors de la feuille propre de la racine (posée en tête par walk) ; les feuilles des
  // descendants y sont écrites sans la marque de cette préparation (`data-mjs-ssr`, qu'aucun client ne lit)
  function rootShadowHtml(): string {
    let html = root._shadow.getHTML({ serializableShadowRoots: true, shadowRoots })
    for (const c of Array.from(root._shadow.children) as any[]) {
      if (!c.matches('style[data-mjs-ssr], link[data-mjs-ssr]') || !html.startsWith(c.outerHTML)) break
      html = html.slice(c.outerHTML.length)
    }
    return html.replace(/<(style|link) data-mjs-ssr=""/g, '<$1')
  }
  return {
    inner: root.getHTML({ serializableShadowRoots: true, shadowRoots }),
    // indépendant de `inner` (cf. en-tête de fichier), qui alimente `html`
    rawShadow: (root._shadow && root._shadow !== root) ? rootShadowHtml() : '',
    light: mjsSsrInfo(root).isLight,
    css: mjsSsrInfo(root).baseCss.trim(),
  }
}

// Concatène les sources (réutilisées ET propres au moteur navigateur) dans UN
// script, posé une fois par page d'amorçage. `collectAwaitStates`/`hasPendingAwait`/
// `settleRender` sont RÉUTILISÉES telles quelles (import Node-side, cf. plus haut,
// `.toString()` ici) : un seul et même critère de stabilité pour les DEUX moteurs,
// jamais deux implémentations qui dérivent l'une de l'autre.
// PIÈGE (trouvé en testant le rendu réel, pas en théorie) — esbuild (tsx en dev,
// potentiellement le build en prod) injecte, pour une fonction déclarée et
// NOMMÉE À L'INTÉRIEUR d'une autre fonction (ex. `walk` dans
// `mjsSsrPrepareAndSerialize`), un appel `__name(walk, "walk")` juste après sa
// déclaration — un helper qui préserve `.name` à travers la chaîne de transform,
// défini UNE fois ailleurs dans le module compilé (jamais dans le texte de LA
// fonction elle-même). `.toString()` ne capture QUE le corps de la fonction, pas
// ce helper externe → `ReferenceError: __name is not defined` à l'exécution dans
// la page (constaté empiriquement). Shim minimal (no-op, retourne la fonction
// telle quelle) posé en tête du script concaténé : couvre CETTE fonction-ci et
// toute fonction imbriquée qu'on y ajouterait plus tard, sans dépendre des
// conditions exactes qui déclenchent cette injection côté compilateur.
const NAME_HELPER_SHIM = 'var __name = function(fn){ return fn };\n'

function pageHelperScript(): string {
  const fns = [ssrCoreOf, collectAwaitStates, hasPendingAwait, settleRender, reflectFieldState, withoutImports, mjsSsrSafeCss, mjsSsrInfo, mjsSsrSharedCss, mjsSsrOrphanLightCss, mjsSsrMarkTree, mjsSsrMarkNode, mjsSsrCollectCss, lightPageFirst, mjsSsrPrepareAndSerialize]
  const decls = fns.map(f => f.toString()).join('\n')
  const names = fns.map(f => f.name).join(', ')
  return NAME_HELPER_SHIM + decls + '\nwindow.__mjsSsr = { ' + names + ' };\n'
}

// ============================================================================
// 4. AMORÇAGE DE PAGE (bootstrap HTML + interception réseau)
// ============================================================================
const BOOT_ORIGIN = 'http://mjs-render.invalid'
const BOOT_PATH = '/__mjs_ssr_boot__.html'
const BUNDLE_PATH = '/__mjs/bundle.js'   // même convention que render-server.ts (chemin fixe, hors outputDir)

// Page d'amorçage minimale : monte RIEN (le body reste vide jusqu'au montage
// explicite piloté par renderPage, cf. en-tête de fichier — sinon le store serait
// injecté APRÈS que l'Autoloader ait pu commencer à monter un tag déjà présent).
// Importe le core DIRECTEMENT (en plus du manifeste, qui l'importe aussi — même
// URL, même instance de module, mise en cache par le navigateur) : garantit une
// référence `µ` exploitable même en build minifié, où `window.µ` n'est PAS exposé
// (cf. Bundler.writeManifest, `if (!this.isProd())`) — `window.__mjsCore` est
// notre propre exposition, indépendante de ce choix de build.
// PIÈGE (trouvé en testant le rendu réel) — les DEUX scripts vont dans `<head>`,
// JAMAIS dans `<body>` : `renderPage` retrouve le composant monté via
// `document.body.firstElementChild` (même convention que renderToString.ts) — un
// `<script>` posé dans `<body>` y resterait comme ÉLÉMENT (les scripts ne
// disparaissent pas du DOM après exécution) et en deviendrait le PREMIER enfant,
// avant même le montage du composant. `<body>` doit rester intégralement vide
// jusqu'au montage explicite piloté par `renderPage`. Un script `type="module"`
// reste différé (comportement `defer` implicite) qu'il soit en tête ou en corps —
// le déplacer en `<head>` ne change donc rien à son timing d'exécution.
// `µ.server = true` (rune publique `µserver`, cf. mjs_store_globals.ts) — posé
// APRÈS les deux imports (µ garanti défini ; le montage réel ne démarre que
// PLUS TARD, déclenché par renderPage APRÈS __mjsBootDone, cf. plus bas) plutôt
// qu'INTERCALÉ entre les deux `import` (syntaxiquement légal en ESM mais évité
// ici, sans bénéfice réel : rien ne LIT `µ.server` avant le montage). Que
// mjs_store_globals.ts (son garde `if (µ.server === undefined)`) soit importé
// EAGERLY par le bundle ci-dessus ou PLUS TARD par l'Autoloader, il voit alors
// TOUJOURS `true` déjà posé, jamais son défaut client `false`. `µ._isServer`
// INTERNE reste, lui, délibérément ABSENT ici (cf. en-tête de fichier — @mount/
// @awake tournent POUR DE VRAI dans ce moteur, à dessein) : `µ.server` est un
// axe PUBLIC indépendant (sémantique « passe de rendu serveur » pour le code
// applicatif), vrai sur LES DEUX moteurs même quand `_isServer` diverge.
// cascade de modules — `bundle.js` n'importe plus le cœur STATIQUEMENT (cf. writeManifest,
// bundler/index.ts) : son corps (styles/animations/manifeste externe/Autoloader.observe)
// tourne désormais dans un `.then()`, jamais un top-level `await` (resterait éval-able tel
// quel dans un script classique) — l'import STATIQUE `import BUNDLE_PATH;` ci-dessous reprend
// donc sa propre évaluation dès la fin du corps SYNCHRONE de bundle.js (l'appel `.then()`
// posé), PAS après que le cœur+les composants soient réellement prêts. `window.__mjsBundleReady`
// (la promesse elle-même, posée par bundle.js) est le signal EXPLICITE qu'il faut attendre —
// sans ce `await`, `__mjsBootDone` pouvait passer à `true` AVANT que l'Autoloader n'ait
// observé le document, course perdue selon la vitesse du réseau/de la machine.
function bootHtml(helperSrc: string, coreUrl: string): string {
  return '<!doctype html>\n<html><head><meta charset="utf-8">\n' +
    '<script>\n' + helperSrc + '\n</script>\n' +
    '<script type="module">\n' +
    'import { µ } from ' + JSON.stringify(coreUrl) + ';\n' +
    'import ' + JSON.stringify(BUNDLE_PATH) + ';\n' +
    'await window.__mjsBundleReady;\n' +
    'µ.server = true;\n' +
    'µ._i18nTrackRoot = true;\n' +
    'window.__mjsCore = µ;\n' +
    'window.__mjsBootDone = true;\n' +
    '</script>\n</head><body></body></html>\n'
}

// render.forwardOrigin (défaut SÛR à la consommation, cf. render-request.ts et
// forward-origin.ts) — origine RÉELLE (scheme+host), validée (jamais interne,
// cf. isBlockedForwardTarget) + en-tête Cookie brut,
// pour le PROXY des chemins non-assets (cf. routeHandler ci-dessous). PAR
// RENDU, pas par SLOT : un slot de pool est réutilisé entre PLUSIEURS rendus
// (potentiellement plusieurs requêtes/utilisateurs différents, cf. en-tête de
// fichier section POOL) — une « boîte » MUTABLE (au lieu d'une valeur figée à
// la création du slot) permet à `renderPage` de la mettre à jour à CHAQUE appel
// ; `routeHandler`, créé UNE fois par slot mais fermé sur cette même boîte, lit
// donc toujours la valeur du rendu EN COURS, jamais celle d'un rendu antérieur.
// `signal` — même budget que le plafond global du rendu
// EN COURS (`renderTimeoutMs`, cf. renderPage) : lié UNE fois par rendu (pas
// une fraîche par appel fetch), donc une ÉCHÉANCE ABSOLUE ancrée au début du
// rendu, pas un délai qui repartirait de zéro à chaque requête proxifiée.
interface ForwardOriginCtx { origin: string; cookie?: string; signal?: AbortSignal }

/** Adresse amont du proxy `render.forwardOrigin` pour un chemin demandé par la page, ou `null` dès
 *  qu'elle quitterait l'origine de confiance : une barre inverse (`/\hote`, venue de `/%5Chote`), un
 *  double slash (`/api/..//hote`, `/%2F%2Fhote`) changent l'HÔTE d'une adresse relative — le proxy
 *  serait parti vers un serveur arbitraire, interne compris, avec le cookie du visiteur. Exportée
 *  pour test direct. */
export function proxyUpstreamUrl(pathname: string, search: string, origin: string): URL | null {
  let upstream: URL
  try { upstream = new URL(pathname + search, origin) } catch { return null }
  return upstream.origin === origin ? upstream : null
}

/** Sert les dossiers de sortie + le bundle + la page d'amorçage sur l'origine FACTICE ; pour
 *  tout le reste, si `forwardBox.current` est posé (render.forwardOrigin actif
 *  pour CE rendu, cf. renderPage), PROXY vers l'origine réelle — sinon abandonné
 *  (défense en profondeur : aucune requête ne doit jamais atteindre un VRAI
 *  réseau depuis cette page hors du proxy explicitement voulu). */
function routeHandler(
  outputDirs: string[], urlPrefix: string, manifestPath: string, helperSrc: string, coreUrl: string,
  forwardBox: { current: ForwardOriginCtx | null }, log: (msg: string) => void, config: MjsConfig, configDir: string,
) {
  // une levée dans ce rappel de Playwright (fichier illisible, supprimé entre deux lectures par un
  // build concurrent) devenait un rejet jamais rattrapé qui tuait le processus Node : la ressource
  // répond 500 (ou la requête est abandonnée si la réponse ne peut plus partir), le rendu continue
  return async (route: any): Promise<void> => {
    try {
      await serve(route)
    } catch (e: any) {
      let url = '?'
      try { url = route.request().url() } catch { /* page déjà fermée */ }
      log(t('server.browser-route-failed', { url, error: e?.message || String(e) }))
      await route.fulfill({ status: 500, body: 'Internal Server Error' }).catch(() => route.abort().catch(() => {}))
    }
  }

  async function serve(route: any): Promise<void> {
    const req = route.request()
    const target = new URL(req.url())
    if (target.origin !== BOOT_ORIGIN) { await route.abort(); return }
    // pourcentage malformé (`/%zz`, `<img src="/%E0%A4%A">`) : `decodeURIComponent` lève, et une levée
    // dans ce rappel de Playwright devenait un rejet jamais rattrapé qui tuait le processus Node
    let pathname: string
    try {
      pathname = decodeURIComponent(target.pathname)
    } catch {
      await route.fulfill({ status: 400, body: 'Bad Request' })
      return
    }
    if (pathname === BOOT_PATH) {
      await route.fulfill({ status: 200, contentType: 'text/html', body: bootHtml(helperSrc, coreUrl) })
      return
    }
    if (pathname === BUNDLE_PATH) {
      if (existsSync(manifestPath)) {
        await route.fulfill({ status: 200, contentType: 'text/javascript', body: readFileSync(manifestPath) })
      } else {
        await route.fulfill({ status: 404, body: 'bundle introuvable : ' + manifestPath })
      }
      return
    }
    // Assets compilés (imports du bundle/de l'Autoloader) — même logique que
    // render-server.ts (urlPrefix strip + isServableFile + MIME), réutilisée telle
    // quelle (isServableFile/MIME importées) : une seule source pour ce garde-fou, et son
    // verdict gardé tant que le chemin mène au même endroit réel, au même fichier inchangé.
    // Même refus que `mjs serve`, la page rendue partant au visiteur : aucun segment caché
    // (`.env`, `.mangle-cache.json`…), et un dossier de sortie qui est la racine du projet (ou la
    // contient) ne laisse pas sortir ses fichiers privés (`mjs.config.json`, `config/`, clés, entrées
    // serveur…), les sorties du build si (cf. isProjectFileRefused).
    const rel = (urlPrefix && pathname.startsWith(urlPrefix) ? pathname.slice(urlPrefix.length) : pathname).replace(/^\/+/, '')
    const hidden = rel.split('/').some((s) => s.startsWith('.'))
    // Deux dossiers quand la compilation est détournée (`js: 'bundle'`, cf. render-compile-dir.ts) :
    // d'abord celui où CE rendu vient de compiler, puis le VRAI dossier de sortie — un fichier que
    // le projet y pose à la main (données, mock, fichier statique) reste servi comme il l'était.
    for (const dir of outputDirs) {
      const asset = join(dir, rel)
      if (rel && !hidden && isServableFile(asset, dir, configDir, config, configDir)) {
        await route.fulfill({ status: 200, contentType: MIME[extname(asset)] || 'application/octet-stream', body: readFileSync(asset) })
        return
      }
    }
    // Chemin NON-asset : PROXY vers l'origine réelle si forwardOrigin est actif
    // pour CE rendu (SSR PAR REQUÊTE seulement — le prérendu n'a pas de requête
    // entrante à forwarder, `forwardBox.current` y reste toujours `null`) — les
    // fetch RELATIFS de l'app ({await fetch('/api/x')}) atteignent alors le VRAI
    // back au lieu d'un 404 sec. En-têtes transmis : Accept (celui de la requête
    // PAGE, telle quelle) + Cookie (celui de la requête ENTRANTE HTTP d'origine,
    // porté par render-request.ts jusqu'ici) — jamais l'inverse (aucun en-tête de
    // la page vers le Cookie, aucune fuite d'un rendu vers un AUTRE rendu : la
    // boîte est remise à jour à CHAQUE appel de renderPage, cf. sa définition).
    const fwd = forwardBox.current
    if (fwd) {
      const upstream = proxyUpstreamUrl(pathname, target.search, fwd.origin)
      if (!upstream) {
        // chemin qui changerait d'hôte : aucune requête, le cookie du visiteur ne part nulle part
        await route.fulfill({ status: 404, body: 'Not Found: ' + pathname })
        return
      }
      try {
        // Garde-fou — SANS `signal`, un back
        // forwardOrigin qui ne répond jamais laissait ce `fetch()` pendre à vie,
        // bloquant le `finally{ release(slot) }` de `renderPage` (cf. son
        // commentaire) : 1 slot de pool perdu par hang. `fwd.signal` porte le
        // MÊME budget que le plafond global du rendu (renderTimeoutMs) — une
        // échéance qui expire ici fait rejeter `fetch()` (AbortError), capturé
        // par le catch ci-dessous (502 propre), jamais un pendu silencieux.
        // la garde n'a vu que l'adresse de départ : `fetch` ne suit aucune redirection seul (une
        // redirection ouverte de l'origine de confiance menait au réseau interne). Une redirection
        // sur la MÊME origine est suivie ici, au plus 5 fois ; vers ailleurs : refusée. Jamais rendue
        // à la page : la requête redirigée du navigateur ne repasse pas par ce proxy
        let address = upstream
        let proxied: Response
        for (let jump = 0; ; jump++) {
          proxied = await fetch(address, {
            headers: {
              accept: req.headers()['accept'] || '*/*',
              ...(fwd.cookie ? { cookie: fwd.cookie } : {}),
            },
            signal: fwd.signal,
            redirect: 'manual',
          })
          if (proxied.status < 300 || proxied.status >= 400 || !proxied.headers.has('location')) break
          let next: URL | null = null
          try { next = new URL(proxied.headers.get('location')!, address) } catch { /* adresse illisible : refusée */ }
          await proxied.arrayBuffer().catch(() => {})
          if (!next || next.origin !== upstream.origin || jump >= 5) {
            await route.fulfill({ status: 502, body: 'Bad Gateway (proxy render.forwardOrigin) : redirection refusée' })
            return
          }
          address = next
        }
        const body = Buffer.from(await proxied.arrayBuffer())
        await route.fulfill({
          status: proxied.status,
          contentType: proxied.headers.get('content-type') || 'application/octet-stream',
          body,
        })
      } catch (e: any) {
        // Panne réseau/back réel (indépendante d'un bug MJS) — 502 explicite
        // plutôt qu'un throw qui ferait planter TOUT le rendu de la page pour
        // une ressource annexe (même posture que le 404 qu'il remplace).
        await route.fulfill({ status: 502, body: 'Bad Gateway (proxy render.forwardOrigin) : ' + (e?.message || e) })
      }
      return
    }
    await route.fulfill({ status: 404, body: 'Not Found: ' + pathname })
  }
}

// Cookies de la requête entrante posés dans le contexte de la page : nom fait de caractères ASCII
// visibles, sans `=`, `;` ni `,` ; valeur sans caractère de contrôle. Une paire hors de ces règles
// (`=x`, nom vide, octet de contrôle) est écartée : Chromium la refusait, ou l'acceptait puis
// refusait tout nettoyage suivant de l'emplacement — un en-tête forgé cassait l'emplacement pour
// tous les visiteurs suivants. Chromium refuse aussi sur l'origine de rendu (`http://`) les noms à
// préfixe `__Host-`, `__Secure-`, `__Http-` (réservés à https, casse ignorée) et une paire de plus de
// 4 096 octets : écartées d'avance, la page voit les autres au lieu d'un rendu en erreur.
const COOKIE_NAME_RE   = /^[\x21-\x2b\x2d-\x3a\x3c\x3e-\x7e]+$/
const COOKIE_VALUE_RE  = /^[^\x00-\x1f\x7f]*$/
const COOKIE_PREFIX_RE = /^__(?:host|secure|http)-/i
const COOKIE_SIZE_MAX  = 4096

function visitorCookies(header: string): { name: string; value: string; url: string }[] {
  const cookies: { name: string; value: string; url: string }[] = []
  for (const raw of header.split(';')) {
    const pair = raw.trim()
    if (!pair) continue
    const eq    = pair.indexOf('=')
    const name  = (eq === -1 ? pair : pair.slice(0, eq)).trim()
    const value = eq === -1 ? '' : pair.slice(eq + 1).trim()
    if (COOKIE_NAME_RE.test(name) && COOKIE_VALUE_RE.test(value) && !COOKIE_PREFIX_RE.test(name) && Buffer.byteLength(name + value) <= COOKIE_SIZE_MAX) cookies.push({ name, value, url: BOOT_ORIGIN })
  }
  return cookies
}

// Pose les cookies du visiteur ; une paire que Chromium refuserait encore (règle qu'il serait seul à
// connaître) est écartée seule, sans faire échouer le rendu ni condamner l'emplacement.
async function setCookies(context: PwBrowserContext, cookies: { name: string; value: string; url: string }[]): Promise<void> {
  try {
    await context.addCookies(cookies)
  } catch {
    for (const c of cookies) await context.addCookies([c]).catch(() => {})
  }
}

// ============================================================================
// 5. PROPS — les attributs des props de la racine (texte, `mjs-props`) et la
//    validation de leur nom sont communs aux deux moteurs : root-props.ts.
// ============================================================================
function escapeAttr(v: string): string {
  return String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
}

function buildSharedScript(json: string | null, id: string = '__mjs_store'): string {
  if (!json || json === '{}' || json === 'null') return ''
  // Même échappement que renderToString.ts (serializeGlobal) : tout
  // `<` en `<`, round-trip JSON exact, élimine tout déclencheur d'état de
  // parsing spécial (`<!--`+`<script` notamment). `id` — même helper
  // pour la balise `__mjs_store` (défaut) ET la graine `__mjs_i18n`.
  return `<script type="application/json" id="${id}">${json.replace(/</g, '\\u003c')}</script>`
}

// Même esprit que journal.ts (DEFAULT_MAX_ENTRIES/MAX_MESSAGE_CHARS) : sans plafond,
// un composant qui lève massivement pendant `settleMs` gonfle `pageErrors` (donc `warnings`, cf.
// renderPage) sans aucune borne, mémoire + verbosité de logs (render-request.ts les console.warn
// une à une).
const PAGE_ERROR_MAX_ENTRIES = 50
const PAGE_ERROR_MAX_CHARS   = 1000

// plancher de la borne de fermeture : un rendu réglé très bas (renderTimeoutMs 200) abandonnait
// la fermeture à 400 ms, et des Chromium restaient vivants après `close()`
export const CLOSE_FLOOR_MS = 10000

// ============================================================================
// 6. RENDERER — pool de pages Chromium
// ============================================================================
export interface BrowserRendererOptions {
  /** `mjs build --cache` (prérendu) : la compilation de ce renderer est servie par le cache sur disque de la construction ;
   *  `'rebuild'` (`--cache=rebuild`) : elle ne le lit pas et le réécrit */
  cache?: boolean | 'rebuild'
  /** Racine du projet — résout les chemins relatifs de `config` (même rôle que
   *  `configDir` partout ailleurs dans server/*.ts). */
  configDir: string
  /** Récepteur de messages informatifs (warnings de compilation…). */
  log?: (msg: string) => void
  /**
   * Garde-fou — overrides EXPLICITES qui
   * priment sur la dérivation par défaut depuis `config` (`config.sourceDir`/
   * `config.outputDir`/`config.manifestPath`, résolus normalement relativement
   * à `configDir`). Sans eux, ce renderer re-dérivait TOUJOURS ses chemins
   * depuis `mjs.config.json`, quel que soit un `--output`/`--manifest` CLI déjà
   * appliqué par l'appelant (cas réel : `prerenderPages`, cf. son commentaire)
   * — un build redirigé voyait son prérendu recompiler puis ÉCRASER les
   * fichiers du VRAI projet. Valeurs attendues déjà résolues (chemins
   * ABSOLUS) : aucune résolution relative à `configDir` n'est appliquée ici.
   */
  sourceDir?: string
  outputDir?: string
  manifestPath?: string
  /** Environnement du build (`mjs build --prod`). Défaut : développement. Même motif que
   *  `outputDir` ci-dessus — ce renderer recompile dans le VRAI dossier de sortie. */
  env?: 'dev' | 'prod'
  /** Compilation que la construction vient d'écrire dans le vrai dossier de sortie, avec le résultat de son `compile()` (prérendu de
   *  `mjs build`, cf. prerender.ts) : ce renderer rend dessus sans compiler quand il aurait compilé la même (cf. reusableCompile,
   *  render-compile-dir.ts), sinon il compile la sienne, comme sans elle. Le `Bundler` repris n'est jamais fermé par `close()` : son
   *  appelant le ferme */
  compiled?: RenderCompiled
  /** Plancher de la borne de FERMETURE, ms (défaut CLOSE_FLOOR_MS). Injectable pour les
   *  tests seulement, comme `log` : un test qui attend l'abandon d'une fermeture n'a pas à
   *  patienter 10 s. Jamais lu depuis `mjs.config.json`. */
  closeFloorMs?: number
}

export interface BrowserRenderer {
  /** Rend un composant dans un VRAI Chromium (page du pool) — même contrat de
   *  sortie que `SSRRenderer.renderToString` (RenderResult), nom différent
   *  (`renderPage`) pour signaler sans ambiguïté le moteur utilisé. */
  renderPage(tag: string, options?: RenderOptions): Promise<RenderResult>
  /** Ferme le pool (contextes + pages), le navigateur et le bundler. */
  close(): Promise<void>
  /** Le `Bundler` de CE renderer (dernier `compile()` du dossier de sortie, cf. `latestBundler`). */
  readonly bundler: Bundler
}

interface PoolSlot {
  context: PwBrowserContext
  page: PwPage
  createdAt: number
  /** Boîte mutable lue par CE slot's `routeHandler` (cf. sa définition) — mise à
   *  jour à CHAQUE `renderPage` (jamais figée à la création du slot). */
  forwardBox: { current: ForwardOriginCtx | null }
  /** Nom du composant EN COURS de rendu sur ce slot, lu par l'écouteur
   *  `context.on('page', …)` posé dans `bootSlot()` (nomme le composant fautif dans
   *  l'avertissement de popup fermée) — même patron mutable que `forwardBox`
   *  ci-dessus, mis à jour à CHAQUE `renderPage` (slot POOLED, réutilisé). */
  activeTag: { current: string | null }
  /** Session CDP de la page, ouverte à la première remise à neuf (cf. `resetSlot`). */
  cdp: any | null
}

/**
 * Crée le renderer navigateur : compile le projet UNE fois (Bundler standard —
 * un vrai navigateur charge le bundle TEL QUEL, aucune transformation SSR-only
 * requise, cf. en-tête de fichier), lance Chromium PARESSEUSEMENT (au premier
 * `renderPage`, jamais à la construction — un renderer créé mais jamais utilisé ne
 * doit rien coûter de plus que le compile), puis permet des rendus répétés via un
 * pool de pages. Erreurs franches : compilation cassée, ou Playwright absent —
 * jamais un renderer à moitié fonctionnel.
 */
export async function createBrowserRenderer(config: MjsConfig, opts: BrowserRendererOptions): Promise<BrowserRenderer> {
  const configDir = opts.configDir
  const log = opts.log ?? (() => {})

  // Compile PROPRE (même Bundler, mêmes options que la voie CSR/prod réelle — via
  // resolveBundlerOpts, DÉJÀ testé/maintenu à cet effet, réutilisé tel quel pour
  // une fidélité maximale) : un vrai navigateur charge EXACTEMENT ce qu'un visiteur
  // recevrait. `sourceDir`/`outputDir`/`manifestPath` recalculés explicitement
  // (comme prerender.ts/render-request.ts) plutôt que laissés au défaut du
  // constructeur Bundler : ce défaut est relatif au CWD du process, pas à
  // `configDir` — mélanger les deux romprait la cohérence des chemins dès que le
  // process tourne depuis un répertoire différent de la racine du projet.
  // `js` EXCEPTÉ de cette fidélité : ce renderer relit le cœur et les composants
  // FICHIER PAR FICHIER (cf. plus bas), un contrat que `js: 'bundle'` (un seul fichier fusionné,
  // plus aucun `mjs_core-*.js` séparé) casserait — forcé à 'split' quoi que dise le projet,
  // ci-dessous, APRÈS le spread de bundlerOpts.
  const bundlerOpts = resolveBundlerOpts(config, configDir)
  // Garde-fou — `opts.sourceDir`/`outputDir`/
  // `manifestPath` (déjà résolus en ABSOLU par l'appelant, cf.
  // BrowserRendererOptions) priment sur la dérivation depuis `config` : sans
  // ça, un `--output`/`--manifest` CLI déjà appliqué au build principal était
  // ignoré ICI, ce renderer recompilant vers le chemin par défaut de
  // `mjs.config.json` — risque réel d'écrasement des fichiers du projet.
  const sourceDir = opts.sourceDir ?? resolve(configDir, config.sourceDir || '.')
  const outputDir = opts.outputDir ?? resolve(configDir, config.outputDir || 'dist')
  const manifestPath = opts.manifestPath ?? (config.manifestPath ? resolve(configDir, config.manifestPath) : join(outputDir, 'bundle.js'))
  // Où CETTE compilation a le droit d'écrire (cf. render-compile-dir.ts) : le vrai dossier de
  // sortie quand le projet émet lui aussi des unités séparées, un dossier temporaire quand il émet
  // un FICHIER UNIQUE (`js: 'bundle'`) — le `split` forcé ci-dessous écraserait sinon ce fichier
  // par un manifeste éclaté. `urlPrefix` reste celui du VRAI build dans les deux cas : les URLs
  // d'assets du HTML rendu désignent ce que sert le back, jamais un dossier éphémère.
  const workspace = openRenderCompileDir({ js: bundlerOpts.js, outputDir, manifestPath, urlPrefix: bundlerOpts.urlPrefix })
  // construction d'un moteur de rendu (`serverRender`) : les morceaux du runtime qui ne servent qu'au rendu serveur restent (cf. Bundler.rendersOnServer)
  // la compilation de la construction, reprise quand ce renderer aurait compilé la même (cf. `BrowserRendererOptions.compiled`)
  const reused  = reusableCompile(opts.compiled, { sourceDir, outputDir: workspace.outputDir, manifestPath: workspace.manifestPath, urlPrefix: workspace.urlPrefix, env: opts.env ?? 'dev' })
  const bundler = reused?.bundler ?? new Bundler({ ...bundlerOpts, sourceDir, outputDir: workspace.outputDir, manifestPath: workspace.manifestPath, urlPrefix: workspace.urlPrefix, js: 'split', serverRender: true, cache: opts.cache ?? false, ...(opts.env ? { env: opts.env } : {}) })
  // le Bundler de ce renderer se ferme avec lui ; celui d'une compilation reprise, jamais : son appelant le ferme
  const closeBundler = async (): Promise<void> => { if (!reused) await bundler.close() }
  let stats = reused?.stats
  if (!stats) {
    try {
      stats = await bundler.compile()
    } catch (e) {
      await closeBundler()
      workspace.cleanup()
      throw e
    }
  }
  if (stats.errors.length) {
    await closeBundler()
    workspace.cleanup()
    throw new Error(t('server.browser-errors-compilation', { errors: stats.errors.map(e => e.message).join('\n') }))
  }
  const compileWarnings = stats.warnings.slice()

  // le cœur de CETTE compilation (`coreHashedPath`), jamais le premier `mjs_core-*` du dossier — même garde que renderToString.ts :
  // un cœur d'un build antérieur que le ménage des empreintes ne retire pas, classé avant le neuf, était importé par la page d'amorce ;
  // les seuls `.js` comptent, la carte de source du cœur (`.js.map`) n'est pas un second cœur
  const coreFile  = basename(bundler.coreHashedPath)
  const coreFiles = readdirSync(workspace.outputDir).filter(f => /^mjs_core-.+\.js$/.test(f)).sort()
  if (!coreFile || !coreFiles.includes(coreFile)) {
    await closeBundler()
    workspace.cleanup()
    throw new Error(t('server.browser-core-not-found'))
  }
  if (coreFiles.length > 1) {
    log(t('server.browser-multiple-core', { files: coreFiles.join(', '), first: coreFile }))
  }
  const coreUrl = bundler.urlPrefix + '/' + coreFile
  const helperSrc = pageHelperScript()

  const poolCfg: RenderBrowserPoolConfig = config.render?.browserPool || {}
  const poolSize = Math.max(1, poolCfg.size ?? 2)
  const keepAlive = poolCfg.keepAlive ?? true
  const maxAgeMs = poolCfg.maxAgeMs ?? 300000
  // Garde-fou — cf. RenderBrowserPoolConfig.
  // renderTimeoutMs pour le pourquoi ; défaut résolu ICI (au point de
  // consommation, même convention que poolSize/keepAlive/maxAgeMs ci-dessus).
  const renderTimeoutMs = Math.max(1, poolCfg.renderTimeoutMs ?? 15000)

  // PIÈGE DE CONCURRENCE JUMEAU (même famille que celui du pool, cf. `reserved`
  // plus bas) — une simple variable `browser` assignée APRÈS l'await du lancement
  // laisse la MÊME fenêtre : deux `bootSlot()` concurrents (typiquement les tout
  // premiers rendus d'un pool de taille ≥ 2) verraient tous deux `browser` vide et
  // lanceraient chacun LEUR PROPRE Chromium. Fix identique à `rendererPromise`
  // (render-request.ts) : mémoïser la PROMESSE elle-même, assignée SYNCHRONEMENT
  // avant tout await — un 2e appelant concurrent trouve alors la mémoïsation déjà
  // en place et attend CE MÊME lancement au lieu d'en démarrer un second.
  let browserPromise: Promise<PwBrowser> | null = null
  let closed = false

  // Démarrage BORNÉ (lancement du navigateur, puis contexte et page d'un emplacement) : un Chromium
  // qui ne répond plus ne retient ni la requête ni `close()` — qui attend les emplacements en cours
  // de démarrage — à vie. Borne = double de `renderTimeoutMs`, soit 30 s par défaut, le délai de
  // lancement de Playwright lui-même. Un résultat arrivé après l'abandon est libéré aussitôt
  // (`free`, borné ET signalé à son tour, cf. `boundedClose`), jamais laissé vivant.
  const bootTimeoutMs  = 2 * renderTimeoutMs
  const closeTimeoutMs = Math.max(opts.closeFloorMs ?? CLOSE_FLOOR_MS, bootTimeoutMs)
  function boundedStart<T>(work: Promise<T>, free: (v: T) => Promise<void>): Promise<T> {
    let timer!: ReturnType<typeof setTimeout>
    let abandoned = false
    const delay = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { abandoned = true; reject(new Error(t('server.browser-startup-too-long', { ms: bootTimeoutMs }))) }, bootTimeoutMs)
    })
    // `.catch` — une libération d'après-abandon est lancée SANS être attendue par personne (plus
    // aucun appelant n'est là pour l'await) : sans ce filet, son rejet deviendrait un
    // unhandledRejection, fatal par défaut sur ce Node ≥ 20.
    work.then((v) => { if (abandoned) free(v).catch(() => { /* best-effort */ }) }, () => { /* échec propre : rien à libérer */ })
    return Promise.race([work, delay]).finally(() => clearTimeout(timer))
  }

  // Fermeture BORNÉE elle aussi (même délai, jamais sous CLOSE_FLOOR_MS) : un Chromium devenu muet APRÈS son lancement — le
  // navigateur entier OU le seul contexte d'un emplacement — ne retient pas `close()` — ni l'arrêt
  // de `mjs dev`, ni la fin d'un prérendu — à vie. Passé ce délai on cesse d'attendre (le processus
  // reste à la charge de Playwright) et l'abandon est SIGNALÉ, jamais muet : une fermeture qui ne se
  // règle JAMAIS n'est pas une fermeture faite — la taire rendrait le défaut invisible, et un
  // `teardownSlot` qui l'attendait sans borne figeait `closeBrowserIfIdle()`/`wakeDrainedIfEmpty()`
  // (donc `close()`) pour de bon. `cle` = id du message au catalogue, qui situe ce qu'on refermait.
  async function boundedClose(closer: () => Promise<unknown>, key: MsgKey): Promise<void> {
    let timer!: ReturnType<typeof setTimeout>
    let abandoned = false
    // `Promise.resolve().then(…)` : une fermeture qui LÈVE synchronement rejoint le même `catch`
    // qu'un rejet — jamais une levée chez l'appelant (même best-effort que l'ancien `catch {}`).
    await Promise.race([
      Promise.resolve().then(closer).catch(() => { /* best-effort */ }),
      new Promise<void>(r => { timer = setTimeout(() => { abandoned = true; r() }, closeTimeoutMs) })
    ])
    clearTimeout(timer)
    if (abandoned) console.warn(t(key, { ms: closeTimeoutMs }))
  }

  async function closeBrowser(b: PwBrowser): Promise<void> {
    await boundedClose(() => b.close(), 'server.browser-closing-browser-too-long')
  }

  async function closeContext(c: PwBrowserContext): Promise<void> {
    await boundedClose(() => c.close(), 'server.browser-closing-context-too-long')
  }

  async function getBrowser(): Promise<PwBrowser> {
    if (!browserPromise) {
      browserPromise = (async () => {
        const playwright = await resolveBrowserEngine()
        if (!playwright) {
          throw new Error(t('server.browser-playwright-missing'))
        }
        // headless:true — vérifié empiriquement dans CE dépôt (browser-playwright.test.ts,
        // sous xvfb-run) : fonctionne sans réserve, aucune raison de s'en écarter.
        // handleSIGINT/SIGTERM/SIGHUP à FALSE : par défaut, Playwright installe SES propres
        // gestionnaires de signaux au lancement du navigateur et termine le process en 130 en
        // fermant le navigateur sous les rendus en vol — court-circuitant l'arrêt ORDONNÉ de
        // `mjs dev` (cli/dev-lock.ts : fermeture du RenderHandler puis sortie bornée), et la
        // réponse HTTP en cours était coupée net dès qu'un moteur navigateur avait servi une
        // requête. L'arrêt du navigateur reste fait par close(), comme avant.
        return boundedStart(playwright.chromium.launch({ headless: true, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }), (b: PwBrowser) => closeBrowser(b))
      })()
      // Un lancement qui ÉCHOUE ne doit pas bricker tous les rendus futurs avec la
      // même promesse rejetée à vie — libère la mémoïsation pour un nouvel essai.
      browserPromise.catch(() => { browserPromise = null })
    }
    return browserPromise
  }

  async function bootSlot(): Promise<PoolSlot> {
    const b = await getBrowser()
    const context: PwBrowserContext = await b.newContext()
    // `newContext()` a réussi mais une étape SUIVANTE (addInitScript/route/newPage)
    // peut échouer (navigateur/IPC en défaut) : sans ce filet, le context déjà créé fuyait, jamais
    // refermé nulle part (createSlot() n'entoure que `reserved--`, cf. son commentaire plus bas).
    try {
      const forwardBox: { current: ForwardOriginCtx | null } = { current: null }
      const activeTag: { current: string | null } = { current: null }
      await context.addInitScript(mjsSsrForceOpenShadow)
      await context.addInitScript(mjsSsrNoteSheetText)
      await context.addInitScript(noteLightPage)
      // `window.name` appartient à l'onglet et survit à la navigation vers la page d'amorçage (même
      // origine) : sans ce script, le nom posé pendant le rendu d'un visiteur se lisait au suivant
      await context.addInitScript(() => { if (window.top === window) window.name = '' })
      await context.route('**/*', routeHandler([...new Set([workspace.outputDir, workspace.assetsDir])], bundler.urlPrefix, workspace.manifestPath, helperSrc, coreUrl, forwardBox, log, config, configDir))
      const page: PwPage = await context.newPage()
      // Popup (window.open) jamais suivie ni fermée par Playwright : posé APRÈS
      // `newPage()` (une page créée AVANT cet appel ne déclenche jamais cet écouteur, sondé
      // empiriquement) pour ne JAMAIS refermer la page officielle du slot, seulement une page
      // SECONDAIRE ouverte plus tard (widget de partage, target=_blank, pub tierce…) — laissée
      // sinon vivante dans ce contexte POOLED (réutilisé entre plusieurs rendus/utilisateurs)
      // jusqu'à maxAgeMs.
      context.on('page', (popup: PwPage) => {
        log(t('server.browser-popup-closed', { tag: activeTag.current || '?' }))
        popup.close().catch(() => { /* best-effort */ })
      })
      return { context, page, createdAt: Date.now(), forwardBox, activeTag, cdp: null }
    } catch (e) {
      // BORNÉ et signalé, même voie que `teardownSlot` : un `context.close()` qui ne se règle pas
      // laissait cette promesse — et ce contexte — en vol à vie, sans un mot. `bootSlot()` n'est plus
      // attendu par personne dès que `createSlot()` a perdu sa course (`boundedStart`), mais un contexte
      // Playwright laissé vivant est une fuite, et un abandon muet la rendait invisible.
      await closeContext(context)
      throw e
    }
  }

  const idle: PoolSlot[] = []
  const all: PoolSlot[] = []
  const waiters: { resolve: (s: PoolSlot) => void; reject: (e: any) => void }[] = []
  // Réveillés quand PLUS AUCUN emplacement n'est actif NI en cours de DÉMARRAGE (`all` vide ET
  // `reserved` à 0, cf. plus bas) — lu seulement par `close()` pendant qu'il attend la fin
  // NATURELLE des rendus en vol (actifs OU tout juste en train d'acquérir leur emplacement) au
  // lieu de les arracher (cf. son commentaire, section slots actifs/en démarrage).
  const drainedWaiters: (() => void)[] = []
  // PIÈGE DE CONCURRENCE (trouvé en relisant le pool APRÈS l'avoir écrit — un 1er
  // test « rendus concurrents » axé sur le contenu ne l'avait PAS détecté : chaque
  // emplacement, même en surnombre, reste isolé et produit un résultat correct ;
  // seul un test axé sur le TIMING de sérialisation le révèle, cf. render-
  // browser.test.ts) — `all.length < poolSize` puis `await bootSlot()` laisse une
  // FENÊTRE : deux `acquire()` concurrents peuvent tous les deux lire `all.length`
  // AVANT que l'un des deux n'ait fini de pousser son slot dans `all` (le push
  // n'arrive qu'APRÈS l'await), dépassant `poolSize` sous charge concurrente.
  // `reserved` compte les créations EN COURS (incrémenté SYNCHRONEMENT, avant tout
  // await) — un 2e appelant voit alors `all.length + reserved` déjà à jour et part
  // correctement en file d'attente au lieu de créer un emplacement de trop.
  let reserved = 0

  async function closeBrowserIfIdle(): Promise<void> {
    if (all.length !== 0 || reserved !== 0 || !browserPromise) return
    const p = browserPromise
    browserPromise = null
    // Attente NUE, assumée : la garde ci-dessus la rend inatteignable avec une promesse qui pend
    // (un démarrage en vol tient `reserved`, un emplacement vivant tient `all`), et la borner ici
    // faisait parler DEUX bornes pour un seul événement — le message de l'attente, faux dans ce cas
    // (rien n'est bloqué au lancement, c'est la FERMETURE qui bloque), partait avant celui, juste,
    // de `closeBrowser`. La fermeture, elle, reste bornée et signalée.
    try { const b = await p; await closeBrowser(b) } catch { /* best-effort */ }
  }

  // Réveille `close()` s'il attend la fin de tout travail en cours (cf. `drainedWaiters`) — no-op
  // si un emplacement (actif OU en cours de démarrage) subsiste, si une requête reste EN FILE
  // (`waiters` — cf. `acquireCore`/`release`/`reclaimSlot` : un waiter déjà accepté avant
  // `close()` continue de recycler `all`/`reserved` tant qu'il n'a pas eu son tour), ou si
  // personne n'attend.
  function wakeDrainedIfEmpty(): void {
    if (all.length === 0 && reserved === 0 && waiters.length === 0) { for (const w of drainedWaiters.splice(0)) w() }
  }

  async function teardownSlot(slot: PoolSlot): Promise<void> {
    const i = all.indexOf(slot)
    if (i >= 0) all.splice(i, 1)
    // `closeContext` ne rejette JAMAIS (borne + best-effort internes, cf. `boundedClose`) : les
    // deux étapes ci-dessous sont atteintes dans TOUS les cas — un `context.close()` qui ne se règle
    // pas est abandonné à la borne, jamais attendu à vie — sans quoi `close()` (qui attend le
    // drainage de `all`/`reserved`) restait figé pour toujours sur ce seul emplacement.
    await closeContext(slot.context)
    await closeBrowserIfIdle()
    wakeDrainedIfEmpty()
  }

  async function createSlot(): Promise<PoolSlot> {
    reserved++
    try {
      // Une requête déjà ACCEPTÉE (ce `createSlot()` a démarré avant tout `close()`, cf. la
      // garde synchrone `if (closed) throw` de `acquire()`, franchie AVANT d'entrer ici) reste
      // servie par CE moteur même si `close()` survient PENDANT ce `await bootSlot()` : `close()`
      // attend désormais aussi les emplacements en cours de démarrage (`reserved`, cf. son
      // commentaire) avant de toucher au navigateur — ce slot n'est donc jamais démonté ici au nom
      // d'une fermeture déjà commencée, contrairement à avant (ce qui cassait systématiquement la
      // requête qui l'attendait avec une erreur de navigateur fermé).
      const slot = await boundedStart(bootSlot(), (s) => closeContext(s.context))
      all.push(slot)
      return slot
    } finally {
      reserved--
      wakeDrainedIfEmpty()
    }
  }

  // Cœur de l'acquisition, SANS la garde `closed` — un WAITER déjà en file (poussé ci-dessous par
  // `acquireCore` elle-même, AVANT tout `close()` possible puisque `acquire()` refuse toute
  // NOUVELLE demande dès `closed`) a été ACCEPTÉ : son réveil interne (`release`/`reclaimSlot`/
  // l'échec de `createSlot` juste en dessous) doit pouvoir lui trouver un emplacement même APRÈS
  // `close()` — jamais retomber sur le refus qui bloque, LUI, tout travail NOUVEAU (cf. `acquire`).
  async function acquireCore(): Promise<PoolSlot> {
    const free = idle.pop()
    if (free) {
      if (Date.now() - free.createdAt > maxAgeMs) {
        await teardownSlot(free)
        return acquireCore()
      }
      return free
    }
    if (all.length + reserved < poolSize) {
      try {
        return await createSlot()
      } catch (e) {
        // Garde-fou — un `createSlot()` en défaut (bootSlot en échec) libère `reserved`
        // (cf. son propre finally) mais ne notifie JAMAIS les `waiters` déjà en file : les deux
        // seuls réveils existants (`release()`/`reclaimSlot()`) ne tournent que pour un slot qui a
        // fini par exister. Sans ce filet, un appelant concurrent déjà en file restait bloqué pour
        // toujours malgré la capacité tout juste libérée. Réveil par NOUVEL ESSAI (la capacité
        // vient de se libérer, le waiter mérite sa chance) plutôt qu'un rejet direct.
        const waiter = waiters.shift()
        if (waiter) acquireCore().then(waiter.resolve, waiter.reject)
        throw e
      }
    }
    return new Promise((resolveWait, rejectWait) => waiters.push({ resolve: resolveWait, reject: rejectWait }))
  }

  async function acquire(): Promise<PoolSlot> {
    if (closed) throw new Error(t('server.browser-already-closed'))
    return acquireCore()
  }

  function release(slot: PoolSlot): void {
    if (closed) {
      // Une requête déjà EN FILE (`waiters`, poussée avant `close()`) reste prioritaire sur ce
      // slot qui se libère — mêmes droits qu'un slot idle normal (branche plus bas), CE slot lui
      // est directement transmis (jamais démonté puis recréé) : `close()` continue de l'attendre
      // (cf. `wakeDrainedIfEmpty`, tant que `waiters` n'est pas vide). Aucun waiter : démonté comme
      // avant, rien à servir de plus sur un moteur fermé.
      const waiter = waiters.shift()
      if (waiter) { waiter.resolve(slot); return }
      teardownSlot(slot).catch(() => {})
      return
    }
    if (!keepAlive) {
      teardownSlot(slot).then(() => {
        const waiter = waiters.shift()
        if (waiter) acquireCore().then(waiter.resolve, waiter.reject)
      }).catch(() => {})
      return
    }
    const waiter = waiters.shift()
    if (waiter) { waiter.resolve(slot); return }
    idle.push(slot)
  }

  // Garde-fou — appelée UNIQUEMENT quand un
  // rendu a franchi `renderTimeoutMs` (cf. renderPage) : le slot est dans un
  // état INCONNU (potentiellement toujours occupé par le `page.evaluate` qui a
  // fait pendre le rendu — Playwright n'offre aucune annulation réelle d'un
  // `evaluate`/`waitForFunction` en vol), donc JAMAIS remis en `idle` comme le
  // ferait `release()` — toujours démonté (`teardownSlot`, qui ferme le
  // contexte : une navigation/exécution en cours dans CE contexte est de facto
  // interrompue, son `page.evaluate` en attente rejette côté Node avec un
  // contexte détruit). Même motif que la branche `!keepAlive` de `release()` :
  // un waiter en file mérite un NOUVEAU slot plutôt que d'attendre indéfiniment
  // celui qu'on vient de sacrifier.
  async function reclaimSlot(slot: PoolSlot): Promise<void> {
    await teardownSlot(slot)
    const waiter = waiters.shift()
    // `acquireCore` (pas `acquire`) — cf. son commentaire : un waiter déjà en file reste servi
    // même après `close()`, ce réveil-ci y compris (un rendu qui atteint `renderTimeoutMs` PENDANT
    // la fermeture du moteur ne doit pas faire perdre son tour à la requête suivante).
    if (waiter) acquireCore().then(waiter.resolve, waiter.reject)
  }

  // Remise à neuf d'un emplacement après chaque rendu, hors du chemin de la réponse : la page quitte
  // le document rendu (ses connexions IndexedDB, minuteurs et requêtes en vol s'arrêtent avec lui),
  // puis tout le stockage de l'origine d'amorçage est effacé — IndexedDB, Cache Storage, service
  // workers, localStorage, cookies. Rend `false` sur un échec ou passé `renderTimeoutMs` : un
  // emplacement qui ne se laisse pas remettre à neuf est démonté, jamais rendu au réservoir.
  async function resetSlot(slot: PoolSlot): Promise<boolean> {
    let timer!: ReturnType<typeof setTimeout>
    const work = (async () => {
      await slot.page.goto('about:blank', { timeout: renderTimeoutMs })
      if (!slot.cdp) slot.cdp = await slot.context.newCDPSession(slot.page)
      await slot.cdp.send('Storage.clearDataForOrigin', { origin: BOOT_ORIGIN, storageTypes: 'all' })
      return true
    })().catch(() => false)
    const delay = new Promise<boolean>(r => { timer = setTimeout(() => r(false), renderTimeoutMs) })
    try {
      return await Promise.race([work, delay])
    } finally {
      clearTimeout(timer)
    }
  }

  async function renderPage(tag: string, options: RenderOptions = {}): Promise<RenderResult> {
    const { props = {}, store, shadowMode = 'open', settleMs = 1000, ssrMode = 'replace', forwardedUrl, forwardedCookie, light: lightRoot = false } = options
    const slot = await acquire()
    // render.forwardOrigin (cf. RenderOptions.forwardedUrl/forwardedCookie et la
    // définition de ForwardOriginCtx) — reposé à CHAQUE rendu (jamais hérité d'un
    // rendu antérieur du MÊME slot pooled, cf. son commentaire) : `null` (proxy
    // désactivé pour CE rendu → 404 sur les chemins non-assets, comme avant) si
    // `forwardedUrl` est absent (prérendu, ou forwardOrigin désactivé/refusé).
    // (SSRF) — défense en profondeur AVANT d'armer le
    // proxy : une cible réseau interne (`isBlockedForwardTarget`) est REFUSÉE
    // ici même, quel que soit le chemin par lequel `forwardedUrl` est arrivé.
    const warnings: string[] = compileWarnings.slice()
    let forwardOrigin: string | null = null
    if (forwardedUrl) {
      // Garde-fou — `new URL(forwardedUrl)` levait ICI, AVANT le try/finally qui relâche le
      // slot (plus bas, `finally { release(slot) }`) : un `forwardedUrl` INVALIDE (jamais validé
      // avant d'arriver ici, cf. RenderOptions.forwardedUrl) faisait perdre l'emplacement de pool
      // pour de bon — jamais relâché, jamais réutilisé. Repli SÛR (comme un forwardedUrl absent),
      // même garde que renderToString.ts pour l'identique scénario (défense en profondeur SSRF).
      try {
        const target = new URL(forwardedUrl).origin
        if (isBlockedForwardTarget(new URL(forwardedUrl).host)) {
          warnings.push(t('server.browser-forward-refused-internal', { tag, host: new URL(forwardedUrl).host }))
        } else {
          forwardOrigin = target
        }
      } catch {
        // URL invalide : traitée comme forwardedUrl absent, aucun proxy armé — MÊME avertissement
        // que renderToString.ts (happy-dom) pour l'identique scénario, resté silencieux ici jusqu'ici.
        warnings.push(t('server.browser-forward-url-invalid', { tag }))
      }
    }
    // Garde-fou — échéance ABSOLUE de CE
    // rendu, posée UNE fois ici (pas une fraîche par appel `fetch()` du proxy,
    // cf. ForwardOriginCtx.signal) : partagée entre le plafond global
    // ci-dessous (`timeoutPromise`) et le `fetch()` proxifié de routeHandler.
    const renderSignal = AbortSignal.timeout(renderTimeoutMs)
    slot.forwardBox.current = forwardOrigin ? { origin: forwardOrigin, cookie: forwardedCookie, signal: renderSignal } : null
    // Nomme CE rendu dans l'avertissement de popup fermée (cf. bootSlot(), écouteur
    // `context.on('page', …)` posé UNE fois à la création du slot, lu à CHAQUE rendu).
    slot.activeTag.current = tag
    // `message` ET `stack` (avant : seulement `message`) : le filtre d'origine du
    // point 3 (plus bas) a besoin de la pile pour distinguer un crash PROJET d'un script TIERS.
    const pageErrors: { message: string; stack: string }[] = []
    // Plafond en nombre ET en taille (cf. PAGE_ERROR_MAX_ENTRIES/PAGE_ERROR_MAX_CHARS
    // ci-dessus) : au-delà, une erreur supplémentaire est silencieusement ignorée (déjà largement
    // assez de matière pour le diagnostic), jamais un tableau ni des messages sans borne.
    const onPageError = (err: any) => {
      if (pageErrors.length >= PAGE_ERROR_MAX_ENTRIES) return
      const msg = String(err?.message || err)
      // `.stack` COMMENCE par le message : un message hostile (des Ko de "x",
      // cf. browser-pageerrors-cap.test.ts) tronqué à `PAGE_ERROR_MAX_CHARS` depuis le DÉBUT
      // coupait la pile AVANT la moindre ligne « at fichier:ligne » — le filtre d'origine (plus
      // bas) ne voyait alors plus jamais aucune ressource projet. On ne garde que les lignes
      // « at … » (tout ce qui suit la première ligne du message), bornées séparément.
      const stackFrames = String(err?.stack || '').split('\n').slice(1).join('\n')
      pageErrors.push({
        message: msg.length > PAGE_ERROR_MAX_CHARS ? msg.slice(0, PAGE_ERROR_MAX_CHARS) : msg,
        stack: stackFrames.length > PAGE_ERROR_MAX_CHARS ? stackFrames.slice(0, PAGE_ERROR_MAX_CHARS) : stackFrames,
      })
    }
    slot.page.on('pageerror', onPageError)
    let slotHealthy = true

    // Garde-fou — `bootRender` porte TOUT le
    // corps du rendu (identique à la version précédente, aucune étape
    // retirée) : c'est SON résultat qui est couru contre le plafond global
    // ci-dessous, plutôt que de laisser le `finally` (qui libère le slot)
    // attendre une étape non bornée. Deux points NON bornés en profitent
    // directement : le `page.evaluate` de montage (~ligne 40 plus bas) et le
    // `fetch()` proxifié de routeHandler (borné, lui, par `renderSignal`
    // ci-dessus — même budget).
    const bootRender = async (): Promise<RenderResult> => {
      await slot.page.goto(BOOT_ORIGIN + BOOT_PATH, { timeout: 30000 })
      // un échec de l'hygiène ci-dessous laisse l'emplacement dans un état inconnu : jamais rendu au
      // réservoir (cf. le `finally` plus bas)
      try {
        // Hygiène entre deux rendus du MÊME emplacement pooled — la navigation
        // remet à zéro le Realm JS, mais pas localStorage/sessionStorage (persistent
        // par origine). Cf. en-tête de fichier, section POOL.
        await slot.page.evaluate(() => {
          try { localStorage.clear() } catch { /* ignore */ }
          try { sessionStorage.clear() } catch { /* ignore */ }
        })
        // Cookies de contexte, MÊME hygiène que localStorage/sessionStorage ci-dessus
        // (un slot pooled sert PLUSIEURS rendus successifs, potentiellement pour des
        // requêtes/utilisateurs différents) : on retire D'ABORD tout cookie posé pour
        // l'origine FACTICE d'amorçage par un rendu ANTÉRIEUR de ce même slot, puis on
        // repose ceux du rendu COURANT (s'il y en a). Domaine = hôte de l'origine
        // FACTICE (`mjs-render.invalid`), PAS celui de l'origine réelle : la page ne
        // navigue JAMAIS vers cette dernière (cf. en-tête de fichier, section
        // AMORÇAGE) — des cookies qui y seraient scopés seraient invisibles à
        // `document.cookie` ET jamais attachés par Chromium aux fetch relatifs de la
        // page (qui ciblent tous `mjs-render.invalid`). Ceci couvre la visibilité
        // `document.cookie` CÔTÉ PAGE ; le PROXY lui-même (routeHandler) transmet le
        // cookie indépendamment, en-tête HTTP explicite sur son propre fetch Node.
        // Sans filtre de domaine : le contexte n'appartient qu'à cet emplacement et la page n'atteint
        // que l'origine d'amorçage. La forme filtrée effaçait TOUT puis réinjectait les autres cookies,
        // et c'est cette réinjection qui échouait sur un cookie invalide.
        await slot.context.clearCookies()
        const cookies = forwardedCookie ? visitorCookies(forwardedCookie) : []
        if (cookies.length > 0) await setCookies(slot.context, cookies)
      } catch (e) {
        slotHealthy = false
        throw e
      }
      await slot.page.waitForFunction(() => (window as any).__mjsBootDone === true, undefined, { timeout: 10000 })

      // CORRECTIF — `Object.assign` pose des
      // propriétés PLATES sur toute clé non encore déclarée (aucun accesseur en
      // attente) : un module chargé APRÈS coup qui écrit cette clé ne notifierait
      // alors jamais rien. Seed clé par clé via `_storeSet` (crée l'accesseur au
      // passage) — aucun composant monté à ce stade (`document.createElement`
      // n'intervient que plus bas), donc la notification est sans abonné, sans risque.
      // CORRECTIF (canal d'ENTRÉE) — `__mjsLang` doit
      // rester une clé store CACHÉE (cf. `_storeDeclare(keys, true)` côté
      // réhydratation client, mjs_store_globals.ts:242-269) même quand elle
      // arrive par `options.store` : la PRÉ-déclarer non-énumérable AVANT
      // `_storeSet`, sinon celui-ci l'auto-déclare ÉNUMÉRABLE faute d'accesseur
      // existant — et resterait ainsi visible pour de bon (`Object.keys(µ.store)`,
      // `{for k in $$}`, `JSON.stringify(µ.store)` exécutés côté serveur).
      if (store && Object.keys(store).length > 0) {
        await slot.page.evaluate((s: any) => {
          const core = (window as any).__mjsCore
          if (Object.prototype.hasOwnProperty.call(s, '__mjsLang') && !Object.prototype.hasOwnProperty.call(core.store, '__mjsLang')) {
            core._storeDeclare(['__mjsLang'], true)
          }
          for (const k in s) { if (Object.prototype.hasOwnProperty.call(s, k)) { core._storeSet(k, s[k]) } }
        }, store)
      }

      // Nom de prop validé AVANT concaténation dans le HTML final retourné (sinon
      // XSS réfléchie possible via une clé forgée, cf. escapeAttr plus bas) ; les
      // VALEURS posées identiquement à renderToString.ts (root-props.ts : chacune en
      // attribut, celles que ce texte ne redonne pas EN PLUS typées dans `mjs-props`
      // — même contrat serveur/client). Le montage lui-même passe par `setAttribute`
      // (DOM, pas de concaténation HTML) : aucun risque d'injection à cette étape,
      // seule la reconstruction du `html` final (plus bas) doit échapper.
      const { attrs, rejected } = rootProps(props)
      for (const k of rejected) warnings.push(t('server.browser-prop-invalid', { keyJson: JSON.stringify(k) }))

      const mounted = await slot.page.evaluate(async ({ tag, attrs, lightRoot }: any) => {
        const core = (window as any).__mjsCore
        // µ.Autoloader n'est du cœur qu'en `js: 'split'` : un fichier unique (`js: 'bundle'`) a
        // déjà défini TOUS les composants du projet à son évaluation, il n'y a rien à charger —
        // le test `customElements.get` juste en dessous reste le seul verdict.
        if (core.Autoloader) await core.Autoloader.load(tag)
        const cls: any = customElements.get(tag)
        if (!cls) return { ok: false }
        // Racine en mode léger (cf. `RenderOptions.light`) : drapeau posé sur la CLASSE avant
        // `createElement` — le constructeur décide là, et l'attribut posé juste après y arriverait
        // trop tard. L'attribut voyage quand même dans le HTML servi : c'est lui que lit le client.
        if (lightRoot) cls.mjsLight = true
        const el = document.createElement(tag)
        for (const k in attrs) el.setAttribute(k, attrs[k])
        if (lightRoot) el.setAttribute('mjs-light', '')
        // branchement : `connectedCallback` (mjs_element.ts) lit les props typées (`mjs-props`) — le chemin du client
        document.body.appendChild(el)
        return { ok: true }
      }, { tag, attrs: { ...attrs }, lightRoot })
      if (!mounted.ok) {
        throw new Error(t('server.browser-component-not-registered', { tag }))
      }

      const settled: boolean = await slot.page.evaluate(({ maxMs }: any) => {
        return (window as any).__mjsSsr.settleRender(document.body.firstElementChild, maxMs)
      }, { maxMs: settleMs })
      if (!settled) {
        // une requête de µload encore en vol (runtime/mjs_load.ts, `µ._ssrLoad(1)` : ses adresses) : l'avertissement la nomme
        const inFlight: string[] = await slot.page.evaluate(() => { const c = (window as any).__mjsCore; return c && typeof c._ssrLoad === 'function' ? c._ssrLoad(1) : [] })
        warnings.push(inFlight.length ? t('server.browser-load-not-settled', { tag, settleMs, addresses: inFlight.join(', ') }) : t('server.browser-not-settled', { tag, settleMs }))
      }
      // une valeur dérivée qui attend dont la demande a échoué pendant le rendu (runtime/mjs_await_derived.ts, `µ._ssrAwait(2)`, en
      // développement) : la page part en attente, sans cette valeur, et le navigateur refait la demande ; le serveur l'écrit dans sa console
      const failed: any[] = await slot.page.evaluate(() => { const c = (window as any).__mjsCore; return (c && typeof c._ssrAwait === 'function' && c._ssrAwait(2)) || [] })
      for (const r of failed) warnings.push(t('server.ssr-derived-await-failed', { tag: r.tag, name: r.name, message: r.message }))

      const modeMap: Record<string, string> = { markers: 'a', positional: 'b', diff: 'c' }
      const hydrateMode = modeMap[ssrMode]

      // (mode `csp`) — DEUX passages : `mjsSsrCollectCss` (lecture seule) donne le CSS de
      // chaque shadow DANS L'ORDRE, `writeHashedAsset` (côté Node, seul endroit où fs existe)
      // calcule les URLs hashées correspondantes, `mjsSsrPrepareAndSerialize` les repose ensuite
      // en `<link>` au MÊME ordre. `csp: false` (défaut) : `cssUrls` reste `undefined`, chemin
      // INCHANGÉ (`<style>` en ligne comme avant).
      // Hors mode strict, même passage pour les feuilles PARTAGÉES : celles que la règle de
      // render-outputs.ts désigne (répétées assez de fois pour que le surcoût compte) reçoivent
      // une URL, les autres une chaîne vide — la page les laisse en `<style>` en ligne.
      let cssUrls: string[] | undefined
      const write = (c: { css: string; tag: string }): string => writeRenderSheet(workspace.assetsDir, bundler.urlPrefix, c.tag, c.css)
      const cssList: { css: string; tag: string }[] = await slot.page.evaluate(() => {
        return (window as any).__mjsSsr.mjsSsrCollectCss(document.body.firstElementChild)
      })
      if (config.csp === true) {
        // nom de fichier par BALISE, comme le moteur happy-dom (renderToString.ts) : une feuille se
        // reconnaît dans le dossier de sortie sans avoir à l'ouvrir
        cssUrls = cssList.map(write)
      }
      else {
        const count = new Map<string, number>()
        for (const c of cssList) if (c.tag.startsWith('shared-')) count.set(c.css, (count.get(c.css) ?? 0) + 1)
        const bound = sheetsToBind(count)
        if (bound.size > 0) cssUrls = cssList.map(c => c.tag.startsWith('shared-') && bound.has(c.css) ? write(c) : '')
      }

      const serialized = await slot.page.evaluate(({ mode, urls }: any) => {
        return (window as any).__mjsSsr.mjsSsrPrepareAndSerialize(document.body.firstElementChild, mode, urls)
      }, { mode: hydrateMode, urls: cssUrls })

      // même correctif que renderToString.ts (serializeGlobal) : `__mjsLang`
      // (clé store CACHÉE, non-énumérable) est absente de `JSON.stringify(store)`
      // PAR CONSTRUCTION — on la rajoute EXPLICITEMENT (accès direct par nom,
      // insensible à l'énumérabilité) sinon un rendu SSR dans une langue non par
      // défaut n'est jamais réhydraté côté client. `Object.assign` ne copie que
      // les clés énumérables de `store` (computed déjà déballés par le getter).
      const storeJson: string | null = await slot.page.evaluate(() => {
        try {
          const core  = (window as any).__mjsCore
          const store = core.store || {}
          const out   = (store.__mjsLang !== undefined) ? Object.assign({}, store, { __mjsLang: store.__mjsLang }) : store
          // les données lues par µload pendant le rendu (runtime/mjs_load.ts), même balise, clé `__mjsLoad` ; les valeurs dérivées qui attendent,
          // arrivées pendant le rendu (runtime/mjs_await_derived.ts, `µ._ssrAwait()`), clé `__mjsAwait`
          const read       = typeof core._ssrLoad === 'function' ? core._ssrLoad() : null
          const values     = typeof core._ssrAwait === 'function' ? core._ssrAwait() : null
          const withClause = read ? Object.assign({}, out, { __mjsLoad: read }) : out
          return JSON.stringify(values ? Object.assign({}, withClause, { __mjsAwait: values }) : withClause)
        } catch { return null }
      })

      // (graine i18n) — ce moteur ne pose PAS `µ._isServer` (cf. en-tête de
      // fichier) : `_ensure()` y fetche pour de vrai, `µ._i18nCache` porte donc de
      // VRAIES données résolues (`entry.data`), contrairement au moteur happy-dom
      // (qui, lui, s'appuie sur `µ._i18nUsed`, cf. renderToString.ts). Langue
      // effective = `µ.store.__mjsLang` si posée, sinon le défaut du manifeste.
      // CORRECTIF — `sections` regroupée PAR LANGUE RÉELLE de chaque
      // entrée du cache (`{lang:{section:…}}`), plus seulement celles de la langue
      // effective : un fetch de REPLI (`_ensure(defLang, section)`, section absente
      // de la langue courante) pose son entrée sous `defLang/section` dans
      // `µ._i18nCache` — l'ancien filtre (`parts[0] === lang`) l'écartait TOUJOURS,
      // la graine sortait sans lui alors que le fetch avait pourtant eu lieu. Même
      // forme de balise que le moteur happy-dom (renderToString.ts).
      // CORRECTIF — le repli de `_ensure` (mjs_i18n.ts, § Repli de
      // section) pose DEUX entrées pour une MÊME donnée : `defLang/section` (le vrai fetch) ET
      // `lang/section` (alias, même `entry.data`, posé pour que `_mjs_mountReal` retrouve une entrée
      // sous la clé qu'il a demandée). Semer les DEUX étiquetait `lang` comme traduite alors
      // qu'aucun fichier n'existe pour elle (`{ en: { panier }, fr: { panier } }` alors que seul
      // `fr/panier.yml` existe) — le client réhydraté croyait `en` déjà résolue et n'affichait
      // JAMAIS l'avertissement dev de repli. Une entrée n'est retenue que si le manifeste a un
      // chemin RÉEL pour ce couple langue/section (`core._i18nData.sections[entryLang]
      // [section]`) : l'alias de repli n'en a pas sous SA langue (celle qui manquait), seule
      // l'entrée `defLang/section` (qui, elle, en a un) passe le filtre.
      // clés racine lues par la page (`µ.t`, cf. i18n-seed-root.ts) : fonction évaluée dans la page par son texte
      // (`evaluate` d'une expression n'est pas arrêté par la CSP de la page)
      // un relevé qui échoue ne fait pas échouer le rendu, mais il se dit : sans lui la graine sort sans ses textes racine
      // plus les surcharges des libellés du framework (`mjs.<groupe>.<clé>`) de la langue du rendu, comme le moteur happy-dom :
      // `µ._mjs_label` les lit sans les noter, et sans elles la reprise, qui dessine avant l'arrivée du fichier de langue, remplaçait
      // les textes du serveur par les libellés par défaut
      let rootPath: any = null
      try {
        rootPath = await slot.page.evaluate(`(function(core) {
          var lang = (core.store && core.store.__mjsLang !== undefined) ? core.store.__mjsLang : (core._i18nData && core._i18nData.default)
          var used = Object.assign({}, core._i18nUsedRoot)
          if (lang) { used[lang] = Object.assign({ mjs: true }, used[lang]) }
          return (${buildSeedRoot.toString()})(used, core._i18nLangs)
        })(window.__mjsCore)`)
      }
      catch (e: any) { warnings.push(t('server.browser-scan-root-failed', { tag, err: String(e?.message ?? e).split('\n')[0] })) }
      const i18nJson: string | null = await slot.page.evaluate((root: any) => {
        try {
          const core = (window as any).__mjsCore
          const lang = (core.store && core.store.__mjsLang !== undefined) ? core.store.__mjsLang : (core._i18nData && core._i18nData.default)
          if (!lang || !core._i18nCache) { return null }
          const sections: Record<string, any> = {}
          let any = false
          core._i18nCache.forEach((entry: any, key: string) => {
            if (!entry || entry.data == null) { return }
            const parts = key.split('/')
            const entryLang = parts[0], section = parts[1]
            // table des sections d'une langue : dans le FICHIER DE LANGUE chargé par le
            // runtime (`µ._i18nLangs`), plus dans le manifeste.
            const lang = core._i18nLangs && core._i18nLangs[entryLang]
            if (!lang || !lang.sections || !lang.sections[section]) { return } // alias de repli (pas de fragment sous SA langue) : jamais semé
            if (!sections[entryLang]) { sections[entryLang] = {} }
            sections[entryLang][section] = entry.data
            any = true
          })
          if (!any && !root) { return null }
          const seed: any = { lang, sections }
          if (root) { seed.root = root }
          return JSON.stringify(seed)
        } catch { return null }
      }, rootPath)

      // Une `pageerror` (exception NON interceptée par la page, cf. `onPageError`
      // ci-dessus) était jusqu'ici rangée dans `warnings` sans jamais faire échouer CE rendu :
      // un composant qui lève au montage (`µmount`, top-level du <script>…) écrivait quand même
      // sa page comme un succès. Même contrat que `server.ssr-component-not-registered` : ce
      // rendu doit rejeter (prerender.ts la marque alors `fatal`, supprime le fichier périmé).
      // MAIS toute `pageerror`, sans filtre, faisait aussi échouer un composant
      // SAIN dont le montage injecte un script TIERS (widget, analytics…) qui lève de son côté, sans
      // rapport avec le rendu MJS. N'est fatale qu'une pageerror dont la pile référence une
      // ressource DU PROJET (bundle/chunks servis sous `bundler.urlPrefix`, ou `BUNDLE_PATH` — cf.
      // en-tête de fichier) OU qui coïncide avec le crash structurel détecté (`µ._fatalErrors`,
      // mjs_element.ts `_mjs_catchError`) ; les autres restent des avertissements (journal), jamais un
      // échec de rendu.
      const hadFatalFlag: boolean = await slot.page.evaluate(() => {
        const core = (window as any).__mjsCore
        return !!(core && core._fatalErrors)
      })
      // Une pile VIDE (`throw 'chaîne'`, valeur sans `.stack`) ne
      // référence AUCUNE ressource, ni projet ni tiers : `isProjectStack` la jugeait donc jamais
      // fatale, page écrite intacte. Ne pouvant l'attribuer à un tiers, elle compte PAR PRUDENCE
      // comme venant du projet — même contrat conservateur que le signal structurel `_fatalErrors`.
      const isProjectStack = (stack: string): boolean =>
        !/^\s*at\s/m.test(stack) || (!!bundler.urlPrefix && stack.includes(bundler.urlPrefix)) || stack.includes(BUNDLE_PATH)
      const pageErrorMsgs = pageErrors.map(err => t('server.browser-error-page', { tag, err: err.message }))
      for (const m of pageErrorMsgs) warnings.push(m)
      const fatalPageErrors = pageErrors.filter(err => hadFatalFlag || isProjectStack(err.stack))
      if (fatalPageErrors.length > 0) {
        throw new Error(fatalPageErrors.map(err => t('server.browser-error-page', { tag, err: err.message })).join(' | '))
      }

      // (mode `csp`) — même correctif que renderToString.ts : le flag d'hydratation ne
      // passe plus par un `<script>` inline mais par un attribut du nœud racine quand `csp: true`
      // (`csp: false`, défaut : chemin INCHANGÉ, script inline comme avant).
      let attrsStr = Object.entries(attrs).map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join('')
      // racine légère : l'attribut posé sur l'élément monté (cf. le montage plus haut) doit se
      // retrouver dans la chaîne SERVIE — c'est lui que lit le client au remontage
      if (lightRoot) attrsStr += ' mjs-light'
      if (hydrateMode && config.csp === true) {
        attrsStr += ` data-mjs-ssr-hydrate="${hydrateMode}"`
      }
      // balisage rendu par le serveur : marqué pour rester peint jusqu'au premier rendu client (cf.
      // `mjsSsrMarkTree`, qui couvre tout le reste de l'arbre). La racine porte l'attribut par sa
      // chaîne d'attributs, seule source de sa balise sérialisée.
      attrsStr += ' mjs-ssr'
      let inner = serialized.inner as string
      // shadowMode:'closed' explicite — honore l'option (parité avec renderToString.ts)
      // en réécrivant l'ATTRIBUT ÉMIS (le shadow réel de CETTE page reste 'open', cf.
      // en-tête de fichier — getHTML() en a besoin ; seule la chaîne SERVIE change).
      if (!serialized.light && shadowMode === 'closed') {
        inner = inner.replace('shadowrootmode="open"', 'shadowrootmode="closed"')
        warnings.push(t('server.browser-shadow-closed', { tag }))
      }
      const html = `<${tag}${attrsStr}>${inner}</${tag}>`

      // `html.includes('mjs-fatal-error')` = FAUX POSITIF : une page dont la
      // PROSE cite littéralement cette classe (aucun crash) échouait quand même. Signal STRUCTUREL
      // désormais : le compteur posé par `_mjs_catchError` (mjs_element.ts, `µ._fatalErrors`, incrémenté
      // SEULEMENT quand l'overlay fatal est réellement construit) relu via `window.__mjsCore` (fiable
      // même en build minifié où `window.µ` n'est pas exposé, cf. en-tête de fichier) ; à défaut, un
      // ÉLÉMENT réel `.mjs-fatal-error` dans le DOM (jamais un test de texte).
      const hasFatalOverlay: boolean = await slot.page.evaluate(() => {
        const core = (window as any).__mjsCore
        if (core && core._fatalErrors) return true
        return !!(document.querySelector && document.querySelector('.mjs-fatal-error'))
      })
      if (hasFatalOverlay) {
        throw new Error(t('server.browser-error-not-handled', { tag }))
      }

      const sharedScript = buildSharedScript(storeJson) + buildSharedScript(i18nJson, '__mjs_i18n')
      const hydrateScript = (hydrateMode && config.csp !== true) ? '<script>window.__mjs_ssrHydrate=' + JSON.stringify(hydrateMode) + '</' + 'script>' : ''

      return {
        html,
        shadowHtml: serialized.rawShadow,
        css: serialized.css,
        light: serialized.light,
        sharedScript,
        hydrateScript,
        warnings,
      }
    }

    // Course contre le plafond global. `bootPromise` catchée SÉPARÉMENT (ligne
    // suivante) : si `bootRender()` finit par rejeter APRÈS que le timeout a
    // déjà gagné la course (Playwright n'annule RIEN réellement en vol — cf.
    // `reclaimSlot` — l'exécution abandonnée continue en tâche de fond jusqu'à
    // ce que son contexte soit refermé), ce rejet reste géré ici plutôt que de
    // devenir un unhandledRejection (fatal par défaut sur ce Node ≥20).
    const bootPromise = bootRender()
    bootPromise.catch(() => { /* déjà géré par la course ci-dessous, ou par reclaimSlot si elle l'a perdue */ })
    let timedOut = false
    let renderTimer: ReturnType<typeof setTimeout>
    const timeoutPromise = new Promise<never>((_, reject) => {
      renderTimer = setTimeout(() => {
        timedOut = true
        reject(new Error(t('server.browser-render-timeout', { tag, renderTimeoutMs })))
      }, renderTimeoutMs)
    })

    try {
      return await Promise.race([bootPromise, timeoutPromise])
    } finally {
      clearTimeout(renderTimer!)
      slot.page.off('pageerror', onPageError)
      // Chemin nominal (rendu dans les temps) : remise à neuf (cf. `resetSlot`) puis
      // `release()` habituel — en tâche de fond, la réponse n'attend pas ; seul le rendu suivant
      // sur CE slot attend qu'il soit propre. Remise à neuf en échec, hygiène de début de rendu en
      // échec ou chemin timeout : JAMAIS `release()` — `reclaimSlot()` (cf. son commentaire : état
      // du slot inconnu, ne doit jamais revenir en `idle`).
      // `.catch` : un échec de démontage (best-effort, cf. `teardownSlot`) ne
      // doit jamais faire déborder CE `finally`.
      if (timedOut || !slotHealthy) {
        reclaimSlot(slot).catch(() => {})
      } else {
        resetSlot(slot).then((clean) => clean ? release(slot) : reclaimSlot(slot)).catch(() => {})
      }
    }
  }

  async function close(): Promise<void> {
    closed = true
    // Les requêtes déjà EN FILE (`waiters`) ne sont PLUS rejetées ici : chacune a été acceptée
    // AVANT cette fermeture (`acquire()` refuse toute NOUVELLE demande dès `closed`, cf. son
    // propre garde) — elle mérite le même sort qu'un rendu déjà ACTIF (cf. plus bas) : servie
    // jusqu'au bout dès qu'un emplacement se libère (`release`/`reclaimSlot`, qui continuent de la
    // servir même moteur fermé, cf. leur commentaire), jamais arrachée. `close()` l'attend au même
    // titre (cf. la condition plus bas et `wakeDrainedIfEmpty`).
    // Slots INACTIFS (personne ne rend dessus, ni personne en file derrière — les deux ne
    // coexistent jamais, `release()` sert toujours un waiter en priorité) : démontés tout de
    // suite, même chemin que le recyclage habituel (`teardownSlot`, qui ferme aussi le navigateur
    // si plus rien ne l'utilise).
    await Promise.all(idle.splice(0).map(slot => teardownSlot(slot)))
    // Slots ACTIFS restants (un rendu est en cours dessus, cf. `acquire`/`renderPage`), emplacements
    // EN COURS DE DÉMARRAGE (`reserved`, cf. `createSlot` — une invalidation en rafale peut fermer
    // ce moteur pendant que la TOUTE PREMIÈRE requête qui l'utilise est encore en train de lancer
    // son Chromium), ET requêtes déjà EN FILE (`waiters`, cf. plus haut) — jamais arrachés : ça
    // romprait une requête pourtant légitime, soit en plein `page.evaluate()` (« Target page,
    // context or browser has been closed »), soit en lui faisant perdre la course contre un
    // navigateur refermé sous elle pendant sa création, soit en la rejetant alors qu'elle attendait
    // juste un emplacement déjà promis (constaté SYSTÉMATIQUE dans les trois cas, pas une simple
    // fenêtre étroite). `release()`/`reclaimSlot()` démontent les slots ACTIFS proprement (même
    // `teardownSlot` — `closed` posé ci-dessus les fait bifurquer directement vers ce chemin, sauf
    // waiter en attente, cf. leur propre garde) dès la fin NATURELLE de leur rendu, bornée par
    // `renderTimeoutMs` au pire ; `createSlot` fait de même pour un slot en cours de DÉMARRAGE
    // (jamais démonté au nom d'une fermeture déjà commencée, cf. son propre commentaire) — on
    // attend cette fin plutôt que de forcer.
    if (all.length > 0 || reserved > 0 || waiters.length > 0) await new Promise<void>(resolve => { drainedWaiters.push(resolve) })
    // Filet — un navigateur lancé (`getBrowser()`) dont AUCUN slot n'a fini de s'amorcer (ex.
    // `newContext()` en échec juste après le lancement, cf. `bootSlot`) n'est raccroché à aucun
    // slot de `all`/`idle` : `closeBrowserIfIdle()` (déclenché ci-dessus par chaque
    // `teardownSlot`) ne le voit alors jamais. Fermé ici quand même.
    if (browserPromise) {
      const p = browserPromise
      browserPromise = null
      // `p` peut ne JAMAIS se régler : son lancement EST borné (`boundedStart` plus haut), mais la
      // résolution du moteur qui le précède (`resolveBrowserEngine`, un `import('playwright')`) ne
      // l'était pas — `close()` attendait alors à vie, même moteur déjà en cours de fermeture.
      // Seule l'ATTENTE du navigateur est bornée ici : sa fermeture a déjà sa propre borne
      // (`closeBrowser`). Imbriquées, les deux minuteurs sonnaient pour un seul navigateur muet
      // — deux avertissements, le premier accusant à tort un lancement bloqué. Un navigateur qui
      // finit par arriver APRÈS l'abandon est quand même refermé, en tâche de fond — jamais de
      // Chromium orphelin (même motif que `free` dans `boundedStart`).
      let timer!: ReturnType<typeof setTimeout>
      const ABANDON = Symbol('abandon')
      const b       = await Promise.race([
        p.catch(() => null),
        new Promise<typeof ABANDON>(r => { timer = setTimeout(() => r(ABANDON), closeTimeoutMs) }),
      ])
      clearTimeout(timer)
      if (b === ABANDON) {
        console.warn(t('server.browser-closing-wait-browser-too-long', { ms: closeTimeoutMs }))
        p.then((late) => closeBrowser(late)).catch(() => { /* best-effort */ })
      }
      else if (b) await closeBrowser(b)
    }
    // Même famille : `bundler.close()` termine le réservoir de travailleurs PARTAGÉ (cf.
    // bundler/index.ts) — une terminaison qui ne se règle pas retenait `close()` à vie, donc aussi
    // l'arrêt de `mjs dev` et la fin d'un prérendu. Bornée et signalée : l'abandon rend la main au
    // reste de l'arrêt (nettoyage du dossier de compilation ci-dessous), sans prétendre que le
    // réservoir est éteint.
    await boundedClose(() => closeBundler(), 'server.browser-closing-bundler-too-long')
    // dossier de travail de CETTE compilation (temporaire en `js: 'bundle'`, cf. plus haut)
    workspace.cleanup()
  }

  return { renderPage, close, bundler }
}
