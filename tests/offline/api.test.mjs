/**
 * HTTP surface + identity isolation (0.6.0, publication task A5/⑥).
 *
 * The plugin is a local-first tool, but "local" is not "unauthenticated": the
 * endpoint sits behind the DSH host fence, and *every* write must act as the
 * caller the host identified — never as a user id the client sent. This suite
 * drives `ApiRoutes.handle()` directly with fake requests and asserts that.
 *
 * No network, no filesystem.
 *
 *   node tests/offline/api.test.mjs
 */
import assert from 'node:assert/strict';

import { ApiRoutes, redactDiagnostic } from '../../lib/trading/api.js';
import { TradingError } from '../../lib/trading/errors.js';
import { API_POLICY } from '../../lib/trading/config.js';
import { createSuite, exitCodeFor } from './harness.mjs';

/**
 * Home-directory fixtures are assembled at runtime instead of written literally, so the
 * repository hygiene gate (`repo.test.mjs`) keeps scanning this file for *real* leaked
 * author paths rather than flagging our own test data as one.
 */
const BACKSLASH = String.fromCharCode(92);
const winHome = (...parts) => ['C:', 'Users', ...parts].join(BACKSLASH);

/* ------------------------------------------------------------------ fakes */

function fakeReq({ method = 'GET', url = '/api/trading/status', body, headers = {} } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')];
  return {
    method,
    url,
    headers,
    complete: true,
    once() {
      return this;
    },
    on() {
      return this;
    },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

function fakeRes() {
  const res = {
    statusCode: 0,
    headers: null,
    body: '',
    headersSent: false,
    ended: false,
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(buffer) {
      if (buffer) this.body += Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer);
      this.ended = true;
    },
  };
  return res;
}

async function call(api, opts) {
  const res = fakeRes();
  await api.handle(fakeReq(opts), res);
  return { status: res.statusCode, payload: res.body ? JSON.parse(res.body) : null, headers: res.headers };
}

/** A user-scoped in-memory watchlist, like the real one but without disk. */
function memoryWatchlist() {
  const users = new Map();
  const calls = [];
  const bucket = (userId) => {
    if (!users.has(userId)) users.set(userId, new Map());
    return users.get(userId);
  };
  return {
    calls,
    backend: 'memory',
    users,
    info() {
      return { backend: 'memory', size: [...users.values()].reduce((sum, m) => sum + m.size, 0), users: users.size };
    },
    async list(userId) {
      calls.push({ op: 'list', userId });
      return [...bucket(userId).values()];
    },
    async get(userId, symbol) {
      calls.push({ op: 'get', userId, symbol });
      return bucket(userId).get(symbol) || null;
    },
    async add(userId, record) {
      calls.push({ op: 'add', userId, symbol: record.symbol });
      const created = !bucket(userId).has(record.symbol);
      bucket(userId).set(record.symbol, record);
      return { item: record, created };
    },
    async remove(userId, symbol) {
      calls.push({ op: 'remove', userId, symbol });
      const removed = bucket(userId).delete(symbol);
      return { removed, symbol };
    },
    async setFavorite(userId, symbol, value) {
      calls.push({ op: 'setFavorite', userId, symbol, value });
      const item = bucket(userId).get(symbol);
      if (item) item.isFavorite = Boolean(value);
      return { symbol, isFavorite: Boolean(value), present: Boolean(item) };
    },
    async setTags(userId, symbol, tags) {
      calls.push({ op: 'setTags', userId, symbol, tags });
      const item = bucket(userId).get(symbol);
      if (item) item.tags = Array.isArray(tags) ? tags : [];
      return { symbol, tags: Array.isArray(tags) ? tags : [], present: Boolean(item) };
    },
    async reorder(userId, order) {
      calls.push({ op: 'reorder', userId, order });
      return Array.isArray(order) ? order : [];
    },
  };
}

function fakeService() {
  return {
    counters: { briefs: 0 },
    cache: { backendName: 'memory' },
    resolveSymbol(symbol, market) {
      const text = String(symbol || '').trim().toUpperCase();
      assert.ok(text, 'the service must never be asked for an empty symbol');
      return { symbol: text, market: market || 'US' };
    },
    async getQuote(symbol, opts = {}) {
      return {
        data: { symbol, name: 'Apple Inc.', nameZh: '苹果', exchange: 'NASDAQ', currency: 'USD', price: 230.1, timestamp: Date.now() },
        meta: { stale: false, marketOpen: true, provider: 'fake', market: opts.market || 'US' },
      };
    },
    async getTechnicals(symbol) {
      return { data: { symbol, asOf: Date.now(), rsi14: 55.2 }, meta: { stale: false } };
    },
    async getProfile(symbol) {
      return {
        data: {
          symbol,
          description: 'fake',
          analysts: { count: 39, targetMean: 332.68, rating: 'buy', ratingMean: 2.25, targetHigh: 405, targetLow: 250 },
        },
        meta: { stale: false },
      };
    },
    async getNews(symbol, opts = {}) {
      return {
        data: [
          { id: 'n1', title: `${symbol} ships a thing`, publisher: 'Wire', link: 'https://example.test/a', at: Date.now() - 3_600_000 },
          { id: 'n2', title: 'Analysts weigh in', link: 'https://example.test/b', at: null },
        ],
        meta: { stale: false, limit: opts.limit || 6, market: opts.market || 'US' },
      };
    },
    async getNewsFeed(symbols, opts = {}) {
      return {
        data: symbols.map((symbol) => ({ id: `f-${symbol}`, symbol, title: `${symbol} headline`, link: `https://example.test/${symbol}`, at: Date.now() })),
        meta: { symbols, count: symbols.length, missing: [], limit: opts.limit || 8 },
      };
    },
    async getCandles(symbol) {
      return { data: { candles: [] }, meta: { stale: false } };
    },
    async listIndices() {
      return { market: 'US', indices: [] };
    },
    async listCrypto() {
      return { market: 'CRYPTO', indices: [] };
    },
    status() {
      return { counters: { ...this.counters }, cache: { backend: 'memory' }, providers: [] };
    },
  };
}

function fakeAi() {
  const briefs = [];
  return {
    briefs,
    status() {
      return { available: true, route: 'deepseek-official/deepseek-flash', model: 'deepseek-flash' };
    },
    async analyzeStock(snapshot) {
      return { symbol: snapshot.symbol, markdown: '# analysis' };
    },
    async watchlistBrief(snapshot, opts) {
      briefs.push({ snapshot, opts });
      return { markdown: '# brief', stocks: snapshot.stocks.length, asOf: snapshot.asOf };
    },
  };
}

function fakeSettings() {
  const byUser = new Map();
  const calls = [];
  return {
    calls,
    async get(userId) {
      calls.push({ op: 'get', userId });
      return byUser.get(userId) || { userId, lang: 'en', updatedAt: null, storage: 'memory' };
    },
    async patch(userId, patch) {
      calls.push({ op: 'patch', userId, patch });
      const next = { ...(byUser.get(userId) || {}), ...patch, userId, updatedAt: Date.now(), storage: 'memory' };
      byUser.set(userId, next);
      return next;
    },
  };
}

function buildApi(opts = {}) {
  const watchlist = opts.watchlist || memoryWatchlist();
  const ai = opts.ai || fakeAi();
  const settings = opts.settings || fakeSettings();
  const service = opts.service || fakeService();
  let currentUser = opts.user || 'local-1';
  const api = new ApiRoutes({
    service,
    ai,
    watchlist,
    // 0.8.0: identity is an object ({id, source, persistent}); there is no
    // `userId` shortcut any more, because a missing identity must refuse
    // per-user data instead of silently sharing one bucket.
    identity: opts.identity === undefined ? () => ({ id: currentUser, source: 'test', persistent: true }) : opts.identity,
    // 0.8.0 default: an admitting host fence. A test that wants the fail-closed
    // path passes `connection: null` explicitly (see fence.test.mjs).
    connection: opts.connection === undefined ? { requestRejection: () => undefined } : opts.connection,
    settings,
    logger: opts.logger || null,
    config: { problems: [] },
  });
  return { api, watchlist, ai, settings, service, setUser: (id) => { currentUser = id; } };
}

const suite = createSuite('api: host fence and per-user isolation');

await suite.check('the host fence is honoured before anything else runs', async () => {
  const watchlist = memoryWatchlist();
  const forbidden = buildApi({ watchlist, connection: { requestRejection: () => 403 } });
  const blocked = await call(forbidden.api, { method: 'POST', url: '/api/trading/watchlist', body: { symbol: 'AAPL' } });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.payload.error.code, 'FORBIDDEN');
  assert.deepEqual(watchlist.calls, [], 'a rejected request must not reach the store');

  const anonymous = buildApi({ watchlist, connection: { requestRejection: () => 401 } });
  const denied = await call(anonymous.api, { method: 'GET', url: '/api/trading/watchlist' });
  assert.equal(denied.status, 401);
  assert.equal(denied.payload.error.code, 'UNAUTHENTICATED');
  assert.deepEqual(watchlist.calls, []);

  const trusted = buildApi({ watchlist, connection: { requestRejection: () => undefined } });
  const allowed = await call(trusted.api, { method: 'GET', url: '/api/trading/watchlist' });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.payload.ok, true);
  assert.deepEqual(watchlist.calls, [{ op: 'list', userId: 'local-1' }]);
  return '403 / 401 / pass-through';
});

