#!/usr/bin/env node
/**
 * Home-page visual QA harness (dev tool, not part of the offline test gate).
 *
 * What it does: mounts the REAL `TradingApp` from `lib/client.js` in headless
 * Chrome, served by the REAL `ApiRoutes` over a copy of the market cache that
 * already sits in `~/.dsh/trading-mode`. The panel therefore draws the user's own
 * symbols with real quotes — no placeholder markup, no hand-written HTML.
 *
 * Why a committed fixture: a layout change can only be reviewed against a render
 * that can be produced again. Previous rounds built these mounts in `/tmp` and
 * lost them; this one is reproducible from the repository alone.
 *
 * Output, under `qa-out/` (gitignored):
 *   home-<width>-<lang>-<theme>.png   the screenshot
 *   metrics-<width>-<lang>-<theme>.json  measurements: card boxes, column overflow,
 *                                        clipped text, and the vertical GAPS between
 *                                        home sections (the blank-band detector)
 * and the same measurements as a compact table on stdout.
 *
 * Usage:
 *   node scripts/qa-home.mjs                                  # the full matrix
 *   node scripts/qa-home.mjs --width 1440 --lang zh --theme light
 *   node scripts/qa-home.mjs --probe '.tm-vs,.tm-card--overview .tm-chips'
 *   node scripts/qa-home.mjs --keep-server                # print the URL, wait for a key
 *   node scripts/qa-home.mjs --open detail                # the row's detail page, not the home view
 *
 * Chrome is located from $QA_CHROME, else the standard macOS path.
 */

import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { FileCachePersist } from '../lib/trading/persist.js'
import { StockUniverse } from '../lib/trading/universe.js'
import { MarketDataService } from '../lib/trading/service.js'
import { ApiRoutes } from '../lib/trading/api.js'
import { makeWatchlistItem } from '../lib/trading/watchlist.js'
import { setAllowUnfencedLoopback } from '../lib/trading/config.js'
import { buildBriefInput, localBrief, normalizeBrief } from '../lib/trading/ai.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const OUT = process.env.QA_OUT || path.join(ROOT, 'qa-out')
const FIXTURE_HOME = path.join(OUT, 'fixture-home')
const USER_ID = 'qa-fixture-user'

/** The user's real watchlist, in the order the panel shows it (2026-11-30 screenshot). */
const WATCHLIST = ['GOOGL', 'SOXX', 'SCHG', 'VGT', 'VXUS', 'VTI', 'VOO', 'LLY', 'SCHD', 'UBER', 'AAPL']

/** The month key of `n` months before the run day (YYYY-MM). */
function monthsAgo(n) {
  const d = new Date()
  const m = new Date(d.getFullYear(), d.getMonth() - n, 1)
  return `${m.getFullYear()}-${String(m.getMonth() + 1).padStart(2, '0')}`
}

/** A plausible held book, so the 持仓/Held paths and the account card are exercised. */
// Recurring buys render as a card of their own, so the fixture carries plans too.
// The numbers are arbitrary demo values on purpose: this file is committed to a
// public repo, and a fixture is not the place for anyone's real allocation.
const DCA_PLANS = [
  { symbol: 'VTI', market: 'US', amount: 150, day: 1, lastMonth: '' },
  { symbol: 'VXUS', market: 'US', amount: 50, day: 15, lastMonth: '' },
  { symbol: 'SOXX', market: 'US', amount: 100, day: 28, lastMonth: '' },
  // One plan that has quietly sat out three months, so the chip's "how many
  // months behind" path is on screen. Relative to the run day: a literal month
  // would read differently every time the fixture ages.
  { symbol: 'SCHG', market: 'US', amount: 80, day: 10, lastMonth: monthsAgo(3) },
  // A plan for a symbol that is not in the watchlist: recording a buy for it must
  // not vanish silently, so the row has to offer to add the symbol instead.
  { symbol: 'AAON', market: 'US', amount: 60, day: 20, lastMonth: '' },
]

const POSITIONS = {
  VTI: { price: 231.4, shares: 12 },
  VOO: { price: 549.2, shares: 4 },
  GOOGL: { price: 262.1, shares: 9 },
  VGT: { price: 61.8, shares: 30 },
  UBER: { price: 71.4, shares: 15 },
  SCHD: { price: 27.9, shares: 40 },
}

/** Armed alert plans, so the alert chips and the alert log are exercised. */
const ALERTS = {
  AAPL: { below: 250 },
  GOOGL: { above: 260 },
  UBER: { move: 5 },
}

const WIDTHS = [1440, 1180, 900, 640]
const LANGS = ['zh', 'en']
const THEMES = ['light', 'dark']

// ------------------------------------------------------------------------ args

const argv = process.argv.slice(2)
// Each filter accumulates: `--width 1440 --width 640` and `--width 1440,640`
// both mean two widths. Taking the last value silently shrank a whole matrix to
// one column, and a run that renders one width still reports "all variants".
const opts = {
  widths: [],
  height: null,
  langs: [],
  themes: [],
  probe: '',
  symbol: '',
  open: '',
  broken: false,
  search: '',
  keepServer: false,
  serveOnly: false,
  audit: false,
  earnings: null,
  help: false,
}
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i]
  if (arg === '--width') opts.widths.push(...String(argv[++i]).split(',').map(Number).filter((n) => n > 0))
  else if (arg === '--height') opts.height = Number(argv[++i])
  else if (arg === '--lang') opts.langs.push(...String(argv[++i]).split(',').filter(Boolean))
  else if (arg === '--theme') opts.themes.push(...String(argv[++i]).split(',').filter(Boolean))
  else if (arg === '--probe') opts.probe = argv[++i]
  else if (arg === '--symbol') opts.symbol = String(argv[++i] || '').trim().toUpperCase()
  else if (arg === '--open') {
    const value = argv[++i]
    if (/^(cost|sell|detail|realized|more|scroll)$/.test(String(value))) opts.open = value
    else opts.help = true
  }
  else if (arg === '--search') opts.search = argv[++i]
  else if (arg === '--broken') opts.broken = true
  else if (arg === '--keep-server') opts.keepServer = true
  else if (arg === '--audit') opts.audit = true
  else if (arg === '--earnings') {
    const parts = String(argv[++i] || '').split(':')
    if (parts[0] && parts[1]) {
      opts.earnings = { symbol: parts[0].toUpperCase(), date: parts[1], session: parts[2] || 'after-hours' }
    } else {
      opts.help = true
    }
  }
  else if (arg === '--serve-only') opts.serveOnly = true
  else if (arg === '--help' || arg === '-h') opts.help = true
  else {
    console.error(`qa-home: unknown argument ${arg}`)
    console.error('usage: node scripts/qa-home.mjs [--broken] [--width N] [--height N] [--lang zh|en] [--theme light|dark] [--probe CSS] [--open cost|sell|detail|realized|more|scroll] [--search TEXT] [--symbol TICKER] [--audit] [--earnings SYM:YYYY-MM-DD:session] [--keep-server] [--serve-only]')
    process.exit(2)
  }
}
if (opts.help) {
  console.log('see the header comment of scripts/qa-home.mjs')
  process.exit(0)
}
const widths = opts.widths.length ? opts.widths : WIDTHS
const langs = opts.langs.length ? opts.langs : LANGS
const themes = opts.themes.length ? opts.themes : THEMES