await suite.check('a host without a fence is refused with 503 and consumes no quota (0.8.0 fail closed)', async () => {
  const errors = [];
  const { api } = buildApi({ connection: null, logger: { error: (m) => errors.push(m), warn: () => {} } });
  const first = await call(api, { method: 'GET', url: '/api/trading/watchlist' });
  const second = await call(api, { method: 'GET', url: '/api/trading/watchlist' });
  assert.equal(first.status, 503, 'with no host fence the route must refuse, not open');
  assert.equal(first.payload.error.code, 'HOST_SECURITY_UNAVAILABLE');
  assert.equal(second.status, 503);
  assert.ok(errors.some((m) => /refusing GET/.test(m)), 'every refusal is announced at error level');
  assert.equal(api.fenceFailures, 2, 'the refusals are counted');
  // The fence runs before the inbound budget, so a refused caller cannot even
  // spend the shared quota bucket.
  const limits = api.limitsView();
  assert.ok(
    limits.requests.every((row) => row.used === 0),
    'a refused request never lands in the quota buckets',
  );
  return '503 twice + 2 fenceFailures + no quota spent';
});

await suite.check('every watchlist write acts as the caller, not as the body says', async () => {
  const { api, watchlist } = buildApi({ user: 'local-1' });
  const attempts = [
    { method: 'POST', url: '/api/trading/watchlist', body: { symbol: 'AAPL', userId: 'attacker', user: 'attacker' } },
    { method: 'PATCH', url: '/api/trading/watchlist/AAPL?userId=attacker', body: { isFavorite: true, userId: 'attacker' } },
    { method: 'DELETE', url: '/api/trading/watchlist/AAPL?user=attacker' },
    { method: 'POST', url: '/api/trading/watchlist/order', body: { symbols: ['AAPL'], userId: 'attacker' } },
  ];
  for (const attempt of attempts) {
    const result = await call(api, attempt);
    assert.equal(result.status, 200, `${attempt.method} ${attempt.url} → ${JSON.stringify(result.payload)}`);
  }
  const wrongUser = watchlist.calls.filter((entry) => entry.userId !== 'local-1');
  assert.deepEqual(wrongUser, [], 'no route may use an identity taken from the request');
  assert.ok(watchlist.calls.some((entry) => entry.op === 'add'));
  assert.ok(watchlist.calls.some((entry) => entry.op === 'setFavorite'));
  assert.ok(watchlist.calls.some((entry) => entry.op === 'remove'));
  assert.ok(watchlist.calls.some((entry) => entry.op === 'reorder'));
  return `${watchlist.calls.length} store calls, all as local-1`;
});