// ------------------------------------------------------------------ fixture data

/**
 * Copy the live market cache / universe / settings into a private fixture home.
 * The harness must never write the user's real files, and a run must not depend
 * on what the upstream providers happen to answer today.
 */
/**
 * Breaks a few cache entries on purpose. Every screen has to survive a cache that
 * came back half-written — a field dropped, a number turned into a string, a list
 * replaced by an object — because that is what a rate-limited or interrupted fetch
 * leaves behind. `--broken` runs the panel against exactly that.
 */
function corruptCache(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  const entries = raw && typeof raw === 'object' && raw.entries ? raw.entries : raw
  // A key that no longer matches the cache shape must fail loudly: a sabotage
  // fixture that sabotages nothing is worse than no fixture at all.
  const missed = []
  const put = (key, mutate) => {
    const entry = entries[key]
    if (!entry || typeof entry !== 'object') {
      missed.push(key)
      return
    }
    mutate(entry)
  }
  // The corrupted entries must stay authoritative too, or the next fetch repairs
  // them and the run proves nothing: pin them fresh with a week of TTL.
  const pin = (key) => {
    const entry = entries[key]
    if (!entry || typeof entry !== 'object') return
    entry.storedAt = Date.now()
    entry.ttl = 7 * 24 * 3600 * 1000
  }
  put('quote:US:GOOGL', (entry) => {
    if (entry.value) {
      delete entry.value.price
      delete entry.value.change
      delete entry.value.timestamp
    }
  })
  put('quote:US:SOXX', (entry) => {
    if (entry.value) {
      entry.value.change = '2.86'
      entry.value.changePct = null
      entry.value.volume = 'many'
    }
  })
  put('quote:US:VTI', (entry) => {
    if (entry.value) entry.value.price = null
  })
  put('quote:US:AAPL', (entry) => {
    if (entry.value) entry.value.timestamp = null
  })
  // Profile entries are keyed without a market segment, unlike quotes and news.
  put('profile:GOOGL', (entry) => {
    if (entry.value) {
      entry.value.sectors = {}
      entry.value.description = null
      entry.value.ratings = []
    }
  })
  put('news:US:GOOGL', (entry) => {
    entry.value = 'oops'
  })
  for (const key of ['quote:US:GOOGL', 'quote:US:SOXX', 'quote:US:VTI', 'quote:US:AAPL', 'profile:GOOGL', 'news:US:GOOGL']) {
    if (entries[key]) pin(key)
    else missed.push(key)
  }
  if (missed.length) throw new Error(`qa-home: the cache no longer holds ${missed.join(', ')} — the --broken run would prove nothing`)
  fs.writeFileSync(file, JSON.stringify(raw))
}

function seedFixtureHome() {
  const sourceDir = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'trading-mode')
  const targetDir = path.join(FIXTURE_HOME, 'trading-mode')
  fs.mkdirSync(targetDir, { recursive: true })
  for (const file of ['market-cache.json', 'universe.json', 'settings.json']) {
    const from = path.join(sourceDir, file)
    if (!fs.existsSync(from)) continue
    fs.copyFileSync(from, path.join(targetDir, file))
  }
  if (!fs.existsSync(path.join(targetDir, 'market-cache.json'))) {
    console.error(`qa-home: no market cache at ${from}; run the panel once (or point DSH_HOME at a home that has one)`)
    process.exit(1)
  }

  if (opts.broken) corruptCache(path.join(targetDir, 'market-cache.json'))  // The real watchlist stores the name it was added with, so a fixture row built
  // from a bare symbol renders the symbol twice and every width report is a lie.
  // Read the cached quotes back and hand the rows the same names production has.
  const cache = JSON.parse(fs.readFileSync(path.join(targetDir, 'market-cache.json'), 'utf8'))
  for (const [key, entry] of Object.entries(cache)) {
    if (!key.startsWith('quote:US:')) continue
    const quote = (entry && entry.value) || {}
    const symbol = key.slice('quote:US:'.length)
    FIXTURE_NAMES.set(symbol, { name: quote.name || symbol, nameZh: quote.nameZh || null })
  }
  return targetDir
}

const QUIET = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  child: () => QUIET,
}
const logger = () => QUIET

/**
 * A watchlist store stand-in that answers with the fixture rows. `ApiRoutes` only
 * needs the same method surface; the rows themselves are built by the shipped
 * `makeWatchlistItem`, so their shape is the production shape.
 */
const FIXTURE_NAMES = new Map()

function fixtureWatchlist(userId) {
  const rows = WATCHLIST.map((symbol, index) => {
    const named = FIXTURE_NAMES.get(symbol) || {}
    return makeWatchlistItem({ symbol, name: named.name, nameZh: named.nameZh }, userId, index)
  })
  return {
    backend: 'fixture',
    async list() {
      return rows.slice()
    },
    async get(_userId, symbol) {
      return rows.find((row) => row.symbol === symbol) || null
    },
    async add(_userId, input) {
      const row = makeWatchlistItem(input, userId, rows.length)
      rows.push(row)
      return rows.slice()
    },
    async remove(_userId, symbol) {
      const at = rows.findIndex((row) => row.symbol === symbol)
      if (at >= 0) rows.splice(at, 1)
      return rows.slice()
    },
    async reorder(_userId, order) {
      rows.sort((a, b) => order.indexOf(a.symbol) - order.indexOf(b.symbol))
      return rows.slice()
    },
    async clear() {
      rows.length = 0
      return []
    },
    info() {
      return { backend: 'fixture', count: rows.length }
    },
    async dispose() {},
  }
}

/**
 * A deterministic brief: the shipped offline brief generator (`localBrief`) run
 * through the shipped normaliser, over the real quotes. The card shows the same
 * fields and the same arithmetic a live model answer would produce, and the text
 * is reproducible from the repository — which is what a layout review needs.
 */
function fixtureAi() {
  const briefFor = async (snapshot, opts = {}) => {
    const lang = opts.lang === 'zh' ? 'zh' : 'en'
    const input = buildBriefInput(snapshot)
    const brief = normalizeBrief(localBrief(input, lang), input, lang)
    return {
      brief,
      meta: {
        model: 'fixture-local-brief',
        provider: 'fixture',
        lang,
        stocksTracked: input.stocks.length,
        dataAsOf: input.asOf,
        stocks: input.stocks.map((s) => s.symbol),
      },
    }
  }
  return {
    available: true,
    status: () => ({
      available: true,
      state: 'ready',
      reason: null,
      route: { provider: 'fixture', model: 'local-brief' },
      lastRoute: { provider: 'fixture', model: 'local-brief' },
      calls: 0,
      failures: 0,
      lastError: null,
      maxTokens: 0,
      timeoutMs: 0,
    }),
    watchlistBrief: briefFor,
    analyzeStock: async (snapshot, o = {}) => ({
      analysis: normalizeAnalysisLike(snapshot, o.lang),
    }),
    newsDigest: async () => ({ digest: null, local: true }),
  }
}

function normalizeAnalysisLike() {
  return {
    summary: 'Fixture analysis for the detail view.',
    sentiment: 'neutral',
    confidence: 0.5,
    keyPoints: [],
    risks: [],
    levels: [],
  }
}

async function buildApi(dataDir, lang, userId = USER_ID) {
  const cachePersist = new FileCachePersist({ filePath: path.join(dataDir, 'market-cache.json'), logger })
  const universe = new StockUniverse({ logger, filePath: path.join(dataDir, 'universe.json') })
  await universe.init()
  const service = await new MarketDataService({ logger, cachePersist, universe }).init()
  const api = new ApiRoutes({
    service,
    ai: fixtureAi(),
    watchlist: fixtureWatchlist(USER_ID),
    settings: {
      async get() {
        return { userId: USER_ID, lang, updatedAt: null, storage: 'fixture' }
      },
      async set() {},
      info: () => ({ backend: 'fixture' }),
    },
    identity: () => ({ id: userId, source: 'fixture', persistent: true }),
    version: 'qa',
    logger,
    /** No host fence here; the loopback debugging exception is what this is for. */
    connection: null,
    config: { problems: [] },
  })
  return { api, service }
}

// ------------------------------------------------------------------------ server