await suite.check('1.1: PATCH /watchlist/:symbol accepts a tags set (1.0.x)', async () => {
  const { api, watchlist } = buildApi();
  const setup = await call(api, { method: 'POST', url: '/api/trading/watchlist', body: { symbol: 'AAPL' } });
  assert.equal(setup.status, 200);

  const tagged = await call(api, { method: 'PATCH', url: '/api/trading/watchlist/AAPL', body: { tags: ['核心仓', 'watch'] } });
  assert.equal(tagged.status, 200);
  assert.deepEqual(tagged.payload.value.item.tags, ['核心仓', 'watch']);
  assert.ok(watchlist.calls.some((entry) => entry.op === 'setTags' && entry.symbol === 'AAPL'));

  const bad = await call(api, { method: 'PATCH', url: '/api/trading/watchlist/AAPL', body: { tags: 'core' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.payload.error.code, 'BAD_REQUEST');

  const dying = await call(api, { method: 'PATCH', url: '/api/trading/watchlist/AAPL', body: {} });
  assert.equal(dying.status, 400, 'neither field answers a clear bad request');
  return 'tags PATCH routes to setTags';
});

await suite.check('1.1: POST /watchlist/import restores rows, tags and favourites', async () => {
  const { api } = buildApi();
  const imported = await call(api, {
    method: 'POST',
    url: '/api/trading/watchlist/import',
    body: { items: [{ symbol: 'AAPL', tags: ['核心仓'], isFavorite: true }, { symbol: 'MSFT' }, { symbol: '' }] },
  });
  assert.equal(imported.status, 200);
  const value = imported.payload.value;
  assert.equal(value.added, 2);
  assert.equal(value.failed.length, 1);
  assert.equal(value.failed[0].reason, 'missing "symbol"');

  const listing = await call(api, { url: '/api/trading/watchlist' });
  assert.equal(listing.status, 200);
  const rows = listing.payload.value.items;
  assert.equal(rows.length, 2);
  const aapl = rows.find((row) => row.symbol === 'AAPL');
  assert.ok(aapl.isFavorite, 'the favourite flag survives the import');
  assert.deepEqual(aapl.tags, ['核心仓']);

  const bad = await call(api, { method: 'POST', url: '/api/trading/watchlist/import', body: { items: [] } });
  assert.equal(bad.status, 400);
  return 'import restores rows and reports failures';
});

await suite.check('1.1: GET /quotes fans out per-symbol and isolates failures', async () => {
  const service = fakeService();
  const asked = [];
  service.getQuote = async (symbol) => {
    asked.push(symbol);
    if (symbol === 'DEAD') throw new TradingError('DATA_UNAVAILABLE', `no market data is available for ${symbol}`);
    return { data: { symbol, price: 100, changePct: 1.2 }, meta: { stale: false } };
  };
  const { api } = buildApi({ service });

  const batch = await call(api, { method: 'GET', url: '/api/trading/quotes?symbols=XLK,dead,XLF' });
  assert.equal(batch.status, 200);
  assert.equal(batch.payload.value.length, 3, 'one entry per symbol, even when one fails');
  assert.equal(batch.payload.value[0].symbol, 'XLK');
  assert.equal(batch.payload.value[0].data.price, 100);
  assert.equal(batch.payload.value[1].error.code, 'DATA_UNAVAILABLE', 'one dead tile is isolated');
  assert.equal(batch.payload.value[1].data, null);
  assert.equal(batch.payload.value[2].symbol, 'XLF');
  assert.deepEqual(asked, ['XLK', 'DEAD', 'XLF'], 'each symbol is quoted on the server');

  const empty = await call(api, { method: 'GET', url: '/api/trading/quotes' });
  assert.equal(empty.status, 400);
  assert.equal(empty.payload.error.code, 'BAD_REQUEST');

  const dupe = await call(api, { method: 'GET', url: '/api/trading/quotes?symbols=XLK,XLK' });
  assert.equal(dupe.status, 400, 'duplicate symbols must be refused, not quoted twice');

  const tooMany = await call(api, { method: 'GET', url: `/api/trading/quotes?symbols=${'A,'.repeat(13)}B` });
  assert.equal(tooMany.status, 400);
  return `/quotes: ${asked.length} symbols fan-out, failure isolation + 3 guard rails`;
});

await suite.check('1.1: GET /closures answers the NYSE calendar without touching upstream', async () => {
  const { api } = buildApi({ service: fakeService() });
  const res = await call(api, { method: 'GET', url: '/api/trading/closures?from=2026-11-01&days=60' });
  assert.equal(res.status, 200);
  const value = res.payload.value;
  assert.equal(value.verifiedOn, '2026-11-06', 'the table must publish the day it was checked');
  assert.match(value.source, /nyse\.com/, 'the source is quoted so the claim is checkable');
  assert.equal(value.earlyCloseTime, '13:00');
  assert.deepEqual(
    value.closures.map((row) => `${row.date}:${row.close || 'closed'}`),
    ['2026-11-26:closed', '2026-11-27:13:00', '2026-12-24:13:00', '2026-12-25:closed'],
    'the window answers the anchor rows in date order',
  );
  assert.equal(value.closures[0].days, 25, 'each row carries its day offset for the UI countdown');

  const empty = await call(api, { method: 'GET', url: '/api/trading/closures?from=2026-11-28&days=3' });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.payload.value.closures, [], 'a quiet window is an empty list, not an error');

  assert.equal(value.expiries.length, 2, 'the same window carries its option expiries');
  assert.equal(value.expiries[0].date, '2026-11-20', 'the November expiry is the third Friday');
  assert.equal(value.expiries[1].quarterly, true, 'December is a quarterly expiry');
  assert.ok(/third Friday/i.test(String(value.optionExpiryRule)), 'the rule travels with the rows so the UI can explain it');

  const post = await call(api, { method: 'POST', url: '/api/trading/closures' });
  assert.equal(post.status, 400, 'the calendar is read-only');
  return `/closures: ${value.closures.length} rows, empty windows tolerated, writes refused`;
});

await suite.check('1.1: GET /news?symbols= answers the whole holdings feed at once', async () => {
  const { api } = buildApi({ service: fakeService() });
  const res = await call(api, { method: 'GET', url: '/api/trading/news?symbols=AAPL,NVDA&limit=3' });
  assert.equal(res.status, 200, 'the feed route answers');
  const value = res.payload.value;
  assert(Array.isArray(value.data), 'the feed returns rows, not an envelope of envelopes');
  assert.equal(value.data.length, 2, 'one row per symbol reaches the client');
  assert.equal(value.data[0].symbol, 'AAPL', 'each row says which holding it belongs to');
  assert.equal(value.meta.limit, 3, 'the limit reaches the service');
  const empty = await call(api, { method: 'GET', url: '/api/trading/news?symbols=,,&limit=3' });
  assert.equal(empty.status, 400, 'a blank symbol list is not a feed');
});

await suite.check('1.1: GET /news trims the headline list and refuses writes', async () => {
  const { api } = buildApi({ service: fakeService() });
  const res = await call(api, { method: 'GET', url: '/api/trading/news/AAPL?limit=4' });
  assert.equal(res.status, 200);
  const envelope = res.payload.value;
  const value = envelope.data;
  assert.equal(value.length, 2, 'the route answers the rows the service returned');
  assert.equal(value[0].link, 'https://example.test/a');
  assert.equal(envelope.meta.limit, 4, 'the limit reaches the service');

  const missing = await call(api, { method: 'GET', url: '/api/trading/news' });
  assert.equal(missing.status, 400, 'a symbol is required');

  const post = await call(api, { method: 'POST', url: '/api/trading/news/AAPL' });
  assert.equal(post.status, 400, 'news is read-only');
  return `/news: ${value.length} rows, limit forwarded, writes refused`;
});

await suite.check('POST /news/summary compresses the feed and counts without a model', async () => {
  const { api, ai } = buildApi({ service: fakeService() });
  const asked = [];
  ai.newsDigest = async (items, opts) => {
    asked.push({ symbols: [...new Set(items.map((row) => row.symbol))], opts });
    return { digest: { lines: ['NVDA：up again', 'AAPL：quiet'], lang: opts.lang }, meta: { local: false, items: items.length } };
  };
  const res = await call(api, { method: 'POST', url: '/api/trading/news/summary', body: { symbols: ['nvda', 'NVDA', 'AAPL'], lang: 'zh' } });
  assert.equal(res.status, 200, JSON.stringify(res.payload));
  assert.deepEqual(res.payload.value.digest.lines, ['NVDA：up again', 'AAPL：quiet'], 'the model lines travel untouched');
  assert.equal(res.payload.value.meta.local, false);
  assert.deepEqual(asked[0].symbols, ['NVDA', 'AAPL'], 'the feed is fetched once for the cleaned, deduped list');
  assert.equal(asked[0].opts.lang, 'zh');

  ai.newsDigest = async () => {
    throw new TradingError('AI_UNAVAILABLE', 'no model configured');
  };
  const local = await call(api, { method: 'POST', url: '/api/trading/news/summary', body: { symbols: ['AAPL'] } });
  assert.equal(local.status, 200);
  assert.equal(local.payload.value.meta.local, true);
  assert.deepEqual(local.payload.value.digest.lines, ['AAPL · 1'], 'the fallback is headline counts, never a translated title');

  const blank = await call(api, { method: 'POST', url: '/api/trading/news/summary', body: { symbols: [] } });
  assert.equal(blank.status, 400, 'an empty list is refused before any upstream call');
  const get = await call(api, { method: 'GET', url: '/api/trading/news/summary' });
  assert.equal(get.status, 400, 'the summary is POST-only');
  const post = await call(api, { method: 'POST', url: '/api/trading/news/AAPL' });
  assert.equal(post.status, 400, 'summary does not open every second segment to POST');
  return 'summary: model lines, count fallback, POST-only, cleaned symbols';
});

await suite.check('two identities sharing one store never see each other', async () => {
  const store = memoryWatchlist();
  const first = buildApi({ watchlist: store, user: 'local-1' });
  const second = buildApi({ watchlist: store, user: 'local-2' });

  await call(first.api, { method: 'POST', url: '/api/trading/watchlist', body: { symbol: 'AAPL' } });
  const other = await call(second.api, { method: 'GET', url: '/api/trading/watchlist' });
  assert.equal(other.status, 200);
  assert.deepEqual(other.payload.value.items, [], 'a new user starts empty');
  assert.equal(other.payload.value.userId, 'local-2');

  const mine = await call(first.api, { method: 'GET', url: '/api/trading/watchlist' });
  assert.deepEqual(mine.payload.value.items.map((item) => item.symbol), ['AAPL']);

  const stolen = await call(second.api, { method: 'GET', url: '/api/trading/watchlist/AAPL' });
  assert.equal(stolen.status, 404, 'a symbol owned by another user is not found, not forbidden');
  assert.equal(stolen.payload.error.code, 'NOT_FOUND');

  const deletion = await call(second.api, { method: 'DELETE', url: '/api/trading/watchlist/AAPL' });
  assert.equal(deletion.payload.value.removed, false, 'the other user cannot delete it');
  const stillThere = await call(first.api, { method: 'GET', url: '/api/trading/watchlist/AAPL' });
  assert.equal(stillThere.status, 200);
  return 'isolation holds for read, write and delete';
});

await suite.check('the AI brief reads the caller\'s rows and rejects an empty list', async () => {
  const { api, ai, watchlist } = buildApi({ user: 'local-1' });
  const empty = await call(api, { method: 'POST', url: '/api/trading/watchlist/analyze', body: {} });
  assert.equal(empty.status, 400);
  assert.match(empty.payload.error.message, /the watchlist is empty; add a stock before requesting a brief/);
  assert.equal(ai.briefs.length, 0, 'no model call for an empty list');

  await call(api, { method: 'POST', url: '/api/trading/watchlist', body: { symbol: 'AAPL' } });
  const brief = await call(api, { method: 'POST', url: '/api/trading/watchlist/analyze', body: { lang: 'zh' } });
  assert.equal(brief.status, 200, JSON.stringify(brief.payload));
  assert.equal(brief.payload.value.stocks, 1);
  assert.equal(ai.briefs.length, 1);
  assert.equal(ai.briefs[0].opts.lang, 'zh');
  assert.equal(ai.briefs[0].snapshot.stocks[0].symbol, 'AAPL');
  const views = ai.briefs[0].snapshot.analysts;
  assert.ok(Array.isArray(views) && views.length === 1, `the consensus rides along, got ${JSON.stringify(views)}`);
  assert.equal(views[0].symbol, 'AAPL');
  assert.equal(views[0].targetMean, 332.68);
  assert.equal(views[0].price, 230.1, 'the price is the quote the brief is written against, not the profile');
  assert.equal(views[0].rating, 'buy');
  assert.deepEqual(watchlist.calls.filter((c) => c.op === 'list').map((c) => c.userId), ['local-1', 'local-1']);
  return 'brief uses the caller rows';
});

await suite.check('brief: the posted positions arrive sanitised or not at all', async () => {
  const { api, ai } = buildApi({ user: 'local-1' });
  await call(api, { method: 'POST', url: '/api/trading/watchlist', body: { symbol: 'AAPL' } });
  const posted = await call(api, { method: 'POST', url: '/api/trading/watchlist/analyze', body: {
    lang: 'en',
    positions: [
      { symbol: 'nvda', shares: 10, cost: 80, today: 120, currency: 'USD' },
      { symbol: 'AAPL', shares: 1, cost: 200, value: 'ox-cart', pnl: 'nope', currency: 'usd!!!!' },
      { symbol: 'JUNK!!', shares: 3, cost: 5 },
      { symbol: 'ZERO', shares: 0, cost: 12 },
      'junk',
    ],
  } });
  assert.equal(posted.status, 200, JSON.stringify(posted.payload));
  assert.equal(ai.briefs.length, 1);
  const reader = ai.briefs[0].snapshot.reader;
  assert.ok(Array.isArray(reader) && reader.length === 2, `junk rows are dropped, got ${JSON.stringify(reader)}`);
  assert.equal(reader[0].symbol, 'NVDA');
  assert.equal(reader[0].currency, 'USD');
  assert.equal(reader[1].value, 200, 'a bogus value is recomputed from shares × cost');
  assert.equal(reader[1].currency, 'USD', 'a currency sized outside [A-Z]{2,4} defaults');
  // Nothing sent = the field is absent, never an empty array.
  const clean = await call(api, { method: 'POST', url: '/api/trading/watchlist/analyze', body: { lang: 'en' } });
  assert.equal(clean.status, 200);
  assert.equal(ai.briefs[1].snapshot.reader, null, 'no positions means the field is absent');
  return 'sanitised book on the route, absent when the reader sends nothing';
});

await suite.check('brief: without a model the caller still gets a rule edition', async () => {
  const { api, ai } = buildApi({ user: 'local-1' });
  await call(api, { method: 'POST', url: '/api/trading/watchlist', body: { symbol: 'AAPL' } });
  // The host has no LLM in this session: the route must degrade, not fail.
  ai.watchlistBrief = async () => {
    throw new TradingError('AI_UNAVAILABLE', 'no model configured');
  };
  const local = await call(api, { method: 'POST', url: '/api/trading/watchlist/analyze', body: { lang: 'zh' } });
  assert.equal(local.status, 200, JSON.stringify(local.payload));
  const value = local.payload.value;
  assert.equal(value.meta.local, true, 'the payload says a rule edition was written');
  assert.equal(value.meta.ai, false);
  assert.equal(value.brief.local, true);
  assert.equal(value.brief.stocksTracked, 1);
  assert.ok(value.brief.headline, 'a headline is still written');
  assert.ok(Array.isArray(value.brief.suggestions), 'the derived action list rides along');
  assert.ok(value.brief.suggestions.length >= 1, 'at least one line, or the card would look empty');
  // The fact-card digest rides along so hover tooltips can cite the same numbers.
  assert.ok(Array.isArray(value.meta.stocks) && value.meta.stocks.length === 1, 'mea stocks shipped');
  assert.equal(value.meta.stocks[0].symbol, 'AAPL');
  assert.ok(Number.isFinite(value.meta.stocks[0].price), 'a price is present');
  assert.ok(!('name' in value.meta.stocks[0]) && !('tags' in value.meta.stocks[0]), 'digest stays numeric-only');

  // Any other error is a real failure and must not be swallowed by the fallback.
  ai.watchlistBrief = async () => {
    throw new TradingError('UPSTREAM_ERROR', 'the model endpoint answered 500', { status: 500 });
  };
  const broken = await call(api, { method: 'POST', url: '/api/trading/watchlist/analyze', body: {} });
  assert.ok(broken.status >= 500, `an upstream failure must surface, got ${broken.status}`);
  assert.equal(broken.payload.error.code, 'UPSTREAM_ERROR');
  return 'rule edition when no model, real error otherwise';
});

await suite.check('preferences are stored per user as well', async () => {
  const store = fakeSettings();
  const { api, setUser } = buildApi({ settings: store, user: 'local-1' });
  const saved = await call(api, { method: 'PATCH', url: '/api/trading/settings', body: { lang: 'zh' } });
  assert.equal(saved.status, 200);
  assert.equal(saved.payload.value.lang, 'zh');
  assert.deepEqual(store.calls.at(-1), { op: 'patch', userId: 'local-1', patch: { lang: 'zh' } });

  const read = await call(api, { method: 'GET', url: '/api/trading/settings' });
  assert.equal(read.payload.value.lang, 'zh');
  assert.equal(read.payload.value.userId, 'local-1');

  setUser('local-2');
  const second = await call(api, { method: 'GET', url: '/api/trading/settings' });
  assert.equal(second.payload.value.userId, 'local-2');
  assert.equal(second.payload.value.lang, 'en', 'preferences do not leak across users');
  assert.ok(store.calls.every((c) => c.userId === 'local-1' || c.userId === 'local-2'));

  const bad = await call(api, { method: 'PATCH', url: '/api/trading/settings', body: { lang: 'klingon' } });
  assert.equal(bad.status, 400);
  assert.match(bad.payload.error.message, /unsupported language "klingon"/);
  return 'per-user preferences';
});

await suite.check('the API publishes what is configurable, not how to configure it in code', async () => {
  const { api } = buildApi();
  const config = api.publicConfig();
  assert.deepEqual(config.markets, ['US']);
  assert.equal(config.networkMode, 'auto');
  assert.deepEqual(config.providerChainProblems, []);
  for (const market of config.markets) {
    assert.ok(Array.isArray(config.providerChains[market]) && config.providerChains[market].length, `${market} has no published chain`);
  }
  assert.equal(config.watchlistBackend, 'memory');
  assert.equal(config.cacheBackend, 'memory');
  // Task B3: the API must state the storage scope instead of leaving it implied.
  assert.equal(config.storage.scope, 'profile-local');
  assert.equal(config.storage.crossDevice, false);
  assert.match(config.storage.note, /local DSH profile/i);
  const status = await call(api, { method: 'GET', url: '/api/trading/status' });
  assert.equal(status.status, 200);
  assert.equal(status.payload.value.userId, 'local-1');
  assert.equal(status.payload.value.config.networkMode, 'auto');
  return `chains ${config.markets.map((m) => config.providerChains[m].length).join('/')}`;
});

await suite.check('bad requests are refused with a usable message', async () => {
  const { api } = buildApi();
  const noSymbol = await call(api, { method: 'POST', url: '/api/trading/watchlist', body: {} });
  assert.equal(noSymbol.status, 400);
  assert.match(noSymbol.payload.error.message, /POST \/watchlist requires a "symbol" field/);

  const badMethod = await call(api, { method: 'DELETE', url: '/api/trading/watchlist' });
  assert.equal(badMethod.status, 400);
  assert.match(badMethod.payload.error.message, /method not allowed here; use GET, POST/);

  const badJson = await call(api, { method: 'POST', url: '/api/trading/watchlist', body: '{not json' });
  assert.equal(badJson.status, 400);
  assert.match(badJson.payload.error.message, /request body is not valid JSON/);

  const tooBig = await call(api, { method: 'POST', url: '/api/trading/watchlist', body: JSON.stringify({ symbol: 'AAPL', pad: 'x'.repeat(70 * 1024) }) });
  assert.equal(tooBig.status, 400);
  assert.match(tooBig.payload.error.message, /request body is too large/);

  const nowhere = await call(api, { method: 'GET', url: '/api/trading/nope' });
  assert.equal(nowhere.status, 404);
  assert.equal(nowhere.payload.error.code, 'NOT_FOUND');
  assert.match(nowhere.payload.error.message, /no Trading Mode endpoint at GET \/api\/trading\/nope/);

  const badMarket = await call(api, { method: 'GET', url: '/api/trading/indices?market=MARS' });
  assert.equal(badMarket.status, 400);
  assert.match(badMarket.payload.error.message, /market MARS is not supported/);
  return 'symbol, method, JSON, size, 404, market';
});

await suite.check('the fence and the isolation rules survive a store that throws', async () => {
  const broken = memoryWatchlist();
  broken.list = async () => {
    throw new Error('disk is gone');
  };
  const { api } = buildApi({ watchlist: broken });
  const result = await call(api, { method: 'GET', url: '/api/trading/watchlist' });
  assert.equal(result.status, 500);
  assert.equal(result.payload.ok, false);
  assert.equal(result.payload.error.code, 'INTERNAL');
  assert.equal(result.headers['cache-control'], 'no-store, no-cache, must-revalidate');
  return 'reported, not swallowed';
});

// --------------------------------------------------- 0.7.0 P0-4: inbound limits

await suite.check('a request burst is refused with 429 and a Retry-After header', async () => {
  const { api, watchlist } = buildApi();
  // Cheap GETs only: this must not consume the expensive buckets' quota.
  let refused = null;
  for (let i = 0; i < API_POLICY.perUser + 5; i += 1) {
    const result = await call(api, { method: 'GET', url: '/api/trading/watchlist' });
    if (result.status === 429) {
      refused = result;
      break;
    }
    assert.equal(result.status, 200, `request ${i + 1} should be allowed`);
  }
  assert.ok(refused, `the general per-user budget (${API_POLICY.perUser}) was never enforced`);
  assert.equal(refused.payload.ok, false);
  assert.equal(refused.payload.error.code, 'RATE_LIMITED');
  assert.match(refused.payload.error.message, /too many/i);
  assert.ok(refused.payload.error.retryAfterMs > 0, 'the error must carry a retry hint');
  assert.equal(refused.headers['retry-after'], String(Math.ceil(refused.payload.error.retryAfterMs / 1000)));
  const reached = watchlist.calls.length;
  await call(api, { method: 'GET', url: '/api/trading/watchlist' });
  assert.equal(watchlist.calls.length, reached, 'a refused request must not reach the service');
  return `refused after ${reached} requests, retry-after ${refused.headers['retry-after']}s`;
});

await suite.check('the expensive buckets are stricter than the general budget', async () => {
  const calls = [];
  const service = fakeService();
  const original = service.getQuote.bind(service);
  service.getQuote = async (symbol, opts) => {
    calls.push(symbol);
    return original(symbol, opts);
  };
  const ai = fakeAi();
  const { api } = buildApi({ service, ai });
  const limit = API_POLICY.expensive.analyze.perUser;
  let refused = null;
  for (let i = 0; i < limit + 2; i += 1) {
    const result = await call(api, { method: 'POST', url: '/api/trading/analyze/AAPL', body: { lang: 'en' } });
    if (result.status === 429) {
      refused = result;
      break;
    }
    assert.equal(result.status, 200, `analysis ${i + 1} should be allowed`);
  }
  assert.ok(refused, `the per-user analysis budget (${limit}) was never enforced`);
  assert.equal(refused.payload.error.code, 'RATE_LIMITED');
  assert.ok(limit < API_POLICY.perUser, 'the analysis budget must be stricter than the general one');
  // A different surface must still work: the quota is per bucket, not global.
  const quote = await call(api, { method: 'GET', url: '/api/trading/quote/AAPL' });
  assert.equal(quote.status, 200);
  return `analysis capped at ${limit}, quotes unaffected`;
});

await suite.check('concurrent expensive work is gated, not queued forever', async () => {
  const service = fakeService();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  service.getQuote = async (symbol) => {
    await gate;
    return { data: { symbol, price: 1, timestamp: Date.now() }, meta: { stale: false } };
  };
  const { api } = buildApi({ service });
  const inflight = [];
  for (let i = 0; i < API_POLICY.maxConcurrentAnalyses; i += 1) {
    inflight.push(call(api, { method: 'POST', url: `/api/trading/analyze/AAPL?x=${i}`, body: { lang: 'en' } }));
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  const blocked = await call(api, { method: 'POST', url: '/api/trading/analyze/MSFT', body: { lang: 'en' } });
  assert.equal(blocked.status, 429, 'the concurrency cap must answer 429 rather than pile up');
  assert.equal(blocked.payload.error.code, 'RATE_LIMITED');
  release();
  const settled = await Promise.all(inflight);
  for (const result of settled) assert.equal(result.status, 200, `an admitted analysis must still finish: ${JSON.stringify(result.payload)}`);
  const after = await call(api, { method: 'POST', url: '/api/trading/analyze/AAPL', body: { lang: 'en' } });
  assert.equal(after.status, 200, 'slots must be released when the work finishes');
  return `cap ${API_POLICY.maxConcurrentAnalyses} enforced, then released`;
});

await suite.check('/status publishes head-room and never leaks a URL, host or path', async () => {
  const service = fakeService();
  service.status = () => ({
    counters: { quotes: 1 },
    providers: [{ id: 'eastmoney', healthy: true, base: 'https://push2.eastmoney.com/api/qt/stock/get', lastError: null }],
    lastError:
      `eastmoney failed at https://push2.eastmoney.com/api/qt/stock/get?secid=1.600519 (10.0.0.7:443) and the cache at ${winHome('someone', '.dsh', 'cache.json')} is stale`,
    index: '^VIX',
    symbol: '600519.SH',
    crypto: 'BTC-USD',
  });
  const { api } = buildApi({ service });
  const status = await call(api, { method: 'GET', url: '/api/trading/status' });
  assert.equal(status.status, 200);
  const value = status.payload.value;
  assert.ok(value.limits, 'the operator must be able to see remaining quota');
  assert.ok(Array.isArray(value.limits.requests), 'limits must list the counted buckets');
  const providers = value.providers || value.service?.providers;
  assert.ok(Array.isArray(providers) && providers.length, 'providers must still be reported');
  assert.equal(providers[0].id, 'eastmoney', 'the provider id is diagnostic, not secret');
  assert.equal(providers[0].healthy, true);
  const text = JSON.stringify(value);
  assert.ok(!text.includes('https://push2.eastmoney.com/api'), `a URL leaked: ${text}`);
  assert.ok(!text.includes('10.0.0.7'), 'an IP leaked');
  assert.ok(!text.includes(winHome('someone')), 'an absolute path leaked');
  assert.match(JSON.stringify(value.lastError ?? {}), /redacted|push2\.eastmoney\.com\/…|\[redacted-host\]/);
  // Symbols and provider ids must survive redaction.
  return 'limits reported, diagnostics redacted';
});

await suite.check('earnings: the calendar route answers, and a symbol filter keeps one name', async () => {
  // The route used to call a factory that was never imported: every calendar
  // request threw at runtime and the suite never noticed, because the route had
  // no test. The class is patched instead of the network, so this stays offline.
  const { EarningsCalendar } = await import('../../lib/trading/calendar.js');
  const original = EarningsCalendar.prototype.window;
  const rows = [
    { symbol: 'AAPL', date: '2026-11-20', session: 'post', epsForecast: 1.5 },
    { symbol: 'MSFT', date: '2026-11-19', session: 'pre', epsForecast: 3.1 },
  ];
  EarningsCalendar.prototype.window = async () => ({
    from: '2026-11-07',
    to: '2026-11-28',
    today: '2026-11-07',
    dates: ['2026-11-19', '2026-11-20'],
    events: rows,
    bySymbol: { MSFT: rows[1], AAPL: rows[0] },
    failed: [],
    source: 'nasdaq',
    timestamp: 1,
  });
  try {
    const { api } = buildApi();
    const whole = await call(api, { method: 'GET', url: '/api/trading/earnings?days=21' });
    assert.equal(whole.status, 200, `the calendar route must answer, got ${whole.status}`);
    assert.equal(whole.payload.value.events.length, 2, 'no filter means the whole window');
    // The keyed copy used to ride beside the list and made half of every answer a
    // duplicate of the other half; the list is now the only shape on the wire.
    assert(!('bySymbol' in whole.payload.value), 'the window still ships a second copy of every row');

    const one = await call(api, { method: 'GET', url: '/api/trading/earnings?days=21&symbol=aapl' });
    assert.equal(one.status, 200);
    assert.equal(one.payload.value.symbol, 'AAPL', 'the filter echoes the ticker it resolved');
    assert.equal(one.payload.value.events.length, 1, 'only the requested name is shipped');
    assert.equal(one.payload.value.events[0].symbol, 'AAPL');
    assert(!('bySymbol' in one.payload.value), 'the filtered answer repeats the row as a keyed copy');

    const none = await call(api, { method: 'GET', url: '/api/trading/earnings?days=21&symbol=ZZZZ' });
    assert.equal(none.status, 200, 'an empty answer is not an error');
    assert.equal(none.payload.value.events.length, 0);
    assert(!('bySymbol' in none.payload.value), 'an empty answer still carries the dropped shape');

    // A watchlist names the tickers on screen, which is a few rows out of a few
    // hundred; the answer keeps only those and echoes what it narrowed to.
    const some = await call(api, { method: 'GET', url: '/api/trading/earnings?days=21&symbols=aapl,%20msft,aapl' });
    assert.equal(some.status, 200, 'a symbols filter must answer');
    assert.deepEqual(some.payload.value.symbols, ['AAPL', 'MSFT'], `the echo lost or duplicated a ticker: ${JSON.stringify(some.payload.value.symbols)}`);
    assert.equal(some.payload.value.events.length, 2, 'the filtered window kept the wrong rows');

    const stray = await call(api, { method: 'GET', url: '/api/trading/earnings?days=21&symbols=ZZZZ' });
    assert.equal(stray.status, 200);
    assert.equal(stray.payload.value.events.length, 0, 'an unknown ticker still shipped rows');

    const blank = await call(api, { method: 'GET', url: '/api/trading/earnings?days=21&symbols=,,' });
    assert.equal(blank.payload.value.events.length, 2, 'a blank filter must fall back to the whole window');
  } finally {
    EarningsCalendar.prototype.window = original;
  }
  return 'route answers one list; the symbol filter shrinks it';
});

await suite.check('bootstrap: the first paint carries chains, and rows carry only the staleness they print', async () => {
  const chains = { US: { primary: 'fake', chain: ['fake'] } };
  const service = {
    ...fakeService(),
    chains: () => chains,
    status: () => ({ providers: [{ id: 'fake', healthy: true }], chains, cache: { entries: 12 }, counters: { briefs: 0 } }),
  };
  const { api } = buildApi({ service });
  await call(api, { method: 'POST', url: '/api/trading/watchlist', body: { symbol: 'AAPL' } });
  const boot = await call(api, { method: 'GET', url: '/api/trading/bootstrap' });
  assert.equal(boot.status, 200);
  const value = boot.payload.value;
  assert.deepEqual(value.chains, chains, 'the footer line needs the chain head');
  assert.equal(value.status, undefined, 'the whole status blob belongs to /status, not the first paint');
  const row = value.items.find((item) => item.symbol === 'AAPL');
  assert.ok(row, 'bootstrap lost the watchlist row');
  assert.deepEqual(
    Object.keys(row.quoteMeta).sort(),
    ['stale', 'staleReason'],
    'a row only asks whether its price is stale, and why',
  );
  assert.equal(row.quoteMeta.stale, false);
  // A service without the cheap accessor still answers, so an older host keeps working.
  const legacy = buildApi({ service: { ...fakeService(), status: () => ({ chains }) } });
  const fallback = await call(legacy.api, { method: 'GET', url: '/api/trading/bootstrap' });
  assert.deepEqual(fallback.payload.value.chains, chains, 'the status fallback stopped answering');
  return 'chains only, meta trimmed to stale + reason';
});

await suite.check('watchlist rows: a quote is cut to the fields the list paints', async () => {
  const { api } = buildApi();
  await call(api, { method: 'POST', url: '/api/trading/watchlist', body: { symbol: 'AAPL' } });
  const boot = await call(api, { method: 'GET', url: '/api/trading/bootstrap' });
  const row = boot.payload.value.items.find((item) => item.symbol === 'AAPL');
  assert.ok(row, 'the row is missing from the first paint');
  assert.deepEqual(
    Object.keys(row.quote).sort(),
    ['currency', 'price', 'symbol', 'timestamp'],
    'the row carries fields no screen paints',
  );
  for (const dropped of ['open', 'high', 'low', 'previousClose', 'volume', 'source', 'provider', 'delaySeconds', 'freshness', 'name', 'exchange', 'nameZh']) {
    assert.equal(row.quote[dropped], undefined, `the row still carries ${dropped}`);
  }
  // The three optional fields survive when a quote has them: a pre-market
  // block and a stale flag are exactly what the row prints.
  const rich = {
    ...fakeService(),
    getQuote: async (symbol) => ({
      data: {
        symbol, market: 'US', currency: 'USD', price: 230.1, change: 1.2, changePct: 0.52,
        timestamp: Date.now(), open: 229, high: 231, low: 228, previousClose: 228.9,
        volume: 1234, source: 'fake', provider: 'fake', delaySeconds: 15, freshness: 'live',
        name: 'Apple Inc.', exchange: 'NASDAQ', nameZh: '苹果', stale: true,
        extended: { session: 'pre', price: 231.4, change: 1.3, changePct: 0.56 },
      },
      meta: { stale: true, staleReason: 'closed', marketOpen: false },
    }),
  };
  const richApi = buildApi({ service: rich });
  await call(richApi.api, { method: 'POST', url: '/api/trading/watchlist', body: { symbol: 'MSFT' } });
  const richBoot = await call(richApi.api, { method: 'GET', url: '/api/trading/bootstrap' });
  const richRow = richBoot.payload.value.items.find((item) => item.symbol === 'MSFT');
  assert.deepEqual(
    Object.keys(richRow.quote).sort(),
    ['change', 'changePct', 'currency', 'extended', 'market', 'price', 'stale', 'symbol', 'timestamp'],
    'the keep-list dropped a field the row can print',
  );
  assert.equal(richRow.quote.extended.price, 231.4, 'the pre-market block is painted, so it must survive');
  assert.equal(richRow.quote.stale, true);
  assert.equal(richRow.quote.open, undefined);
  // The detail page reads /quote/<symbol>, so it must keep the whole object.
  const detail = await call(api, { method: 'GET', url: '/api/trading/quote/AAPL?market=US' });
  assert.equal(detail.status, 200);
  const quote = detail.payload.value.data;
  assert.deepEqual(
    Object.keys(quote).sort(),
    ['currency', 'exchange', 'name', 'nameZh', 'price', 'symbol', 'timestamp'],
    'the single-symbol route must keep every field it was given',
  );
  assert.equal(quote.name, 'Apple Inc.', 'the name the list drops still belongs to the detail page');
  // A list quote is never null-safe by accident: a failing quote still yields null.
  const broken = buildApi({ service: { ...fakeService(), getQuote: async () => { throw new Error('gone'); } } });
  await call(broken.api, { method: 'POST', url: '/api/trading/watchlist', body: { symbol: 'AAL' } });
  const sad = await call(broken.api, { method: 'GET', url: '/api/trading/bootstrap' });
  const dead = sad.payload.value.items.find((item) => item.symbol === 'AAL');
  assert.equal(dead.quote, null, 'a failed quote must stay null, not an empty object');
  return 'list quote trimmed';
});

await suite.check('redactDiagnostic keeps identifiers while hiding infrastructure', () => {
  assert.equal(redactDiagnostic('https://push2.eastmoney.com/api/qt/stock/get?secid=1.600519&f=1'), 'https://push2.eastmoney.com/…');
  assert.equal(redactDiagnostic('failed at 10.0.0.7:443'), 'failed at [redacted-ip]:443');
  assert.equal(redactDiagnostic(`cache file ${winHome('me', '.dsh', 'cache.json')} unreadable`), 'cache file …/cache.json unreadable');
  assert.equal(redactDiagnostic('see /var/tmp/dsh/cache.json'), 'see …/cache.json');
  assert.equal(redactDiagnostic('600519.SH is unavailable'), '600519.SH is unavailable');
  assert.equal(redactDiagnostic('BTC-USD is unavailable'), 'BTC-USD is unavailable');
  assert.equal(redactDiagnostic(42), 42);
  return 'URL/IP/path redacted, symbols untouched';
});

await suite.check('news: a cache entry that is not a list is treated as no news', async () => {
  // The guard lives in the service, so assert the source shape: the point is that
  // a half-written cache entry can never reach the route as a broken list.
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../../lib/trading/service.js', import.meta.url), 'utf8');
  assert.ok(source.includes('const rows = Array.isArray(result.value) ? result.value : [];'), 'getNews no longer guards the cached shape');
  assert.ok(source.includes("return this.envelope(rows, result, { freshnessKind: 'news' });"), 'the guarded list is not what gets enveloped');
  return 'news shape guarded';
});

process.exit(exitCodeFor(suite.finish()));