function startServer({ api, lang, probe, earnings }) {
  const reactPath = path.join(ROOT, 'node_modules/react/umd/react.production.min.js')
  const reactDomPath = path.join(ROOT, 'node_modules/react-dom/umd/react-dom.production.min.js')
  const assets = {
    '/static/react.js': fs.readFileSync(reactPath, 'utf8'),
    '/static/react-dom.js': fs.readFileSync(reactDomPath, 'utf8'),
    '/client.js': fs.readFileSync(path.join(ROOT, 'lib/client.js'), 'utf8'),
  }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    // The live calendar answers nothing most afternoons, so a synthetic report day
    // is the only way to measure the earnings strip end to end.
    if (earnings && url.pathname === '/api/trading/earnings') {
      const today = new Date().toISOString().slice(0, 10)
      const value = {
        from: today,
        to: earnings.date,
        today,
        dates: [earnings.date],
        events: [{ symbol: earnings.symbol, name: earnings.symbol, date: earnings.date, session: earnings.session, epsForecast: 2.71, analysts: 31 }],
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: true, value }))
      return
    }
    if (url.pathname.startsWith('/api/trading')) {
      api.handle(req, res).catch((err) => {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: false, error: { code: 'QA_SERVER', message: String(err && err.message) } }))
      })
      return
    }
    // The harness page is per-variant: ?lang= and ?theme= pick the variant the
    // page mounts, so one server answers every width/theme combination.
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const theme = url.searchParams.get('theme') === 'dark' ? 'dark' : 'light'
      const body = homeHtml({ lang, theme, probe: url.searchParams.get('probe') ?? probe, open: url.searchParams.get('open') ?? '', search: url.searchParams.get('search') ?? '', symbol: url.searchParams.get('symbol') ?? '' })
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(body)
      return
    }
    const body = assets[url.pathname]
    if (body === undefined) {
      res.writeHead(404).end('not found')
      return
    }
    res.writeHead(200, {
      'content-type': url.pathname.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(body)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

/**
 * The page. It is a harness, not a second implementation: React UMD, then the
 * module loader stub the DSH client provides, then the real `apply(ctx)` whose
 * registered `main` panel is what gets mounted — the same tree the host mounts.
 */
// A closed position, in the shape the panel's own writer leaves behind, so the
// chip on the totals line renders from a real ledger instead of a constant.
const REALIZED = [
  { shares: 2, price: 300, avg: 250, pnl: 100, at: Date.now() - 3 * 3_600_000, key: 'US:GOOGL', symbol: 'GOOGL', market: 'US', currency: 'USD' },
  // Twenty days earlier, so the month list has two rows to prove: the ledger
  // answers "when", not only "how much".
  { shares: 1, price: 120, avg: 150, pnl: -30, at: Date.now() - 20 * 86_400_000, key: 'US:UBER', symbol: 'UBER', market: 'US', currency: 'USD' },
]

function homeHtml({ lang, theme, probe, open, search, symbol }) {
  const config = { lang, theme, open: open || '', search: search || '', symbol: symbol || '', probe: probe ? probe.split(',').map((s) => s.trim()).filter(Boolean) : [] }
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<title>TM-QA</title>
<style>
  /* The host gives the panel a fixed box and the panel scrolls its own body;
     without a full-height root the document scrolls instead and the panel's
     own scroll behaviour can never be exercised. */
  html, body { height: 100%; } html, body { margin: 0; padding: 0; background: var(--tmqa-bg, #f6f7f9); }
  body > div { height: 100%; }
  #qa-metrics { font: 11px/1.4 ui-monospace, Menlo, monospace; white-space: pre-wrap; padding: 8px; }
</style>
<script src="/static/react.js"></script>
<script src="/static/react-dom.js"></script>
<script>
  window.__QA__ = ${JSON.stringify(config)}
  window.__QA_POSITIONS__ = ${JSON.stringify(POSITIONS)}
  window.__QA_ALERTS__ = ${JSON.stringify(ALERTS)}
  window.__QA_PLANS__ = ${JSON.stringify(DCA_PLANS)}
  window.__QA_REALIZED__ = ${JSON.stringify(REALIZED)}
  // Every API call the panel makes, with its own start and duration: the panel's
  // load time is the shape of this list, not a number someone remembers.
  window.__QA_NET__ = []
  window.__QA_FETCH0__ = window.fetch
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input)
    const rec = { url: url, t0: Math.round(performance.now()), ms: null, status: null }
    window.__QA_NET__.push(rec)
    return window.__QA_FETCH0__.apply(this, arguments).then(
      (res) => { rec.ms = Math.round(performance.now() - rec.t0); rec.status = res.status; return res },
      (err) => { rec.ms = Math.round(performance.now() - rec.t0); rec.status = 'ERR'; throw err },
    )
  }
  window.__ModuleLoader__ = {
    load: ({ id, factory }) => {
      window.__TM = factory((name) => {
        if (name === 'react') return window.React
        throw new Error('qa-home: unsupported require("' + name + '")')
      })
    },
  }
</script>
<script src="/client.js"></script>
</head>
<body>
<div id="root"></div>
<script>
(function () {
  const mod = window.__TM
  const internals = (mod && mod._internals) || {}
  const rootEl = document.getElementById('root')

  // Local storage seeds: the panel keeps positions, alert plans and the alert log
  // in the browser, so the held paths are part of the fixture too.
  const keyOf = (symbol) => {
    try {
      return internals.trackKey ? internals.trackKey({ symbol, market: 'US' }) : symbol
    } catch (_) {
      return symbol
    }
  }
  try {
    localStorage.setItem('tm-dca', JSON.stringify({ plans: window.__QA_PLANS__ || [] }))
  } catch (_) {
    /* storage may be unavailable; the card then shows its empty state */
  }
  const seeds = { 'tm-costs': window.__QA_POSITIONS__, 'tm-alerts': window.__QA_ALERTS__ }
  for (const [name, raw] of Object.entries(seeds)) {
    const map = {}
    for (const [symbol, value] of Object.entries(raw || {})) map[keyOf(symbol)] = value
    try {
      localStorage.setItem(name, JSON.stringify(map))
    } catch (_) {
      /* storage may be unavailable; the panel degrades the same way the host does */
    }
  }

  // A ledger seeded the way a sale would leave it, so the totals line has its
  // realized chip on screen without the fixture having to click through a trade.
  try {
    localStorage.setItem('tm-realized', JSON.stringify(window.__QA_REALIZED__ || []))
  } catch (_) {
    /* storage may be unavailable; the chip then has nothing to show */
  }

  let mountRender = null
  const noop = () => () => {}
  const themeService = {
    getTheme: () => ({ active: { colorScheme: window.__QA__.theme } }),
    setTheme: () => {},
  }
  const localeService = { getLocale: () => ({ active: window.__QA__.lang }), subscribe: () => () => {} }
  const ctx = {
    get: (name) => (name === 'theme' ? themeService : name === 'locale' ? localeService : undefined),
    on: noop,
    effect: () => {},
    logger: () => console,
    slots: {
      inject: (_name, callback) => {
        try {
          callback()
        } catch (error) {
          window.__QA_ERROR__ = String((error && error.message) || error)
        }
        return () => {}
      },
      register: (spec, render) => {
        if (spec && spec.name === 'main') mountRender = render
        return () => {}
      },
    },
  }

  try {
    mod.apply(ctx)
  } catch (error) {
    window.__QA_ERROR__ = 'apply() threw: ' + String((error && error.message) || error)
  }
  if (!mountRender) {
    window.__QA_ERROR__ = window.__QA_ERROR__ || 'no main panel was registered'
  } else {
    try {
      window.ReactDOM.createRoot(rootEl).render(mountRender())
    } catch (error) {
      window.__QA_ERROR__ = 'render threw: ' + String((error && error.message) || error)
    }
  }

  // Optional interaction stage: some answers only exist after a click. The row's
  // cost editor now also records a sale, so ?open=cost presses the P&L flag the
  // way a reader would and the screenshot shows the panel they would get.
  // React commits after this script returns, so the press waits for the first
  // painted frame — otherwise querySelector finds an empty list and the run
  // silently measures the closed state.
  if (window.__QA__.open === 'cost' || window.__QA__.open === 'sell') {
    setTimeout(() => {
      const flag = document.querySelector('.tm-row__flag--pnl, .tm-row__flag--cost')
      if (!flag) {
        window.__QA_ERROR__ = window.__QA_ERROR__ || 'no row flag to open'
        return
      }
      flag.click()
      if (window.__QA__.open !== 'sell') return
      // ?open=sell goes all the way: it presses the row's own record button and
      // reads back both stores, so the write path is proven end to end in the
      // real component rather than in a unit test's imagination.
      setTimeout(() => {
        const read = (key) => {
          try {
            return JSON.parse(localStorage.getItem(key) || 'null')
          } catch (_) {
            return null
          }
        }
        const before = read('tm-realized')
        const button = [...document.querySelectorAll('.tm-row__sell .tm-btn')].find((el) => !el.disabled)
        if (button) button.click()
        setTimeout(() => {
          const after = read('tm-realized')
          window.__QA_SALE__ = {
            beforeLedger: (before || []).length,
            afterLedger: (after || []).length,
            newest: (after || [])[0] || null,
          }
        }, 250)
      }, 350)
    }, 400)
  }

  // ?open=realized presses the totals line's month toggle, which is the only
  // way the folded list is on screen to measure.
  if (window.__QA__.open === 'realized') {
    setTimeout(() => {
      const toggle = document.querySelector('.tm-portfolio__realized--more')
      if (!toggle) {
        window.__QA_ERROR__ = window.__QA_ERROR__ || 'no realized toggle to press'
        return
      }
      toggle.click()
    }, 400)
  }

  // ?search=TEXT types into the search field the way a paste does: the native
  // value setter plus an input event, because assigning the value directly
  // leaves React's own tracker thinking nothing changed. (No backticks here:
  // this block lives inside a template literal.)
  if (window.__QA__.search) {
    setTimeout(() => {
      const input = document.querySelector('.tm-search__field input')
      if (!input) {
        window.__QA_ERROR__ = window.__QA_ERROR__ || 'no search field'
        return
      }
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
      setter.call(input, window.__QA__.search)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }, 400)
  }

  // ?open=detail walks the page the way a reader does: one press on the row's
  // identity block, then whatever the detail view fetches for itself. The
  // measurement pass then reads the detail page's own cards, which is the only
  // way the second screen gets the same scrutiny the home page has had.
  // ?open=more presses the toolbar's 「更多」 chip, because the secondary
  // actions only exist behind it below 1100px — a popover that never opens in
  // the fixture is a popover nobody has looked at.
  if (window.__QA__.open === 'scroll') {
    // Two levels of timers at most: past roughly 900ms of virtual time a pending
    // fetch freezes the clock, so a longer chain silently never finishes.
    const state = { boxH: null, bodyH: null, start: 0, shownAfterScroll: false, chipText: null, clickedAt: null }
    window.__QA_SCROLL__ = state
    setTimeout(() => {
      const body = document.querySelector('.tm-body')
      if (!body) return
      state.boxH = body.clientHeight
      state.bodyH = body.scrollHeight
      body.scrollTop = 900
      body.dispatchEvent(new Event('scroll', { bubbles: true }))
      state.start = body.scrollTop
      setTimeout(() => {
        const chip = document.querySelector('.tm-top')
        state.shownAfterScroll = Boolean(chip)
        if (!chip) return
        state.chipText = chip.textContent
        // Record what the click asks for instead of trusting a smooth animation
        // to finish inside a frozen clock.
        const calls = []
        const patched = []
        // Only one prototype is patched: HTMLElement.prototype.scrollTo inherits
        // from Element.prototype, so patching both counts every call twice.
        for (const target of [window.HTMLElement, window.Element]) {
          const proto = target && target.prototype
          if (patched.length) break
          if (!proto || typeof proto.scrollTo !== 'function') continue
          const original = proto.scrollTo
          proto.scrollTo = function patchedScrollTo(...args) {
            calls.push(args.length === 1 && args[0] && typeof args[0] === 'object' ? args[0] : args)
            return original.apply(this, args)
          }
          patched.push({ proto, original })
        }
        chip.click()
        for (const entry of patched) entry.proto.scrollTo = entry.original
        state.scrollCalls = calls
        state.clickedAt = body.scrollTop
      }, 300)
    }, 400)
  }

  if (window.__QA__.open === 'more') {
    setTimeout(() => {
      const toggle = document.querySelector('.tm-more__toggle')
      if (!toggle) {
        window.__QA_ERROR__ = window.__QA_ERROR__ || 'no more-toggle to press'
        return
      }
      toggle.click()
    }, 400)
  }

  if (window.__QA__.open === 'detail') {
    setTimeout(() => {
      // The head row carries the same identity block; it is chrome, not a row.
      const rows = document.querySelectorAll('.tm-row:not(.tm-row--head) .tm-row__main')
      window.__QA_CLICK__ = { rows: rows.length, at: Math.round(performance.now()) }
      if (!rows.length) {
        window.__QA_ERROR__ = window.__QA_ERROR__ || 'no watchlist row to open'
        return
      }
      const wanted = String(window.__QA__.symbol || '').toUpperCase()
      let target = rows[0]
      if (wanted) {
        // An asked-for symbol that is not on screen must not silently become row
        // one: that is how an audit of a stranger ticker "passes" as another stock.
        target = null
        for (const row of rows) {
          const mark = row.querySelector('.tm-row__sym')
          if (mark && mark.textContent.trim().toUpperCase() === wanted) {
            target = row
            break
          }
        }
        if (!target) {
          window.__QA_CLICK__.wanted = wanted
          window.__QA_CLICK__.opened = null
          window.__QA_ERROR__ = window.__QA_ERROR__ || 'no row for ' + wanted
          return
        }
      }
      window.__QA_CLICK__.wanted = wanted || null
      window.__QA_CLICK__.opened = (target.querySelector('.tm-row__sym') || {}).textContent || null
      target.click()
      setTimeout(() => {
        const body = document.querySelector('.tm-body')
        window.__QA_CLICK__.detailAfter = document.querySelectorAll('.tm-detail').length
        window.__QA_CLICK__.bodyAfter = body && body.firstElementChild ? body.firstElementChild.className : null
        window.__QA_CLICK__.crash = document.querySelectorAll('.tm-crash').length
        window.__QA_CLICK__.tab = document.querySelector('.tm-tab--active') ? document.querySelector('.tm-tab--active').textContent : null
      }, 400)
    }, 400)
  }

  // ---------------------------------------------------------------- measurements
  // Reported through a virtual timer so a fixed wall clock (and a fixed
  // --virtual-time-budget) always measures the same settled page.
  function rect(el) {
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }
  }
  function describe(el) {
    const cls = (el.className && typeof el.className === 'string' ? el.className : '').trim().split(/\\s+/).filter(Boolean)
    const label = cls.length ? '.' + cls.slice(0, 3).join('.') : el.tagName.toLowerCase()
    return { el: label, text: (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 90) }
  }
  function path(el) {
    const parts = []
    let node = el
    for (let depth = 0; node && node.nodeType === 1 && depth < 6; depth += 1) {
      const cls = (node.className && typeof node.className === 'string' ? node.className : '').trim().split(/\\s+/).filter(Boolean)
      parts.unshift(cls.length ? node.tagName.toLowerCase() + '.' + cls.slice(0, 2).join('.') : node.tagName.toLowerCase())
      node = node.parentElement
    }
    return parts.join(' > ')
  }
  function measure() {
    const out = { viewport: { w: window.innerWidth, h: window.innerHeight }, lang: window.__QA__.lang, theme: window.__QA__.theme }
    out.net = (window.__QA_NET__ || []).map((rec) => ({ url: rec.url, t0: rec.t0, ms: rec.ms, status: rec.status }))
    out.settledAt = Math.round(performance.now())
    if (window.__QA_ERROR__) out.error = window.__QA_ERROR__
    const doc = document.scrollingElement || document.documentElement
    out.page = { scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth, scrollHeight: doc.scrollHeight }
    out.horizontalOverflow = doc.scrollWidth > doc.clientWidth + 1

    const page = document.querySelector('.tm-page')
    if (!page) {
      out.error = out.error || 'no .tm-page rendered'
      return out
    }
    out.pageScheme = page.className

    // Vertical gaps between top-level home blocks: the blank-band detector.
    // The cards live under .tm-home (HomeView's own flex column), not under
    // .tm-page, which only holds header/body/footer.
    const home = page.querySelector('.tm-home') || page.querySelector('.tm-body') || page
    const blocks = [...home.children].filter((el) => {
      const r = el.getBoundingClientRect()
      return r.height > 0 && r.width > 0
    })
    out.sectionScope = describe(home).el
    out.sections = blocks.map((el) => ({ ...describe(el), ...rect(el) }))
    out.gaps = []
    for (let i = 1; i < blocks.length; i += 1) {
      const a = rect(blocks[i - 1])
      const b = rect(blocks[i])
      const gap = b.y - (a.y + a.h)
      if (gap > 12) out.gaps.push({ between: describe(blocks[i - 1]).el + ' → ' + describe(blocks[i]).el, px: gap })
    }

    // Cards: the box each one actually occupies, plus the bands inside it in the
    // order a reader meets them. An empty band (no text) or a band that only
    // holds one control is the 'blank band' symptom the screenshot showed.
    // A half-written cache must never reach the reader as the word "NaN".
    out.suspicious = Array.from(document.querySelectorAll('.tm-page *'))
      .filter((node) => node.children.length === 0 && /\b(NaN|undefined|Infinity)\b/.test(node.textContent || ''))
      .slice(0, 8)
      .map((node) => (node.className || node.tagName) + ': ' + String(node.textContent).trim().slice(0, 60))
    out.cards = [...document.querySelectorAll('.tm-card')].map((card) => ({
      ...describe(card),
      ...rect(card),
      bands: [...card.children].map((el) => ({ ...describe(el), ...rect(el) })),
    }))

    // Index tiles: grid columns and the width of the widest row, so a ragged or
    // squeezed grid is visible as a number.
    out.grids = [...document.querySelectorAll('.tm-indices, .tm-tiles, .tm-pair')].map((el) => {
      const box = rect(el)
      const kids = [...el.children].map((kid) => rect(kid))
      const rows = new Map()
      for (const kid of kids) rows.set(kid.y, (rows.get(kid.y) || 0) + kid.w)
      return {
        ...describe(el),
        ...box,
        children: kids.length,
        rowWidths: [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([y, w]) => ({ y, w })),
        overflow: box.w > box.clientWidth + 1,
      }
    })

    // Text that is clipped by its own box — the usual first symptom of a squeeze.
    out.clipped = [...document.querySelectorAll('.tm-card *')]
      .filter((el) => el.scrollWidth > el.clientWidth + 1 && (el.textContent || '').trim().length > 0)
      .map((el) => ({ ...describe(el), ...rect(el), scrollWidth: el.scrollWidth, path: path(el) }))
      .slice(0, 30)

    // End-to-end sale, when the run asked for one.
    out.sale = window.__QA_SALE__ || null
    out.open = window.__QA__.open || null
    out.scroll = window.__QA_SCROLL__ || null
    out.search = window.__QA__.search || null
    out.click = window.__QA_CLICK__ || null

    // Named probes, asked for from the command line.
    out.probe = []
    for (const selector of window.__QA__.probe) {
      for (const el of document.querySelectorAll(selector)) {
        const box = rect(el)
        out.probe.push({ selector, ...describe(el), ...box, clientWidth: el.clientWidth, scrollWidth: el.scrollWidth, parent: path(el.parentElement) })
      }
    }
    return out
  }

  function report() {
    let data = null
    for (let attempt = 0; attempt < 40; attempt += 1) {
      data = measure()
      const settled = data.sections && data.sections.length > 0 && !data.pending
      if (settled) break
      // Nothing to wait on: take the page as it is.
      break
    }
    window.__QA_RESULT__ = data
    const pre = document.createElement('pre')
    pre.id = 'qa-metrics'
    pre.textContent = 'QA_JSON ' + JSON.stringify(data)
    document.body.appendChild(pre)
  }
  setTimeout(report, 1200)
})()
</script>
</body>
</html>`
}

// ----------------------------------------------------------------------- chrome

function chromePath() {
  const candidates = [
    process.env.QA_CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

let chromeLaunches = 0

async function runChrome({ chrome, url, width, height, outPng, dumpDom, lang, scale = 1 }) {
  /**
   * Two traps live here, and both used to surface as the same `ETIMEDOUT`.
   *
   * 1. Chrome must be launched asynchronously. `spawnSync` freezes this
   *    process's event loop, and this process is also the fixture's HTTP
   *    server — so the page's own bootstrap/quotes requests would sit
   *    unanswered while the launch blocked, and the run died at the 120s
   *    timeout with no dump at all.
   * 2. A shared profile cannot be reused across launches: killing a headless
   *    run leaves SingletonLock / SingletonSocket behind, the next launch sees
   *    a lock for a dead pid and never exits. One throwaway profile per launch
   *    cannot go stale and keeps parallel variants from colliding.
   */
  const profile = path.join(OUT, 'chrome-profile', `run-${process.pid}-${++chromeLaunches}`)
  fs.mkdirSync(profile, { recursive: true })
  const cleanup = () => {
    try {
      fs.rmSync(profile, { recursive: true, force: true })
    } catch {
      /* the launched instance may still hold a file; the dir is gitignored */
    }
  }
  const args = [
    '--headless',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-component-update',
    '--disable-extensions',
    '--no-pings',
    '--disable-background-networking',
    `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`,
    `--force-device-scale-factor=${scale}`,
    `--lang=${lang === 'zh' ? 'zh-CN' : 'en-US'}`,
    /**
     * `--virtual-time-budget` fast-forwards timers, which is what a settled
     * measurement needs: the page's own report runs on a 1200ms timer, and the
     * fixture answers from the cache so virtual time never stalls on a request.
     * `--timeout` (wall clock, waits for the page to go quiet) dumps 0 bytes for
     * this page — the app's own refresh timers keep it from ever going quiet —
     * and `--dump-dom` together with `--screenshot` hangs, so each variant runs
     * Chrome twice with one output each.
     */
    `--virtual-time-budget=${Number(process.env.QA_CHROME_VTIME || 30000)}`,
  ]
  if (dumpDom) args.push('--dump-dom')
  if (outPng) args.push(`--screenshot=${outPng}`)
  args.push(url)
  return await new Promise((resolve) => {
    const child = spawn(chrome, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      // Chrome's macOS noise is verbose; only the tail is ever useful.
      stderr = (stderr + chunk).slice(-8000)
    })
    // Same 120s budget spawnSync used to apply, so a wedged launch still fails
    // the variant instead of hanging the whole run.
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      cleanup()
      resolve({ ok: false, error: 'chrome ETIMEDOUT after 120s' })
    }, 120000)
    child.on('error', (err) => {
      clearTimeout(timer)
      cleanup()
      resolve({ ok: false, error: String(err.message || err) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      cleanup()
      if (code !== 0) {
        resolve({ ok: false, error: `chrome exited ${code}: ${(stderr || stdout).slice(-400)}` })
        return
      }
      if (dumpDom && !stdout.trim()) {
        resolve({ ok: false, error: 'chrome produced an empty dump' })
        return
      }
      resolve({ ok: true, dom: dumpDom ? stdout : null, stderr })
    })
  })
}

function parseMetrics(dom) {
  const match = /QA_JSON (\{.*?\})\n?<\/pre>/s.exec(dom || '')
  if (!match) return null
  try {
    return JSON.parse(match[1])
  } catch {
    return null
  }
}

// ------------------------------------------------------------------------ main

// The panel's load time is the shape of its own request list: calls that could
// have run together but did not are the only real speed defect worth chasing.
function networkLine(net = []) {
  if (!net.length) return '  net 0 calls'
  const calls = net.filter((rec) => rec.ms !== null).sort((a, b) => a.t0 - b.t0)
  let end = 0
  for (const rec of calls) end = Math.max(end, rec.t0 + rec.ms)
  // Greedy chain: each hop starts only after the previous one finished.
  const chain = []
  let cursor = 0
  for (const rec of calls) {
    if (rec.t0 >= cursor) {
      chain.push(`${rec.url.replace(/^\/api\/trading/, '')} ${rec.t0}→${rec.t0 + rec.ms}`)
      cursor = rec.t0 + rec.ms
    }
  }
  const parts = [`  net ${calls.length} calls · all settled ${end}ms`]
  if (chain.length > 1) parts.push(`  net chain ${chain.join(' → ')}`)
  return parts.join('\n')
}

function formatTable(metrics) {
  const lines = []
  lines.push(networkLine(metrics.net))
  lines.push(`  page ${metrics.page.clientWidth}x${metrics.page.scrollHeight} scrollW ${metrics.page.scrollWidth}${metrics.horizontalOverflow ? '  ⚠ HORIZONTAL OVERFLOW' : ''}`)
  for (const gap of metrics.gaps || []) lines.push(`  gap ${gap.px}px  ${gap.between}`)
  for (const grid of metrics.grids || []) {
    const widths = (grid.rowWidths || []).map((row) => row.w).join(' ')
    lines.push(`  grid ${grid.el} box ${grid.w} children ${grid.children} rows [${widths}]${grid.overflow ? '  ⚠ OVERFLOW' : ''}`)
  }
  for (const clipped of (metrics.clipped || []).slice(0, 8)) {
    lines.push(`  clipped ${clipped.path} text "${clipped.text}" ${clipped.w}<${clipped.scrollWidth}`)
  }
  for (const probe of metrics.probe || []) {
    lines.push(`  probe ${probe.selector} → ${probe.el} box ${probe.w}x${probe.h} at ${probe.x},${probe.y} text "${probe.text}"`)
  }
  return lines.join('\n')
}

async function main() {
  const chrome = chromePath()
  if (!chrome) {
    console.error('qa-home: no Chrome binary found. Set QA_CHROME to the executable path.')
    process.exit(1)
  }
  fs.mkdirSync(OUT, { recursive: true })
  const dataDir = seedFixtureHome()
  setAllowUnfencedLoopback(true)

  // A slow or blocked upstream must not hang the fixture: every upstream call is
  // capped and counted, so the report also says whether the render needed the
  // network at all. The cache is the intended source of truth here.
  const upstreamMs = Number(process.env.QA_UPSTREAM_MS || 4000)
  const upstream = new Map()
  const nativeFetch = globalThis.fetch
  globalThis.fetch = (url, init = {}) => {
    const key = String(url).slice(0, 150)
    upstream.set(key, (upstream.get(key) || 0) + 1)
    const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(upstreamMs) : init.signal
    return Promise.race([
      nativeFetch(url, { ...init, signal }),
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error(`qa-home: upstream exceeded ${upstreamMs}ms: ${key}`)), upstreamMs)
        if (timer.unref) timer.unref()
      }),
    ])
  }

  const probe = opts.probe || '.tm-search__hint--link, .tm-search__results, .tm-vs, .tm-card--overview > .tm-chips, .tm-card--overview .tm-index, .tm-jump a, .tm-row__name, .tm-dca__row, .tm-dca__state, .tm-portfolio__realized, .tm-portfolio__realized--more, .tm-realized-months, .tm-realized-months__row, .tm-row__sell, .tm-row__sell-sum, .tm-more, .tm-more__toggle, .tm-more__panel, .tm-more__panel .tm-btn'

  if (opts.serveOnly) {
    for (const lang of langs) {
      const built = await buildApi(dataDir, lang, `qa-${lang}-serve`)
      const server = await startServer({ api: built.api, lang, probe, earnings: opts.earnings })
      const port = server.address().port
      for (const theme of themes) console.log(`${lang}/${theme}: http://127.0.0.1:${port}/?theme=${theme}`)
      console.log(`  api http://127.0.0.1:${port}/api/trading/bootstrap`)
    }
    console.log(`fixture data dir: ${dataDir}`)
    console.log('press Ctrl+C to stop')
    await new Promise(() => {})
  }

  if (opts.audit) {
    // Branches that render only when a list is non-empty (a fund's sectors and
    // holdings, a fund's rating distribution) are dead code on a stock, so the
    // panel passed every previous check while those cards could not render at
    // all. Open one stock and several funds, and refuse to pass on a crash.
    // Only symbols the fixture watchlist holds: an audit of a stranger ticker would
    // measure whichever row it fell back to (the guard below makes that loud, but
    // the default list has to be honest in the first place).
    const symbols = opts.symbol ? [String(opts.symbol).toUpperCase()] : ['GOOGL', 'SCHD', 'SOXX', 'VXUS', 'VTI', 'AAPL']
    const lang = langs[0] || 'zh'
    const theme = themes[0] || 'light'
    // A narrow panel reflows every card, and a symbol that renders at 1440
    // can still break at 640 — the watchlist rows did exactly that. Audit every
    // width the caller asked for, defaulting to the desktop one.
    const auditWidths = widths && widths.length ? widths : [1440]
    const height = opts.height || 2400
    let bad = 0
    const total = symbols.length * auditWidths.length
    console.log('symbol@width  cards  clipped  crash  refused  verdict')
    try {
      for (const symbol of symbols) for (const width of auditWidths) {
        // One identity (and therefore one request budget) per pair: the plugin's
        // own limiter answers 429 once a dozen Chrome runs share the audit id, and
        // a 429 would read as a rendering failure instead of a fixture artefact.
        const built = await buildApi(dataDir, lang, `qa-audit-${lang}-${symbol}-${width}`)
        const server = await startServer({ api: built.api, lang, probe, earnings: opts.earnings })
        const port = server.address().port
        let dump = null
        let metrics = null
        try {
          const url = `http://127.0.0.1:${port}/?theme=${theme}&probe=${encodeURIComponent(probe)}&open=detail&symbol=${encodeURIComponent(symbol)}`
          dump = await runChrome({ chrome, url, width, height, outPng: null, dumpDom: true, lang })
          metrics = parseMetrics(dump.dom)
        } finally {
          await new Promise((resolve) => server.close(resolve))
          built.api.dispose()
        }
        const cards = metrics ? (metrics.cards || []).length : 0
        const clipped = metrics ? (metrics.clipped || []).length : -1
        const crash = metrics && metrics.click ? Number(metrics.click.crash || 0) : -1
        const refused = metrics ? (metrics.net || []).filter((rec) => rec.status && rec.status !== 200).length : -1
        const opened = metrics && metrics.click ? String(metrics.click.opened || '') : ''
        const stray = opened.toUpperCase() !== symbol
        const ok = Boolean(metrics) && !crash && !stray && cards >= 5 && clipped === 0 && refused === 0
        if (!ok) bad += 1
        console.log(
          `${`${symbol}@${width}`.padEnd(13)}${String(cards).padStart(6)}${String(clipped).padStart(9)}${String(crash).padStart(7)}${String(refused).padStart(9)}  ${ok ? 'ok' : `FAIL${stray ? ` (opened ${opened || 'nothing'})` : ''}`}`,
        )
      }
    } finally {
      // every pair closed its own server above
    }
    console.log(bad ? `audit: ${bad} of ${total} symbol-width pairs failed` : `audit: all ${total} symbol-width pairs rendered`)
    process.exitCode = bad ? 1 : 0
    return
  }

  let failures = 0
  for (const lang of langs) {
    for (const width of widths) {
      const height = opts.height || Math.min(2000, Math.max(1200, Math.round(width * 1.05)))
      for (const theme of themes) {
        const tag = `home-${width}-${lang}-${theme}`
        const png = path.join(OUT, `${tag}.png`)
        // A fresh API per variant, each with its own user id: the plugin's inbound
        // limiter counts per user inside a 60s window, and sixteen variants in one
        // minute would otherwise trip it and quietly measure the 429 page.
        const built = await buildApi(dataDir, lang, `qa-${lang}-${theme}-${width}`)
        const server = await startServer({ api: built.api, lang, probe, earnings: opts.earnings })
        const port = server.address().port
        const url = `http://127.0.0.1:${port}/?theme=${theme}&probe=${encodeURIComponent(probe)}${opts.open ? `&open=${encodeURIComponent(opts.open)}` : ''}${opts.search ? `&search=${encodeURIComponent(opts.search)}` : ''}${opts.symbol ? `&symbol=${encodeURIComponent(opts.symbol)}` : ''}`
        try {
          const dump = await runChrome({ chrome, url, width, height, outPng: null, dumpDom: true, lang })
          const metrics = parseMetrics(dump.dom)
          if (!dump.ok || !metrics) {
            fs.writeFileSync(path.join(OUT, `${tag}-dom.html`), dump.dom || '')
            console.log(`${tag}: ${dump.ok ? `no metrics in the dumped DOM (${(dump.dom || '').length}B)` : `CHROME FAILED — ${dump.error}`} — saved ${tag}-dom.html`)
            failures += 1
            continue
          }
          const refused = (metrics.net || []).filter((rec) => rec.status && rec.status !== 200)
          if (refused.length) {
            const list = refused.slice(0, 5).map((rec) => `${rec.url.replace(/^\/api\/trading/, '')} ${rec.status}`).join(', ')
            console.log(`${tag}: ${refused.length} request(s) refused — ${list}  (the fixture is not measuring the product)`)
            failures += 1
            continue
          }
          const shot = await runChrome({ chrome, url, width, height, outPng: png, dumpDom: false, lang })
          if (!shot.ok) console.log(`${tag}: screenshot failed — ${shot.error}`)
          fs.writeFileSync(path.join(OUT, `metrics-${width}-${lang}-${theme}.json`), JSON.stringify(metrics, null, 2))
          const pngSize = fs.existsSync(png) ? fs.statSync(png).size : 0
          const rendered = (metrics.cards || []).length
          console.log(`${tag}: cards ${rendered} sections ${(metrics.sections || []).length} gaps ${(metrics.gaps || []).length} clipped ${(metrics.clipped || []).length}${metrics.error ? '  \u26a0 ' + metrics.error : ''}  png ${pngSize}B`)
          console.log(formatTable(metrics))
          if (metrics.error || !rendered) failures += 1
        } finally {
          await new Promise((resolve) => server.close(resolve))
          built.api.dispose()
        }
      }
    }
  }

  if (opts.keepServer) {
    for (const lang of langs) {
      const built = await buildApi(dataDir, lang, `qa-${lang}-keep`)
      const server = await startServer({ api: built.api, lang, probe, earnings: opts.earnings })
      console.log(`serving the ${lang} fixture on http://127.0.0.1:${server.address().port}/ — press Ctrl+C to stop`)
    }
    await new Promise(() => {})
  }
  if (upstream.size) {
    const rows = [...upstream.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15)
    console.log(`\nupstream calls (${upstream.size} distinct URLs) — a clean fixture answers from the cache:`)
    for (const [url, n] of rows) console.log(`  ${n}x ${url}`)
  }

  console.log(`\nqa-home: ${failures ? `${failures} variant(s) need attention` : 'all variants rendered'} — artifacts in ${OUT}`)
  process.exit(failures ? 1 : 0)
}

main().catch((err) => {
  console.error(`qa-home: ${err && err.stack}`)
  process.exit(1)
})
