/**
 * dsh-trading-mode / lib/client.js
 *
 * 客户端半侧。必须是一个「普通副作用脚本」：加载时调用
 * window.__ModuleLoader__.load({ id, factory })，factory 通过 require 取模块。
 * 不能有顶层 ESM export/import（react 由 factory 的 require 取得）。
 *
 * 注册内容：
 *   - 左侧栏「Trading Mode」入口 → 侧栏面板行（sidebar.panellist）+ 主面板（main）
 *   - 不注册会话标题栏按钮，也不使用浮层：左侧栏是唯一入口
 *
 * 应用结构（策划案 §25/§27）：
 *   Home  = Search Stocks（唯一搜索框，悬浮结果层 + 每行 + 加入自选）+ My Watchlist（价格/涨跌%）
 *           + [ 浏览上市清单 ]（按需展开）+ AI Watchlist Brief
 *   Detail= 公司名/symbol/交易所/价格/涨跌幅/Updated + 区间切换 + K 线 + Market Data
 *           + Technical Indicators + AI Analysis + Ask DeepSeek + TradingView（保留原功能）
 *
 * 所有行情一律来自 /api/trading（§50：前端不直连任何数据源，不解析第三方字段）。
 * 行情新鲜度只说 "Updated …" / "Data may be delayed" / "Last available data"，
 * 绝不宣称 Live / Real-time（§21）。
 *
 * 语言：英文是源语言，字典以「英文字面量」为 key，缺翻译时回落到英文而不是裸露 key。
 * 默认跟随 DSH 的 locale（ctx.get('locale')），也可在面板右上角手动切换 EN / 中文；
 * 手动选择通过 PATCH /api/trading/settings 持久化，并同时决定 AI 分析输出语言。
 */

    // The load-time twin of CrashBoundary: a throw while the factory body runs
    // (a misuse of a top-level const, a broken require) never mounts React, so
    // the panel would be pure blank. Paint a fixed banner into document.body;
    // every branch is guarded because some probe hosts have no DOM at all.
    function tmCrashBanner(error) {
      let message = ''
      try {
        message = String((error && error.message) || error || 'unknown error')
      } catch (_) {
        message = 'unknown error'
      }
      try {
        if (typeof console !== 'undefined' && console.error) console.error('[trading-mode] load failed', error)
      } catch (_) {
        /* console can be absent */
      }
      try {
        if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') return
        const box = document.createElement('div')
        box.setAttribute('style', [
          'position:fixed', 'left:0', 'right:0', 'bottom:0', 'z-index:2147483647',
          'padding:14px 18px', 'font:13px/1.5 -apple-system,BlinkMacSystemFont,sans-serif',
          'background:#7a1f1f', 'color:#fff',
        ].join(';'))
        const headline = '[trading-mode] The panel could not start. ' + message
        // A banner with no way out is a dead end: the panel stays blank until the
        // page is reloaded, and nothing on screen says so. A throw here is almost
        // always the client bundle being read while the file was still being
        // written, so a reload is the actual remedy — offer it, do not describe it.
        const hint = 'Reloading this window re-reads the panel. If the same message comes back, the failure is in the code, not the load.'
        if (typeof box.appendChild !== 'function') {
          // Bare probe hosts hand back a node with no children at all; the text
          // still has to arrive, so keep the single-node path.
          box.textContent = headline + ' ' + hint
          document.body.appendChild(box)
          return
        }
        const line = document.createElement('div')
        line.textContent = headline
        box.appendChild(line)
        const note = document.createElement('div')
        note.setAttribute('style', 'margin-top:4px;font-size:12px;opacity:.85')
        note.textContent = hint
        box.appendChild(note)
        if (typeof location !== 'undefined' && location && typeof location.reload === 'function') {
          const retry = document.createElement('button')
          retry.type = 'button'
          retry.textContent = 'Reload'
          retry.setAttribute('style', [
            'margin-top:8px', 'padding:3px 12px', 'border-radius:6px',
            'border:1px solid rgba(255,255,255,.55)', 'background:transparent',
            'color:#fff', 'font:inherit', 'cursor:pointer',
          ].join(';'))
          if (typeof retry.addEventListener === 'function') {
            retry.addEventListener('click', () => {
              try {
                location.reload()
              } catch (_) {
                /* a host without a navigable location cannot retry */
              }
            })
          }
          box.appendChild(retry)
        }
        document.body.appendChild(box)
      } catch (_) {
        /* a host that forbids DOM writes still logs the reason above */
      }
    }

    function tmLoadFactory(require) {
    const react = require('react')
    const { createElement: h, useState, useEffect, useMemo, useRef, useCallback } = react

    // ------------------------------------------------------------------ config
    const API_BASE = '/api/trading'
    const RANGES = ['1d', '5d', '1mo', '3mo', '6mo', '1y', '5y']
    const RANGE_LABEL = { '1d': '1D', '5d': '5D', '1mo': '1M', '3mo': '3M', '6mo': '6M', '1y': '1Y', '5y': '5Y' }
    // Range → bar interval. Sent explicitly so the server never has to guess.
    const RANGE_INTERVAL = { '1d': '5m', '5d': '30m', '1mo': '1d', '3mo': '1d', '6mo': '1d', '1y': '1d', '5y': '1wk' }
    // Ranges where a weekly bar reads better than a daily one. Intraday ranges
    // stay daily-only: a month of 5m bars is noise, not detail.
    const WEEKLY_RANGES = { '1mo': true, '3mo': true, '6mo': true, '1y': true }
    const DISCLAIMER_FALLBACK =
      'This is not financial advice. Trading Mode only restates and interprets the market data supplied by configured data providers. Market data may be delayed.'

    const ICON = {
      chart: ['M3 3v18h18', 'M7 14l3-4 4 3 6-7'],
      search: ['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M20 20l-3.5-3.5'],
      star: ['M12 3l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.8 6.2 20.9l1.1-6.5L2.6 9.8l6.5-.9L12 3z'],
      close: ['M6 6l12 12', 'M18 6L6 18'],
      back: ['M15 18l-6-6 6-6'],
      plus: ['M12 5v14', 'M5 12h14'],
      refresh: ['M20 11a8 8 0 1 0-2.3 5.7', 'M20 5v6h-6'],
      bell: ['M12 4a5 5 0 0 0-5 5c0 4-1.5 5.2-2 6h14c-.5-.8-2-2-2-6a5 5 0 0 0-5-5z', 'M10 19a2 2 0 0 0 4 0'],
      grip: ['M9 6h.01', 'M15 6h.01', 'M9 12h.01', 'M15 12h.01', 'M9 18h.01', 'M15 18h.01'],
      trash: ['M4 7h16', 'M10 11v6', 'M14 11v6', 'M6 7l1 13h10l1-13', 'M9 7V4h6v3'],
      up: ['M12 19V5', 'M6 11l6-6 6 6'],
      down: ['M12 5v14', 'M6 13l6 6 6-6'],
      globe: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M3 12h18', 'M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z'],
      external: ['M14 4h6v6', 'M20 4l-9 9', 'M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5'],
      list: ['M8 6h13', 'M8 12h13', 'M8 18h13', 'M3 6h.01', 'M3 12h.01', 'M3 18h.01'],
      download: ['M12 4v11', 'M7 11l5 5 5-5', 'M4 20h16'],
      calendar: ['M5 5h14v15H5z', 'M5 10h14', 'M9 3v4', 'M15 3v4'],
    }

    function Icon({ name, size }) {
      const paths = ICON[name] || ICON.chart
      return h(
        'svg',
        {
          width: size || 15,
          height: size || 15,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        paths.map((d, i) => h('path', { key: i, d })),
      )
    }

    // -------------------------------------------------------------------- i18n
    /** Languages the panel can switch between. */
    const LANGS = ['en', 'zh']
    const LANG_LABEL = { en: 'English', zh: '中文（简体）' }
    const LANG_SHORT = { en: 'EN', zh: '中文' }

    /**
     * Panel colour schemes (user request m11109): the window is either
     * white-on-black (`dark`) or black-on-white (`light`), and every surface it
     * paints is opaque, so the conversation behind it can never show through.
     * `dark`/`light` are also the DSH theme service's built-in ids, which is why
     * the switch doubles as the surrounding interface's theme switch.
     */
    const THEME_SCHEMES = ['dark', 'light']

    /** Normalise any locale id (`en`, `en-US`, `zh`, `zh-CN`, `zh_Hant`) to a shipped language. */
    function normalizeLang(value) {
      if (typeof value !== 'string') return null
      const primary = value.trim().toLowerCase().replace(/_/g, '-').split('-')[0]
      if (primary === 'zh') return 'zh'
      if (primary === 'en') return 'en'
      return null
    }

    /**
     * Simplified-Chinese dictionary. English is the source language, so the key
     * IS the English sentence: the code stays readable and an untranslated
     * string degrades to English instead of to a raw key.
     * `{name}` placeholders are substituted by the translate function.
     */
    const ZH = {
      'Loading…': '加载中…',
      'Retry': '重试',
      'Refresh': '刷新',
      'Refresh quotes': '刷新行情',
      'Auto refresh': '自动刷新',
      'Quotes reload every minute while this tab is visible': '面板在前台时每分钟自动刷新行情',
      'Quotes only reload when you ask': '只在点刷新时更新行情',
      'Back': '返回',
      'Walk the watchlist with ←/→ · Esc goes back': '←/→ 看上一只/下一只 · Esc 返回',
      'Close': '关闭',
      'Language': '语言',
      'Follow the DSH interface language': '跟随 DSH 界面语言',
      'NYSE open': '纽市 · 开盘中',
      'NYSE closed': '纽市 · 已收盘',
      'New York {time} · NYSE holiday: {name}': '纽约 {time} · NYSE 休市：{name}',
      'New York {time} · early close at {close} ET: {name}': '纽约 {time} · {close} ET 提前收盘：{name}',
      'New York {time} · regular hours 09:30–16:00 ET; NYSE holidays and early closes included':
        '纽约 {time} · 常规时段 09:30–16:00 ET（含 NYSE 休市与 13:00 ET 提前收盘）',
      'early close {close} ET': '提前收盘 {close} ET',
      'Fundamentals (SEC EDGAR)': '财务数据（SEC EDGAR）',
      'as filed': '申报于',
      'annual': '年报',
      'quarter': '季报',
      'Source: SEC EDGAR company facts. Each row is the latest period of one kind — annual or quarterly — and the percentage is that same period a year earlier.': '数据来源：SEC EDGAR company facts。每行取同类期间（年报或季报）的最新一期，百分比为去年同期。',
      'Revenue': '营业收入',
      'Gross profit': '毛利润',
      'Operating income': '营业利润',
      'Net income': '净利润',
      'EPS (diluted)': '每股收益（摊薄）',
      'Total assets': '总资产',
      'Total liabilities': '总负债',
      'Shareholders’ equity': '股东权益',
      'Cash & equivalents': '现金及等价物',
      'Shares outstanding': '流通股本',
      'Next earnings': '下次财报',
      'A report lands all at once: the number, the guide and the reaction. The gap is usually decided after the close.': '财报一次把数字、指引和反应全砸下来，跳空多半在收盘后那一段决定。',
      'own it before this day to collect': '想拿这次分红要在这天之前持有',
    'Add to calendar': '加入日历',
    'Write the earnings day into your calendar as an all-day event': '把财报日写进日历（全天事件）',
    'a report lands all at once': '数字、指引与反应一次落地',
    'Write the ex-dividend day into your calendar as an all-day event': '把除息日写进日历（全天事件）',
      'pre-market': '盘前',
      'after close': '盘后',
      'Extended hours': '盘前盘后',
    Position: '持仓',
    cost: '成本价',
    shares: '股数',
    Cost: '成本',
    Value: '市值',
    'Open P&L': '浮动盈亏',
    'Save position': '保存持仓',
    'Record a position': '记持仓',
    'Click to edit the position': '点击可修改这笔持仓',
    'A cost basis is what turns a watched name into a position: the open P&L, the weight in your book and the account notes all read from it.': '写下成本基准，这只自选才变成一笔持仓：浮动盈亏、它在你账本里的权重、以及账户笔记，都是从这里算出来的。',
    'Fill in both fields to see what the position is worth': '两个都填，才知道这笔仓位值多少',
    'Set an alert': '设提醒',
    'Click to edit the alert': '点击可修改这条提醒',
    'A watch on price, drawdown or a one-day move — armed here, without opening the page': '对价格、回撤或单日波动的提醒：在这里就能设好，不用打开页面。',
    'Cancel': '取消',
    'price paid': '买入价',
    'share count': '股数',
    '{n} positions': '{n} 只持仓',
    held: '持仓',
    'Local only — value and open P&L use the quote loaded above.':
      '仅存在本机——市值与浮盈用的是上面已加载的行情，不额外请求。',
      'time not announced': '时间未定',
      'EPS est.': '预期 EPS',
      'in {n} days': '{n} 天后',
      'today': '今天',
      'tomorrow': '明天',
      '{n} analysts': '{n} 位分析师',
      'earnings {n}d': '财报 {n}天',
      'Data unavailable': '暂无数据',
      'Unavailable.': '暂无数据。',
      'loading bars…': '正在加载 K 线…',
      'searching…': '搜索中…',
      'Computing indicators…': '正在计算指标…',
      'Updated {time}': '更新于 {time}',
      'Data may be delayed': '数据可能延迟',
      'Last available data': '最后可用数据',
      'Risk gauges': '风险指标',
      'Open {name}: the level as of {when}': '打开 {name}：{when} 的点位',
      'Symbol': '代码',
      'Name': '名称',
      'Price': '价格',
      'Change': '涨跌额',
      'Change %': '涨跌幅',
      'Time': '时间',
      'Too many requests; the panel is protecting the upstream data sources.': '请求过于频繁；面板正在保护上游数据源。',
      'Try again in about {n} seconds.': '请在约 {n} 秒后重试。',
      'Not enough history for reliable indicators: only {n} daily bars are available (need {m}).':
        '历史数据不足，技术指标不可靠：仅有 {n} 根日 K 线（需要 {m} 根）。',
      'Not enough history for reliable indicators: only {n} daily bars are available.':
        '历史数据不足，技术指标不可靠：仅有 {n} 根日 K 线。',
      'Limited history: {n} daily bars — long-term indicators (MA200, 52-week levels, 1-year change) are not reported.':
        '历史数据有限：仅 {n} 根日 K 线，长期指标（MA200、52 周高低点、一年涨跌幅）不提供。',
      'This analysis is based on the last available data, not a live quote.': '本简报基于最后可用数据，并非实时行情。',
      'This analysis is based on delayed data.': '本简报基于延迟数据。',
      'The age of the data behind this analysis could not be established.': '无法确认本简报所用数据的时间，请以行情卡片上的时间戳为准。',
      'This deployment has no host security fence, so the panel refuses to answer rather than serve an unverifiable caller.':
        '当前部署缺少宿主安全围栏，面板拒绝应答，以免向无法验证来源的调用方提供数据。',
      'This DSH profile has no trustworthy per-user identity, so the watchlist and preferences are unavailable. Market data still works.':
        '当前 DSH profile 没有可信的用户身份，因此自选与偏好设置为不可用；行情数据仍可使用。',
      'This request did not pass the DSH host/origin check.': '该请求未通过 DSH 的 Host/Origin 校验。',
      'No authenticated DSH browser session for this request.': '该请求没有已认证的 DSH 浏览器会话。',
      'Source: {source}': '数据源：{source}',
      'cached': '缓存',
      'High {value}': '最高 {value}',
      'Low {value}': '最低 {value}',
      '{count} bars': '{count} 根 K 线',
      'partial history': '历史数据不完整',
      'The feed returned fewer bars than this range asks for; no reachable source publishes the rest.': '数据源返回的 K 线少于该区间应有的数量，当前可访问的来源没有更多历史。',
      'Interval {interval}': '周期 {interval}',
      'Last close {value}': '最新收盘 {value}',
      'Search Stocks — AAPL / Apple / 苹果 / NVIDIA / 腾讯 / 0700 / 9988': '搜索股票 — AAPL / Apple / 苹果 / NVIDIA / 腾讯 / 0700 / 9988',
      'No matching stock found.': '没有找到匹配的股票。',
      'Open {symbol}': '查看 {symbol}',
      'Recent': '最近',
      'Clear recent searches': '清除最近记录',
      'Clear': '清空',
      'Copy': '复制',
      'Copied': '已复制',
      'Copy the suggestions as text': '把全部建议复制成文字（可贴到备忘录）',
      'The brief is over 30 minutes old; regenerate it before relying on the numbers.': '简报已超过 30 分钟；依赖数字前建议重新生成。',
      'Tap a symbol to preview it; the plus adds it to your watchlist': '点代码先看看这只股票；加号把它加入自选',
  'Add to watchlist': '加入自选',
      'Clear the search': '清空搜索',
      '{count} matches — click a row to open it, + adds it to the watchlist': '{count} 条匹配 — 点击行查看详情，点 + 加入自选',
      'Browse listings': '浏览上市清单',
      More: '更多',
      Less: '收起',
      'More actions': '更多操作',
    'Favorites': '收藏',
    'Watchlist heat': '自选热度',
    'Recurring buys': '定投计划',
    '/month': '/月',
    'on day {day}': '每月 {day} 号',
    '≈ {n} shares': '≈ {n} 股',
    'Logged this month': '本月已记',
    'Due today': '今天该买',
    'Due {n} days ago': '逾期 {n} 天',
    '{n} months behind': '{n} 期未记',
    'In {n} days': '还有 {n} 天',
    'A price is needed before the fill can be recorded': '拿到行情价才能记这一笔',
    'Add this buy to the cost basis at the current price': '按当前价把这笔加进持仓成本',
    'Log this buy': '记一笔',
    'Add to watchlist': '加入自选',
    'Read as {symbol}': '按 {symbol} 搜索',
    'A pasted link or an exchange prefix is read as the ticker': '粘贴的链接或带交易所前缀的代码，会按代码搜索',
    'A recorded buy shows up only once its symbol is in the watchlist': '这个代码还不在自选里，记下的仓位不会出现在表格中',
    'Skip this month': '跳过本月',
    'Remove {symbol}': '删除 {symbol}',
    'No recurring buys yet: add one and the panel watches the day for you.': '还没有定投计划：加一条，面板每月替你盯着扣款日。',
    'Symbol': '代码',
    'Amount': '金额',
    'Day of month': '每月几号',
    'Add plan': '添加计划',
    '{n} due now': '{n} 条待扣款',
    'Sector thermometer': '板块温度计',
    'Eleven SPDR sector ETFs, one day change': '十一只行业 ETF 的当日涨跌',
    'Sector quotes unavailable': '板块行情暂不可用',
    // 1.1 tags: labels the user gives rows themselves ("核心仓"/"观察").
    'All': '全部',
    'Tags': '标签',
    'Add a tag (press Enter)': '加标签（回车确认）',
    'Remove this tag': '移除这个标签',
    'Show favourites only (click again to see everything)': '只看收藏（再点一次看全部）',
    'No favourites yet. Tap the star on a row to pin it here.': '还没有收藏——点任意一行后面的星标，收藏的会显示在这里。',
    'Nothing matches the current filters.': '当前筛选条件下没有匹配的行。',
      'Browse every listing on every market': '浏览所有市场的全部上市清单',
  'All coins': '全部币种',
      'Mark as favourite': '标记为关注',
      'Move up': '上移',
      'Move down': '下移',
      'Remove from watchlist': '从自选中移除',
      'My Watchlist': '我的自选',
      'Loading watchlist…': '正在加载自选…',
      'Your watchlist is empty. Use Search Stocks or the starter list below to add a stock.':
        '自选为空。用上面的搜索框或下面的初始清单添加股票。',
      'Starter list': '初始清单',
      'AI Watchlist Brief': 'AI 自选简报',
      'View Full Analysis': '查看完整分析',
      // Kept for pages still running the previous bundle, where the header
      // button existed; the card itself no longer renders that button.
      'Generate Brief': '生成简报',
      'Analysing…': '分析中…',
      'DeepSeek is not available in this DSH session, so Generate Brief writes a rule-based edition: the same counts, movers, volume and derived action list, with no model in the loop.':
        '当前 DSH 会话中没有 DeepSeek，所以「生成简报」会用规则写一份：同样的计数、涨跌榜、成交量与推导出的行动建议，全程没有模型参与。',
      'Rules only': '仅为规则生成',
      'Written by the plugin from the same numbers; no model was involved.': '由插件按同一批数字算出，没有模型参与。',
      'An earlier edition of this brief': '查看上一份简报',
      'A newer edition of this brief': '查看更新的简报',
      'An earlier edition: the numbers were read at their own time.': '这是早前的一份：数字按当时的价格计算。',
      'Latest': '回到最新',
      'DeepSeek is reading your watchlist…': 'DeepSeek 正在阅读你的自选…',
      'Stocks tracked': '跟踪股票数',
      'Up': '上涨',
      'Down': '下跌',
      'Strongest mover': '涨幅最大',
      'Largest decline': '跌幅最大',
      'Unusual volume': '异动放量',
      'Key observations': '关键观察',
      'Action ideas': '行动建议',
      'Event reminders': '事件提醒',
      '{n} events in the next {days} days': '未来 {days} 天 · {n} 件',
      '{n}d window': '近 {n} 天',
      'Board context': '板块语境',
      'This week': '本周',
      'Next week': '下周',
      'Later': '更晚',
      'Group the list by tag (strongest change first; click again to restore your order)': '按标签分组（组内涨幅大者排前；再点一次恢复你的顺序）',
      'By tag': '分组',
      'By P&L': '按浮盈',
      'By event': '按事件',
    'One bar per day': '每根日线',
    'One bar per week': '每根周线',
      'Sort by the next earnings date (click again to reverse, a third click restores your order)': '按下次财报日排序（再点反序，第三次恢复你的顺序）',
      'Notify me': '提醒时通知我',
      'Send a desktop notification while this tab is in the background': '面板在后台时，把触发的提醒发成桌面通知',
      'Last 20 sessions': '近 20 个交易日',
      'Copy summary': '复制摘要',
      'Copy brief': '复制简报',
      'Save': '保存',
      'Save the brief as a text file': '把简报存成纯文本文件',
      'Save to calendar': '存入日历',
      'Download these rows to import into your calendar': '把这几行导出成日历文件，导入你自己的日历',
      'Copy the whole brief as text': '把整份简报复制成纯文本',
      'Copy this page as plain text': '把这一页复制成纯文本',
      'Change since the previous close, across these positions': '相对上一收盘的变动（这些持仓合计）',
      '{n}d': '{n} 天',
      'trend from tomorrow': '明日起有趋势',
      'Shares sold': '卖出股数',
      'Price sold': '卖出价',
      'exit price': '卖出价',
      'Realized': '已实现',
      'realized': '已实现',
      'Record the sale': '记一笔卖出',
      'Fill in both fields to see what the sale realizes': '两个字段都填上，才能看到这笔卖出赚了多少',
      'Cash from closed positions — {n} sales recorded in this browser': '已平仓落袋的钱 —— 这台浏览器记录了 {n} 笔',
    'Realized by month': '已实现盈亏（按月）',
    'By month': '按月',
    Hide: '收起',
    '{n} sales': '{n} 笔',
    'vs S&P {gap}': '相对标普 {gap}',
    'How the day compares with the S&P 500': '今天的涨跌相对标普500 的超额',
    'Share of the portfolio day': '占今天组合涨跌的份额',
    'Top mover': '最大贡献',
    'Back to the top': '回到顶部',
    'Top': '顶部',
    'Top drag': '最大拖累',
    'The position that moved the book the most today': '今天对组合影响最大的持仓',
    'Kept on this device only': '只保存在这台设备上',
    'Download the ledger as a spreadsheet': '把已实现账本下载成表格',
    'Clear the realized ledger': '清空已实现账本',
    'Press again to clear': '再按一次清空',
    'Clear': '清空',
      'A trend needs two days of records; today is the first': '趋势要连续两天都有记录，今天这版已经记下第一天',
      'Change over the last {n} days, recorded while this panel was open': '最近 {n} 天的变化（面板打开时记录的本地快照）',
      'Sort by open P&L (click again to reverse, a third click restores your order)': '按浮动盈亏排序（再点反序，第三次恢复你的顺序）',
      'Export CSV': '导出 CSV',
      'Download the watchlist as a CSV file (opens directly in Excel)': '把自选下载为 CSV 文件（Excel 可直接打开）',
      'Import': '导入',
      'Restore rows from a previous export (CSV or JSON)': '用之前导出的文件恢复自选（CSV 或 JSON）',
      '{n} price alerts restored from the file.': '同时恢复了 {n} 条价格提醒。',
      // A backup keeps two kinds of watch in two stores; naming only one would let
      // the reader believe the armed plans were lost with the rest.
      '{n} armed stops restored from the file.': '同时恢复了 {n} 个已盯守的止损。',
      'No condition for an action today — doing nothing is the plan.': '今天没有触发任何行动条件——按兵不动就是今天的方案。',
      'Import a JSON export to restore the list': '用导出的 JSON 文件恢复自选',
      'The file holds no restorable rows.': '文件里没有可恢复的自选行。',
      '{n} positions restored from the file.': '从文件里恢复了 {n} 只持仓。',
      'Restoring the list…': '正在恢复自选…',
      '{n} rows restored.': '已恢复 {n} 行。',
      '{n} rows could not be resolved:': '{n} 行无法解析：',
      'Ungrouped': '未分组',
      'Filter by symbol': '按代码过滤（可选）',
      'Filter the list by tag {tag}': '只看「{tag}」（再点上面的「全部」看回来）',
      'earnings today': '财报今天',
      'earnings tomorrow': '财报明天',
      'No earnings on the watchlist within the window.': '未来窗口内自选没有财报。',
      'Earnings dates change hold and entry decisions; check them again the day before.': '财报日期会改变持仓与买入决定，前一晚再核对一次。',
      'US macro releases': '美国宏观发布',
      'US CPI': '美国 CPI',
      'US PPI': '美国 PPI',
      'US jobs report (NFP)': '就业报告（非农）',
      'US GDP': '美国 GDP',
      'Income & Outlays (PCE)': '个人收支（含 PCE）',
      'FOMC decision': 'FOMC 决议',
      'Dates verified against the official calendars (BLS / Fed / BEA)': '发布时间经官方日历核实（BLS/美联储/BEA）',
      'release today': '今天发布',
      'release tomorrow': '明天发布',
      'release {n}d': '{n} 天后',
      'Macro prints move every position at once; CPI and FOMC days are the widest windows.': '宏观数据同时撬动全部持仓，CPI 与 FOMC 前后是大波动窗口。',
      'Exchange closures': '交易所休市',
      'Exchange calendar': '交易所日历',
      'Monthly options expiry': '期权到期日',
      quarterly: '季度合约',
      'Options expire at the close. Volume and index rebalancing usually cluster on that day.': '期权在收盘时到期，当天成交与指数调仓常集中在这里。',
      'Closed all day': '全天休市',
      'Early close {close} ET': '提前收盘 {close} ET',
      'Half days close at 13:00 ET; orders after that wait for the next session.': '提前收盘日为 13:00 ET 截止，之后的委托要等到下一个交易日。',
      'Macro print': '宏观数据',
      '{n} events today': '今天有 {n} 件事件',
      '{n} events tomorrow': '明天有 {n} 件事件',
      'Market event today': '今天有一件市场事件',
      'Market event tomorrow': '明天有一件市场事件',
      'Today and tomorrow also arrive as a desktop alert while this tab is hidden.': '今天和明天的事件，面板在后台时也会发桌面提醒。',
      '+{n} same day': '同日另有 {n} 件',
      'What is coming up': '接下来有什么事',
      'Next up': '下一个',
      'Show only {kind}': '只看「{kind}」',
      '{n} total · {soon} within 7 days': '共 {n} 件 · 7 天内 {soon} 件',
      'Today and tomorrow': '今明两天',
      '{n} in the next two days': '今明两天共 {n} 件',
      'Earnings': '财报',
      'Macro': '宏观',
      'Closed': '休市',
      'Expiry': '到期',
      'Third Friday': '每月第三个周五',
      'Reports before the open: the open reprices it': '盘前公布，开盘就会重新定价',
      'Reports after the close: the next open reprices it': '收盘后公布，次日开盘重新定价',
      'Time not announced: treat the whole session as exposed': '公布时间未定，当天全天都可能被重新定价',
      'Inflation print: rate expectations reprice every position at once': '通胀读数，利率预期一动，全部持仓同时重定价',
      'Rate decision: usually the widest move window of the month': '利率决议，通常是一个月里波动最大的窗口',
      'Jobs print: the first input for the next rate move': '就业数据，是下一步利率动作的第一手输入',
      'Pipeline inflation: reads like CPI in miniature': '上游通胀，方向同 CPI，幅度通常更小',
      'The Fed’s preferred inflation gauge, second only to CPI': '美联储最看重的通胀指标，分量仅次于 CPI',
      'Growth print: moves index exposure, rarely a single stock': '增长读数，动的是指数，很少只动一只股',
      'Macro print: moves every position at once': '宏观数据，同时撬动全部持仓',
      'Options expire at the close: volume clusters into the last hour': '期权收盘到期，成交量常挤在最后一小时',
      'Closes at {close} ET: later orders wait for the next session': '{close} ET 收盘，之后的委托要等到下一交易日',
      'Closed all day: no fills, and prices stand still': '全天休市，无法成交，价格也不动',
      'already out': '已公布',
      'already closed': '已收盘',
      'Already released: the number is in the tape; what is left is how your positions react to it.': '数据已经公布：数字已经进了行情，剩下的是看你的仓位怎么反应。',
      'Already closed for the day: nothing more fills today': '当天已经收盘：今天不会再有成交',
      'No watchlist earnings match that filter.': '没有匹配该筛选的自选财报。',
      'Nothing in the next {days} days for this filter.': '未来 {days} 天，这个筛选下没有事件。',
      'Earnings move one name; macro prints move everything; a half day caps when you can trade.': '财报只动一只，宏观数据同时动全部，提前收盘决定你当天还能不能下单。',
      'Strongest mover: ': '涨幅最大：',
      'Largest decline: ': '跌幅最大：',
      'Unusual volume: ': '异常成交量：',
      'These are watchlist stocks, not portfolio holdings. Not financial advice.': '这些是自选股，不代表你的持仓。不构成投资建议。',
      'Generate a brief: what moved, where each stock stands, and which levels to watch next.':
        '生成简报：看谁在动、各自处在什么技术位置，以及接下来该盯住哪些价位。',
      'Data source status': '数据源状态',
      'no source reported': '数据源状态未知',
      '{ready}/{total} sources ready': '{ready}/{total} 个数据源可用',
      'cache: {cache} · watchlist: {watchlist} · AI: {ai}': '缓存：{cache} · 自选：{watchlist} · AI：{ai}',
      'memory only': '仅内存',
      'local file': '本地文件',
      'host storage': '宿主存储',
      'ready': '就绪',
      'unavailable': '不可用',
      'ok {ok} / fail {fail}': '成功 {ok} / 失败 {fail}',
      ' · cooling {seconds}s': ' · 冷却 {seconds}s',
      'Chains': '数据源链路',
      'AI Analysis': 'AI 分析',
      'Ask DeepSeek': '询问 DeepSeek',
      'DeepSeek is not available in this DSH session.': '当前 DSH 会话中 DeepSeek 不可用。',
      'Reason: ': '原因：',
      'Optional question — context (price, candles, indicators, timestamp) is attached automatically':
        '可选提问 —— 系统会自动附加上下文（价格、K 线、指标、时间戳）',
      'DeepSeek is analysing {symbol}…': 'DeepSeek 正在分析 {symbol}…',
      'Trend · short term': '趋势 · 短期',
      'Trend · medium term': '趋势 · 中期',
      'Trend · long term': '趋势 · 长期',
      'Momentum': '动能',
      'Volume': '成交量',
      'Support': '支撑位',
      'Resistance': '压力位',
      'Risk Factors': '风险因素',
      'Key Observations': '关键观察',
      'Ask DeepSeek for a structured read of the trend, momentum, volume, support/resistance and risk of this stock. Values are supplied by the system; DeepSeek never fetches market data.':
        '让 DeepSeek 按结构解读该股的趋势、动能、成交量、支撑/压力与风险。所有数值由系统提供，DeepSeek 不抓取行情数据。',
      'No summary was returned.': '未返回摘要。',
      'Chart': '图表',
      'TradingView (external embed)': 'TradingView（外部嵌入）',
      "Embedded third-party chart. Values shown here are TradingView's own and are not used by Trading Mode analytics.":
        '嵌入式第三方图表。此处显示的数值来自 TradingView，不参与 Trading Mode 的分析。',
      'Market Data': '行情数据',
      'Open': '开盘',
      'High': '最高',
      'Low': '最低',
      'Previous Close': '昨收',
      'Timestamp': '时间戳',
      'Data source': '数据源',
      'Freshness': '数据状态',
      'Market cap': '市值',
      'Exchange': '交易所',
      'P/E': '市盈率',
      'Dividend yield': '股息率',
      'Annual dividend': '年度股息',
      'Ex-dividend': '除息日',
      'Shares bought on or after this date do not carry the dividend, and the price opens lower by roughly the payment.': '除息日当天及之后买入的股份拿不到这次分红，开盘价会大致按分红金额下调。',
      'Analyst view': '分析师观点',
      analysts: '位分析师',
      'no coverage': '暂无券商覆盖',
      'No rating': '无评级',
      'Strong buy': '强烈买入',
      Buy: '买入',
      Hold: '持有',
      Underperform: '减持',
      Sell: '卖出',
      'Strong sell': '强力卖出',
      'Ratings mix': '评级分布',
      'Rating changes': '评级变动',
      Raised: '上调',
      Cut: '下调',
      Started: '首次覆盖',
      Reiterated: '重申',
      Restated: '维持',
      'No rating changes in the last six months.': '近半年没有评级变动。',
      '{n} days ago': '{n} 天前',
      'Mean target': '平均目标价',
      'Mean rating': '平均评级',
      Analysts: '分析师数',
      Upside: '上行空间',
      '1 = strong buy, 5 = sell': '1 = 强烈买入，5 = 卖出',
      Fundamentals: '基本面',
      'Forward P/E': '预期市盈率',
      'Price/Book': '市净率',
      Beta: 'Beta 系数',
      'Revenue growth': '营收同比',
      'Earnings growth': '利润同比',
      'Gross margin': '毛利率',
      'Net margin': '净利率',
      'Return on equity': '净资产收益率',
      'Short float': '做空比例',
      'Ownership & shorts': '持股与做空',
      Institutions: '机构持股',
      Insiders: '内部人持股',
      'Days to cover': '回补天数',
      'Shares short': '做空股数',
      'vs prior month': '较上月',
      'Short interest as of': '空头数据日期',
      'Price alert': '价格提醒',
      above: '高于',
      below: '低于',
      alert: '提醒',
      triggered: '已触发',
      'No bound': '未设置',
      'no bound': '未设置',
      'Save alert': '保存提醒',
      'Dismiss all': '全部忽略',
      Dismiss: '忽略',
      'Dismiss until the price moves 1% further': '忽略，直到价格再向同方向变动 1%',
      '{n} rows': '{n} 只自选',
      '{up} up {down} down': '{up} 涨 {down} 跌',
      '{n} unchanged': '{n} 平',
      'Largest move: {sym}': '最大波动 {sym}',
      'Watchlist equal-weight': '自选等权',
      'Held equal-weight': '持仓等权',
      'Holding {shares} @ {cost}': '持仓 {shares} 股 · 成本 {cost}',
      'A position: {shares} shares at a cost of {cost}': '这是一个持仓：{shares} 股，成本 {cost}',
      'The positions you hold, averaged the same way against the same index.': '你实际持有的那些仓位，用同样的等权方式与同一个指数比。',
      gap: '相差',
      '{n} names': '{n} 只',
      Gap: '相差',
      'Equal-weighted watchlist next to a 500-name index: a reference, not a like-for-like comparison.': '等权自选与 500 只指数不是同一种风险敞口，这里只做参照。',
      'Largest move on the board': '今天波动最大的自选',
      'After-hours moves': '盘前盘后异动',
      '{n} outside the session': '{n} 只在常规时段之外有成交',
      'Change since the previous regular close': '相对上一个常规收盘的变动',
      'These prints are outside regular hours; the next open can gap to them.': '这些成交发生在常规时段之外，次日开盘可能直接跳空到这里。',
      '{n} alerts triggered': '{n} 条提醒已触发',
      'Alert history': '提醒记录',
      'Event': '事件',
      'Jump to': '跳到',
      'Trading Mode failed to render': '交易模式渲染失败',
      'Copy this message': '复制这段文字',
      'Copied': '已复制',
      'Something in this panel threw before it could draw. The message below is what the browser reported.': '面板在绘制前抛错了。下面这段是浏览器给出的原始信息。',
      'No message was provided.': '浏览器没有给出错误信息。',
      'Reload the panel': '重新加载面板',
      '{n} in the next seven days': '未来七天 {n} 件',
      'Watchlist': '自选',
      'Events': '事件',
      'Brief': '简报',
      '{n} entries': '{n} 条',
      'Kept on this device only, newest first.': '只保存在本机，最近的排在前面。',
      'Clear history': '清空记录',
      'Download CSV': '下载 CSV',
      'Download the history as a spreadsheet': '把提醒记录下载成表格',
      Today: '今天',
      'Show only what fired today': '只看今天触发的',
      'Nothing has fired today.': '今天还没有触发的提醒。',
      'Show these rows': '展开这一组',
      'Hide these rows': '收起这一组',
      'Fold all': '收起全部',
      'Unfold all': '展开全部',
      'Fold every group': '收起所有分组',
      'Unfold every group': '展开所有分组',
      'Copy history': '复制记录',
      'Copy the alert history as plain text': '把提醒记录复制成纯文本',
      'max loss': '最大亏损 %',
      'max loss {n}%': '最大亏损 {n}%',
      'day move {n}%': '单日波动 {n}%',
      'day move down': '日内下跌',
      'day move up': '日内上涨',
      'day move': '单日波动 %',
      '{pct} today': '今日 {pct}',
      'down {pct} from your cost': '低于你的成本 {pct}',
      'Local only — the quote you already load is what fires it.': '仅存在本机——用面板已加载的行情判断，不额外请求。',
      'Expense ratio': '费率',
      'Fund family': '基金公司',
      'Top holdings': '前十大持仓',
      'weights in percent of the fund': '权重为占基金比例（%）',
      'Sector exposure': '行业分布',
      'In the news': '相关新闻',
      'No related news in the last 24 hours.': '最近 24 小时没有相关新闻。',
      'The feed answered with nothing — it may be rate limited, or this ticker had no story.':
        '来源这次没有返回内容 —— 可能被限流，或这只代码今天没有稿。',
      'Nothing in the last 24 hours — turn the filter off to see older headlines.':
        '近 24 小时没有新的 —— 关掉「今天」筛选可以看到更早的。',
      'The news feed could not be reached.': '新闻来源连不上。',
      'Try again': '重新获取',
      'Asking…': '正在问…',
      'Ask the feed again': '再向来源问一次',
      'Your positions (local)': '你的持仓（本地）',
      'Account notes': '账户笔记',
      'From your own cost basis, before any brief': '基于你本机的成本表，不必先生成简报',
      '{n} more in the brief': '简报里还有 {n} 条',
      '{n} more positions': '另有 {n} 个持仓（导出里是全量）',
      'computed from the cost basis on this device': '按本机记录的成本价计算',
      '{sym} is {pct} on your cost ({cost} -> {last}); a gain that size is worth a decision rather than a default hold.':
        '{sym} 相对你的成本 {pct}（{cost} → {last}）；涨到这个幅度，该主动决定是留还是减，而不是默认拿着。',
      '{sym} is {pct} on your cost ({cost} -> {last}); name the level where you would step out before the next print.':
        '{sym} 相对你的成本 {pct}（{cost} → {last}）；在下一次财报之前，把这个位置的退出价定下来。',
      '{n} positions are {pct} in total ({money}); the brief above speaks to the watchlist, these are your entries.':
        '{n} 只持仓合计 {pct}（{money}）；上面那份简报讲的是自选柜，这几行讲的是你自己的成本。',
      '{n} of your positions are {pct} today ({money}) — that is the session moving, not your entry price, and nothing here has to be settled before the close.':
        '{n} 只持仓今天合计 {pct}（{money}）——这是盘中的变动，不是你买入价的成绩，收盘前不必为此做决定。',
      '{sym} is {pct}% of your {currency} positions; at that weight its drawdown is your drawdown, so size any add against the book rather than the chart.': '{sym} 占你 {currency} 持仓的 {pct}%——这个权重下它的回撤就是你的回撤，加仓前先按整体仓位算，而不是只看图。',
      '{sym} prints in {n} days and is {pct}% of your {currency} book: the size you are willing to hold through it is a decision to make before the day, not during it.': '{sym} 还有 {n} 天出财报，占你 {currency} 仓位的 {pct}%：愿意扛过这份财报的仓位大小，在这天之前定，不要在盘中定。',
      '{sym} prints tomorrow and is {pct}% of your {currency} book: the size you are willing to hold through it is a decision to make before the open, not during it.': '{sym} 明天出财报，占你 {currency} 仓位的 {pct}%：愿意扛过这份财报的仓位大小，在开盘之前定，不要在盘中定。',
      '{n} headlines': '{n} 条新闻',
      'just now': '刚刚',
      'Headlines on your positions': '持仓新闻',
      'Headlines on your watchlist': '自选新闻',
      '{n} stories': '{n} 条',
      Today: '今天',
      'Show only the last 24 hours': '只看最近 24 小时',
      '{n} today': '今天 {n} 条',
      'Digest view': '总结',
      'Headlines view': '原文',
      'Back to the digest view': '回到总结',
      'The headlines in full': '看原文列表',
      'Nothing about your positions in the last 24 hours.': '最近 24 小时没有与你持仓相关的新闻。',
      'Keyboard shortcuts': '快捷键',
      'What the marks mean': '标记说明',
      'Panel status': '面板状态',
      'Copy diagnostics': '复制诊断信息',
      'Copy these rows, the browser and the panel size as text': '把这些行、浏览器标识和面板尺寸一起复制成文本',
      'The panel has no visible area': '面板没有可见区域',
      'The host gave this slot zero height, so everything below is clipped. Enlarge the window or reopen the panel; the page itself is rendering.': '宿主给这个位置的高度是 0，下面的内容全被裁掉了。把窗口拉大或重新打开面板即可；页面本身已经在渲染。',
      Storage: '本地存储',
      available: '可用',
      blocked: '被阻止',
      Notifications: '通知',
      'not supported': '不支持',
      default: '未询问',
      granted: '已允许',
      denied: '已拒绝',
      Window: '窗口',
      unknown: '未知',
      'On the watchlist': '已在自选',
      'You hold a position in it (cost basis filled in)': '已持有（填过成本价）',
      'What the day did to that position, in money': '这只今天对你账户的影响（金额）',
      "Change since this panel was last open, not since the previous close": '与上次打开面板时相比，不是相对昨收',
      'An event inside the next seven days is marked in amber': '未来七天内的会用琥珀色标出',
      'Two calendars land on the same day': '同一天撞上两件事',
      'Keyboard shortcuts (?)': '快捷键（?）',
      'Jump to search': '跳到搜索',
      'Move through the results or the list': '在结果或列表里上下移动',
      'Open the highlighted symbol': '打开选中的标的',
      'Previous or next position (detail)': '上一个 / 下一个标的（详情页）',
      'Back to the list': '返回列表',
      'Show or hide this list': '打开或关闭这份清单',
      Sector: '板块',
      Industry: '行业',
      Country: '国家',
      Website: '官网',
      'Show more': '展开全文',
      'Show less': '收起',
      'Earnings surprises': '财报惊喜',
      quarters: '个季度',
      estimate: '预期',
      actual: '实际',
      vs: '对',
      'Surprise is the reported figure against the consensus for that quarter; a miss carries as much information as a beat.': '惊喜＝当季实际值与市场预期的差；没达到预期的信息量，和超预期一样大。',
      'Position & risk': '仓位与风险',
      'local only': '只在本机',
      'account size': '账户规模',
      'risk per trade (%)': '单笔风险 %',
      'stop price': '止损价',
      'shares to buy': '可买股数',
      'position value': '占用资金',
      'share of account': '占账户',
      'stop distance': '止损距离',
      'If the plan is stopped out, this is what it costs: {amount} — {pct} of the account.': '如果这笔按止损离场，代价是这些：{amount}——占账户的 {pct}。',
      'The budget does not reach one share at this stop distance. Either risk more per trade, or take a tighter stop.': '这个预算在当前止损距离下买不到一股：要么提高单笔风险，要么把止损收紧。',
      'Type an account size and a stop below the price to size the trade.': '填上账户规模，并把止损设在现价之下，才会算出股数。',
      'Suggested stop: {price} — two average ranges below the last print.': '建议止损 {price}：在最新价下方留两个平均波幅。',
      'Use the suggested stop': '使用建议止损',
      // 1.3: the plan's own watch. Wording keeps it distinct from a typed bound:
      // this is the level the position would be exited at, not an extra field.
      'Watch this stop': '盯住这个止损',
      'Stop watching': '取消盯守',
      // The row editor is where a watch is read back and changed, so the plan has
      // to be named there in the same words the card used. A field labelled with
      // a different noun would read like a second, unrelated setting.
      'stop (armed)': '止损（已盯守）',
      // The detail page edits the same watch through its own inline fields; a
      // field labelled with a different noun there would read like a second,
      // unrelated setting. Same key as the row editor on purpose.
      'No level': '不设',
      'Watching this stop: {price}. This panel, the list and the banner will say when the price reaches it.': '正在盯守这个止损：{price}。这个页面、自选列表和提醒条都会在价格触及时说明。',
      'Arm this stop as a watch: {price}.': '把这个止损设为提醒：{price}。',
      'reached the armed stop': '到达已设的止损',    'reached the armed stop': '到达已设的止损',
    'now {price}': '现价 {price}',
    'reached': '达到',
    'crossed above': '上穿',
    'crossed below': '下穿',
      'reached the armed stop {price}': '到达已设的止损 {price}',
      stop: '止损',
      'Use my positions ({amount})': '用我的持仓（{amount}）',
      'At that distance your positions would carry {shares}.': '按这个距离，你的持仓规模对应 {shares} 股。',
      // The draft is kept per name. Saying which half survived is the point: an
      // empty stop field with no reason looks like the card forgot something.
      'The account size carries over from your last plan; the stop price does not, because it belongs to another symbol.': '账户规模沿用了你上一笔计划；止损位不沿用，因为它属于另一只标的。',
      // The over-risk case: the field accepts it, so the card has to say where
      // the position stops fitting the account.
      'The most this position can risk is {pct}%': '这笔仓位最多能承担 {pct}% 的风险',
      'One entry, no adds: the number answers how many shares keep a stop-out inside the amount you set.': '假设一次建仓、不加仓：算的是「止损被打到时不超出你设的亏损额」能买多少股。',
      "share of the fund's assets by sector": '按行业划分的基金资产占比（%）',
      'Technology': '科技',
      'Financial services': '金融服务',
      'Communication services': '通信服务',
      'Healthcare': '医疗保健',
      'Consumer cyclical': '可选消费',
      'Consumer defensive': '必需消费',
      'Industrials': '工业',
      'Energy': '能源',
      'Basic materials': '基础材料',
      'Real estate': '房地产',
      'Ahead of its sector by {gap}': '强于板块 {gap}',
      'Behind its sector by {gap}': '弱于板块 {gap}',
      'In line with its sector': '与板块同步',
      '{n}d vs sector {gap}': '近 {n} 日相对板块 {gap}',
      'today vs S&P {gap}': '今日相对标普 {gap}',
      "Today's move against the S&P 500 over the same session.": '今天这一程相对标普 500 的强弱。',
      'Price change over {n} sessions against the sector ETF over the same window.': '同一段时间内，个股与板块 ETF 的涨跌幅之差（{n} 个交易日）。',
      'Macro day': '宏观日',
      'You hold {amount}': '你持有 {amount}',
      'Held': '持仓',
      'This idea concerns a position you hold': '这条建议针对你已经持有的仓位',
      'Not on your watchlist': '不在你的列表',
      'A name you do not track: this came from the market data, not from your board.': '这只不在你的自选里：这条来自市场数据，不是你的列表。',
      'Held only': '只看持仓',
      'Held but not on the watchlist': '持仓不在自选里',
      'Today {amount}': '今天 {amount}',
      'Since you last looked': '自上次打开',
      'Compared with the moment this panel was last open.': '与上次打开面板时的价格相比。',
      'best {sym} {amount}': '最强 {sym} {amount}',
      'worst {sym} {amount}': '最弱 {sym} {amount}',
      'What the day did to the book, and which positions did it.': '今天对整本账的影响，以及是哪些仓位造成的。',
      'The brief only reads the watchlist, so these positions never appear in it.': '简报只读自选，这几只持仓不会出现在里面。',
      'Show the other {n}': '展开另外 {n} 件',
      'Show less': '收起',
      'Only the earnings dates of names you hold; market-wide rows stay': '只保留你持仓股票的财报日，宏观与休市仍然显示',
      'Major': '重点',
      'Everything': '全部',
      'The default board: your holdings, the mega caps and everything market-wide — not every listed name.': '默认这份表：你的持仓和巨型公司的财报，加上宏观、休市这些全市场行。',
      'The full list: every listed name reports earnings; the board gets long.': '完整列表：全市场每一家公司的财报都在里面，会很长。',
      '{pct} of your {currency} positions': '{currency} 仓位里占 {pct}',
      'Annual dividends': '年化分红',
      '{pct} on cost': '成本上 {pct}',
      'Macro releases land on the index first and on single names second.': '宏观数据先砸指数，再传导到个股。',
      'A macro print today re-prices the whole tape: a clean chart setup can be run over by the index.': '今天有宏观数据：整盘会一起重新定价，再干净的形态也可能被指数带走。',
      'A macro print tomorrow can move every name at once; size new entries accordingly.': '明天有宏观数据：所有标的可能一起波动，新开仓按这个前提定大小。',
      'One sector ETF stands in for the group: the day move side by side, not a valuation call.': '用一个板块 ETF 代表整个行业，只把当天的涨跌并排比较，不做估值判断。',
      'Utilities': '公用事业',
      'Technical Indicators': '技术指标',
      'Reference levels (system-computed)': '参考价位（系统计算）',
      'Market data providers: {chains}': '行情数据源：{chains}',
      'Home': '首页',
      'Market research only — no order routing, no brokerage connection. Market data may be delayed.':
        '仅用于市场研究 —— 不接券商、不下单。行情数据可能延迟。',
      'AI output is generated from system-supplied structured data; it is not financial advice.':
        'AI 结论基于系统提供的结构化数据生成，不构成投资建议。',
      'Trading Mode': '交易模式',
      // Market Overview strip + external source links (m01395)
      'Market Overview': '市场指数',
      'Index levels, not tradable prices': '指数点位，不可直接交易',
      'Loading indices…': '正在加载指数…',
      'Data unavailable for {symbols}': '{symbols} 暂无数据',
      'Data source pages': '数据来源页面',
      'Open {name} in a new tab': '在新标签页打开 {name}',
      'Open {name}': '打开 {name}',
      'Open {name}; its closest fund is {symbol}': '打开 {name}（对应基金：{symbol}）',
      'Index levels are not tradable; open the closest ETF': '指数点位不可直接交易，打开最接近的 ETF',
      'ETF {symbol}': '{symbol}（基金）',
      'Index levels are points on a scale, not a security — there is nothing to buy or sell here.': '指数点位是刻度上的读数，不是可买卖的证券。',
      'Index levels are not tradable; open the closest ETF ({symbol})': '指数点位不可交易；打开最接近的 ETF（{symbol}）',
      'Generated {time}': '生成于 {time}',
      // §31 technical grid
      'MACD Signal': 'MACD 信号线',
      'MACD Histogram': 'MACD 柱',
      'Volume Ratio (20D)': '量比（20 日）',
      'Trend alignment': '均线排列',
      'Your cost': '成本价',
      'earnings in {n}d': '{n} 天后出财报',
      '{n} bars, {from} to {to}; last close {close}': '{n} 根 K 线，{from} 至 {to}，最新收盘 {close}',
      'Price chart': '价格走势图',
      'Today, this position: {amount}': '这只今天：{amount}',
      'By day': '按今日',
      'You hold this one': '你持有这只',
      'Sort by what today did to the position (click again to reverse, a third click restores your order)': '按今天对持仓的影响排序（再点一次反向，第三次恢复你原来的顺序）',
      'moving averages stacked up': '均线多头排列',
      'stacked down': '均线空头排列',
      'averages tangled': '均线纠缠',
      'RSI {v} stretched': 'RSI {v} 偏高',
      'RSI {v} washed out': 'RSI {v} 超卖',
      'RSI {v}': 'RSI {v}（中性）',
      'within {pct} of its 52-week high': '贴着 52 周高（差 {pct}）',
      '{pct} below its 52-week high': '距 52 周高 {pct}',
      '{n} normal volume': '{n} 常规量',
      '{n} quiet volume': '{n} 缩量',
      'A summary of what the indicators say, not a recommendation.': '把指标翻成一句话，不是买卖建议。',
      'Against {bench}': '对比 {bench}',
      'Level with its sector over {n}': '这段时间与板块同步（{n}）',
      'Led its sector by {gap} over {n}': '这段时间跑赢板块 {gap}（{n}）',
      'Lagged its sector by {gap} over {n}': '这段时间跑输板块 {gap}（{n}）',
      '{n} sessions': '{n} 个交易日',
      '{bench} relative line, {n} sessions, start 100, end {end}': '{bench} 相对走势线：{n} 个交易日，起点 100，终点 {end}',
      'Both sides start at 100 · the dashed line is where the two moved the same': '两边都从 100 起算，虚线是两者涨跌相同的位置',
      'Both sides are rebased to 100 at the first date their closes share. The gap is a difference in closes over those dates — not a valuation, and not a recommendation.': '两边在共同的第一个收盘日都归一为 100。这里的差只是这些日期上的收盘差，不是估值，也不是买卖建议。',
      '52W High': '52 周最高',
      '52W Low': '52 周最低',
      'Distance to 52W High': '距 52 周高点的百分比（现价 ÷ 高点 − 1）',
      'Distance to 52W Low': '距 52 周低点的百分比（现价 ÷ 低点 − 1）',
      'Where the price sits inside the 52-week range': '现价在 52 周区间中的位置（0%=低点，100%=高点）',
      'Sort by this column (click again to reverse, a third click restores your order)': '按这一列排序（再点一次反向，第三次点击恢复自选顺序）',
      'Code': '代码',
      'Avg volume 20D': '20 日均量',
      'Volatility 20D (ann.)': '20 日波动率（年化）',
      '20-day simple moving average': '20 日简单移动平均线',
      'Relative Strength Index, 14 periods': '相对强弱指标（14 周期）',
      'Average True Range, 14 periods': '平均真实波幅（14 周期）',
      // server-computed trendAlignment vocabulary
      'bullish-stack': '多头排列',
      'bearish-stack': '空头排列',
      'short-term-above-medium': '短期在中期均线之上',
      'short-term-below-medium': '短期在中期均线之下',
      'flat': '走平',
      'insufficient-history': '历史数据不足',
      // full US/HK listing browser (m01842)
      'Browse all US listings': '浏览全部美股清单',
      'Everything listed on NASDAQ, NYSE and AMEX': '涵盖 NASDAQ、NYSE 与 AMEX 全部上市标的',
      'Market': '市场',
      'Board': '板块',
      'US market': '美股',
      'HK market': '港股',
      'CN market': 'A股',
      'JP market': '日股',
      'Crypto': '加密货币',
      'Spot prices, 24/7 market': '现货价格，7×24 小时交易',
      'Loading crypto prices…': '正在加载加密货币行情…',
      'Board fully loaded': '该板块已全量载入',
      'Board not fully loaded yet': '该板块尚未全量载入',
      'loading…': '加载中…',
      '{loaded} listings loaded · {board} page {page} of {pages} · {total} listed': '已载入 {loaded} 条 · {board} 第 {page} / {pages} 页 · 共 {total} 只',
      'Prev': '上一页',
      'Next': '下一页',
      'Load entire board': '载入整个板块',
      'Loading the whole board…': '正在载入整个板块…',
      'The listing feed is temporarily unavailable. Use the search box above — it covers the whole market — or press Load entire board to retry.': '上市清单数据源暂时不可用。可直接使用上方的搜索框（覆盖全市场），或稍后点「载入整个板块」重试。',
      'Loading listings…': '正在载入列表…',
      'Already in your watchlist': '已在自选列表中',
      'Added': '已添加',
      'Add': '添加',
      'Theme': '主题',
      'Dark theme': '深色主题（黑底白字）',
      'Light theme': '浅色主题（白底黑字）',
      'Dark': '深色',
      'Light': '浅色',
    }

    /** Translate one English source string; unknown strings fall back to English. */
    function translate(text, lang) {
      if (lang === 'zh' && Object.prototype.hasOwnProperty.call(ZH, text)) return ZH[text]
      return text
    }

    /** Bound translator: `t('Updated {time}', { time: '10:42:18' })`. */
    function makeT(lang) {
      const target = LANGS.indexOf(lang) >= 0 ? lang : 'en'
      return function t(text, vars) {
        let out = translate(text, target)
        if (vars) {
          out = out.replace(/\{(\w+)\}/g, (match, key) => (vars[key] === undefined || vars[key] === null ? match : String(vars[key])))
        }
        return out
      }
    }

    // ------------------------------------------------------------------- store
    function createStore(initial) {
      let state = initial
      const listeners = new Set()
      return {
        get: () => state,
        set(patch) {
          const next = typeof patch === 'function' ? patch(state) : patch
          state = Object.assign({}, state, next)
          listeners.forEach((fn) => fn())
        },
        subscribe(fn) {
          listeners.add(fn)
          return () => listeners.delete(fn)
        },
      }
    }

    // 跨 slot 组件共享的状态（侧栏行与主面板共享同一份状态）。
    // lang      = 用户在本面板里显式选择的语言（null = 跟随平台）
    // langSet   = 本次会话是否已由用户手动选择（避免被服务端旧值覆盖）
    // platformLang = DSH locale / 浏览器语言的归一化结果
    // theme     = 面板配色，'dark'（黑底白字）| 'light'（白底黑字）
    // themeSet  = 本次会话是否已由用户在面板里手动选择（避免被宿主主题快照覆盖）
    /**
     * The chart's time span is a reading habit, not a page state: someone who
     * checks 1Y bars every morning should not re-pick 1Y every morning. Only two
     * fields are remembered — the range and the bar size — and both are validated
     * on read, so a hand-edited or stale value falls back instead of breaking the
     * chart.
     */
    const VIEW_PREF_KEY = 'tm-view-prefs'
    const VIEW_PREF_BARS = ['day', 'week']
    function readViewPref() {
      if (typeof localStorage === 'undefined') return {}
      try {
        const raw = JSON.parse(localStorage.getItem(VIEW_PREF_KEY) || '{}')
        const out = {}
        if (raw && RANGES.indexOf(raw.range) >= 0) out.range = raw.range
        if (raw && VIEW_PREF_BARS.indexOf(raw.barSize) >= 0) out.barSize = raw.barSize
        return out
      } catch (error) {
        return {}
      }
    }
    function saveViewPref(patch) {
      // Only a valid field replaces what is stored: a bad value must not erase the
      // good one that is already there.
      const next = readViewPref()
      if (patch && RANGES.indexOf(patch.range) >= 0) next.range = patch.range
      if (patch && VIEW_PREF_BARS.indexOf(patch.barSize) >= 0) next.barSize = patch.barSize
      if (typeof localStorage !== 'undefined') {
        try {
          localStorage.setItem(VIEW_PREF_KEY, JSON.stringify(next))
        } catch (error) {
          // A blocked storage must not break a click.
        }
      }
      return next
    }

    const store = createStore({
      view: 'home',
      symbol: null,
      ...readViewPref(),
      range: (readViewPref().range || '6mo'),
      tv: false,
      browseMode: false,
      lang: null,
      langSet: false,
      platformLang: 'en',
      theme: null,
      themeSet: false,
    })
    const setStore = (patch) => store.set(patch)

    function useStore() {
      const [, force] = useState(0)
      useEffect(() => store.subscribe(() => force((n) => n + 1)), [])
      return store.get()
    }

    /** Effective UI language: explicit choice → platform locale → English. */
    function effectiveLang(ui) {
      return normalizeLang(ui && ui.lang) || normalizeLang(ui && ui.platformLang) || 'en'
    }

    /** Normalise `dark`/`light`; anything else (including null) means "not chosen". */
    function normalizeTheme(value) {
      return THEME_SCHEMES.indexOf(value) >= 0 ? value : null
    }

    /**
     * Effective panel scheme: the choice made here (or the host scheme adopted
     * while nothing was chosen) → light. Light is the shipped default since the
     * user asked for the panel to open light (2026-11-06); dark stays a one-click
     * option in the header and its palette is still declared by `.tm-scheme--dark`.
     */
    function effectiveTheme(ui) {
      return normalizeTheme(ui && ui.theme) || 'light'
    }

    // The DSH theme service (`ctx.get('theme')`), when this build exposes one.
    let hostTheme = null

    /**
     * Adopt a DSH theme snapshot — but never override a scheme the user picked
     * in this panel (that choice is what produced the host preference anyway).
     */
    function applyThemeSnapshot(snapshot) {
      const scheme = normalizeTheme(snapshot && snapshot.active && snapshot.active.colorScheme)
      if (!scheme) return null
      if (!store.get().themeSet) setStore({ theme: scheme })
      return scheme
    }

    /**
     * Follow the DSH theme unless the user picked a scheme here. The service is
     * optional: without it the panel still switches, it just does not mirror the
     * surrounding interface. `theme/change` is the only continuous sync point
     * (it also fires when the OS scheme flips while the host preference is
     * `system`).
     */
    function bindPlatformTheme(ctx) {
      try {
        const service = typeof ctx.get === 'function' ? ctx.get('theme') : null
        // Authoritative: re-binding without a service un-binds the previous one.
        hostTheme = service && typeof service.getTheme === 'function' ? service : null
        if (!hostTheme) return null
        try {
          applyThemeSnapshot(hostTheme.getTheme())
        } catch (_) {
          /* no snapshot yet — the stylesheet default still applies */
        }
        if (typeof ctx.on === 'function') {
          const off = ctx.on('theme/change', (snapshot) => applyThemeSnapshot(snapshot))
          ctx.effect(
            () => () => {
              try {
                if (typeof off === 'function') off()
              } catch (_) {
                /* the service is already gone */
              }
            },
            'dsh-trading-mode: theme',
          )
        }
        return service
      } catch (_) {
        return null
      }
    }

    /**
     * Switch the panel scheme. The DSH theme service is the only writer of the
     * stored preference (it persists through the host settings scope), so the
     * choice survives a reload; without the service it lasts for this session.
     */
    function persistTheme(scheme) {
      const next = normalizeTheme(scheme)
      if (!next) return null
      setStore({ theme: next, themeSet: true })
      try {
        if (hostTheme && typeof hostTheme.setTheme === 'function') hostTheme.setTheme(next)
      } catch (_) {
        /* unregistered scheme or no settings scope — the panel still switches */
      }
      return next
    }

    /** Subscribe to the store and get the bound translator for the active language. */
    function useT() {
      const ui = useStore()
      return { ui, lang: effectiveLang(ui), t: makeT(effectiveLang(ui)) }
    }

    /**
     * Adopt the language persisted on the host — but never override a choice the
     * user made in this session (that choice is what produced the stored value).
     */
    function applyServerLang(settings) {
      const lang = settings ? normalizeLang(settings.lang) : null
      if (lang && !store.get().langSet) setStore({ lang })
      return lang
    }

    /** Persist the language choice (best effort: the UI switches either way). */
    function persistLang(lang) {
      const next = normalizeLang(lang)
      if (!next) return
      setStore({ lang: next, langSet: true })
      request('/settings', { method: 'PATCH', body: { lang: next } }).catch(() => {})
    }

    // -------------------------------------------------------------- formatting
    const CURRENCY_SIGN = { USD: '$', HKD: 'HK$', CNY: '¥', JPY: '¥' }

    /**
     * Market vocabulary (0.5.0, user request m02818).
     *
     * `CRYPTO` is a market like any other: the server resolves `BTC` only when it
     * is told the market (bare `BTC` is also a plausible US ticker), so every
     * navigation and request carries the market along with the symbol.
     */
    // This fork covers US equities and ETFs only (see docs/SCOPE.md). Trimming
    // the list to one entry is what removes the HK / CN / JP / crypto chips from
    // the universe browser and the index strip; the provider layer on the server
    // side is narrowed in a separate change.
    const MARKET_ORDER = ['US']
    const MARKET_LABEL_KEY = {
      US: 'US market',
      HK: 'HK market',
      CN: 'CN market',
      JP: 'JP market',
      CRYPTO: 'Crypto',
    }

    /** Fallback market of a symbol whose record carried none. */
    function marketOfSymbol(symbol) {
      const raw = String(symbol == null ? '' : symbol).toUpperCase()
      if (/\.HK$/.test(raw)) return 'HK'
      if (/\.(SH|SZ|BJ)$/.test(raw)) return 'CN'
      if (/\.T$/.test(raw)) return 'JP'
      return 'US'
    }

    function isNum(value) {
      return typeof value === 'number' && Number.isFinite(value)
    }

    /**
     * Watchlist identity: market + symbol.
     *
     * A bare crypto base and an exchange ticker can share their spelling — `BTC`
     * is also a NYSE-listed trust and `SUI` a US REIT — so "already in the
     * watchlist" must never be decided on the symbol alone, or adding the coin
     * would mark the stock as added too.
     */
    function trackKey(record) {      if (!record || !record.symbol) return ':'
      return `${record.market || ''}:${record.symbol}`
    }

    function digitsFor(value) {
      if (!isNum(value)) return 2
      const abs = Math.abs(value)
      if (abs >= 1) return 2
      if (abs === 0) return 2
      // Sub-dollar assets (crypto especially) need enough decimals to be readable.
      if (abs >= 0.1) return 3
      return Math.min(8, Math.max(4, Math.ceil(-Math.log10(abs)) + 3))
    }

    function money(value, currency) {
      if (!isNum(value)) return '—'
      const sign = CURRENCY_SIGN[currency] || ''
      // The sign of a negative amount belongs to the number, not to the currency.
      const negative = value < 0
      const body = grouped(Math.abs(value), digitsFor(value))
      return `${negative ? '-' : ''}${sign}${body}`
    }

    /**
     * Thousands separators for whole-dollar magnitudes only. A price like 141.20
     * must stay exactly as it is — the panel prints prices, and a comma rule
     * applied to sub-thousand values would change how quotes read. Grouping is
     * what makes an account-size figure ($17,200) readable at a glance.
     */
    function grouped(value, digits) {
      const fixed = Math.abs(value).toFixed(typeof digits === 'number' ? digits : digitsFor(value))
      if (Math.abs(value) < 1000) return fixed
      const whole = fixed.split('.')[0]
      const fraction = fixed.split('.')[1]
      const groupedWhole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
      return `${groupedWhole}${fraction === undefined ? '' : `.${fraction}`}`
    }

    function plain(value, digits) {
      if (!isNum(value)) return '—'
      return value.toFixed(typeof digits === 'number' ? digits : digitsFor(value))
    }

    function signed(value, digits) {
      if (!isNum(value)) return '—'
      return `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value).toFixed(typeof digits === 'number' ? digits : digitsFor(value))}`
    }

    /**
     * A quote with no price prints nothing else: a change and a percentage need a
     * base, and a cache that came back half-written otherwise renders a dash next
     * to "+7.35%", which reads as a real move that never happened.
     */
    /** Difference between two percentage moves, in percentage points. */
    function relativePct(a, b) {
      return isNum(a) && isNum(b) ? a - b : null
    }

    function priced(quote) {
      return Boolean(quote && isNum(quote.price))
    }

    function percent(value) {
      if (!isNum(value)) return '—'
      return `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value).toFixed(2)}%`
    }

    /** A share of the book is not a change: no sign, one decimal, so 「17.5%」 never reads as +17.5. */
    function weightLabel(pct) {
      if (!isNum(pct)) return '—'
      // Round half up before fixing the decimals: 17.45 is stored as 17.449999…, and a
      // reader who sees 17.4 next to a 17.45 tooltip will call it a bug.
      return `${(Math.round(pct * 10 + 1e-9) / 10).toFixed(1)}%`
    }

    // A profile URL is shown as its name, not as a query string: the scheme and
    // the www. carry no meaning for the reader, and a 200-character URL would
    // push the row apart.
    /** '2026-09-30' reads as '2026 Q3' — the fiscal quarter a report belongs to. */
    function quarterLabel(iso) {
      const text = typeof iso === 'string' ? iso : ''
      const year = text.slice(0, 4)
      const month = Number(text.slice(5, 7))
      if (!/^\d{4}$/.test(year) || !Number.isFinite(month) || month < 1 || month > 12) return text || '—'
      return `${year} Q${Math.ceil(month / 3)}`
    }

    function siteOf(url) {
      const text = String(url || '').trim()
      if (!text) return ''
      return text.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '')
    }

    // One place for every key the panel answers to: the overlay and the handlers
    // cannot drift apart if the table is the source the reader is shown.
    /**
     * Shares that keep a stop-out at or under the amount at risk. A stop above
     * the price, a zero account or a zero risk all answer null: sizing has no
     * meaning there, and a silent zero would read like "buy nothing".
     */
    function sizeFor(price, stop, account, riskPct) {
      if (!isNum(price) || !isNum(stop) || !isNum(account) || !isNum(riskPct)) return null
      if (price <= 0 || stop <= 0 || stop >= price || account <= 0 || riskPct <= 0) return null
      const perShare = price - stop
      const riskMoney = (account * riskPct) / 100
      const shares = Math.floor(riskMoney / perShare)
      const value = shares > 0 ? shares * price : 0
      return {
        shares: shares > 0 ? shares : 0,
        value,
        riskMoney,
        stopPct: ((price - stop) / price) * 100,
        sharePct: value > 0 ? (value / account) * 100 : 0,
      }
    }

    /** A stop a usable distance away: two average ranges, else the 20-day line. */
    function suggestStop(price, tech) {
      if (!isNum(price) || price <= 0) return null
      const atr = tech && isNum(tech.atr14) ? tech.atr14 : null
      if (atr && atr > 0) {
        const byAtr = price - 2 * atr
        if (byAtr > 0) return Math.round(byAtr * 100) / 100
      }
      const ma20 = tech && isNum(tech.ma20) ? tech.ma20 : null
      if (ma20 && ma20 > 0 && ma20 < price) return Math.round(ma20 * 100) / 100
      return null
    }

    /**
     * The risk setting that fills the position without spending more than the
     * account. sizeFor takes the risk from the money side, so a large number
     * there is not an error — it simply stops meaning anything, because the
     * shares it asks for cost more than the account holds. A reader who types
     * 15% sees a share count and a position larger than their money, and has to
     * work out which of the two they meant. This states the ceiling instead: the
     * largest whole percent whose position still fits, which is what "risk"
     * means once the entry is cash that has to be paid for. Answering from 100
     * downward keeps it a whole number; a stop distance so wide that no whole
     * percent fits answers null rather than a misleading one.
     */
    function suggestRiskWithinPosition(price, stop, account) {
      if (!isNum(price) || !isNum(stop) || !isNum(account)) return null
      if (price <= 0 || stop <= 0 || stop >= price || account <= 0) return null
      for (let pct = 100; pct >= 1; pct -= 1) {
        const plan = sizeFor(price, stop, account, pct)
        if (plan && plan.shares > 0 && plan.value <= account) return pct
      }
      return null
    }

    // Arrow keys walk a list one row at a time and wrap around, so a short
    // list never traps the caret at an end. -1 means "nothing highlighted yet":
    // the first press lands on either end depending on the direction asked for.
    function nextNavIndex(current, length, delta) {
      if (!length || length < 1) return -1
      if (!isNum(current) || current < 0 || current >= length) return delta > 0 ? 0 : length - 1
      return (current + delta + length) % length
    }

    const SHORTCUTS = [
      { keys: '/', label: 'Jump to search' },
      { keys: '↑ ↓', label: 'Move through the results or the list' },
      { keys: 'Enter', label: 'Open the highlighted symbol' },
      { keys: '← →', label: 'Previous or next position (detail)' },
      { keys: 'Esc', label: 'Back to the list' },
      { keys: '?', label: 'Show or hide this list' },
    ]

    // The panel uses short marks instead of sentences in dense places. A reader
    // who has not seen any of them should not have to infer what a colour or a
    // pill means, so the same dialog that lists the keys lists the marks.
    /**
     * The few facts a bug report needs and the panel can read itself: whether the
     * local store works, whether notifications are allowed, and how wide the slot
     * is. A blank panel cannot show cards, so this lives in the help dialog.
     */
    function diagnostics(t) {
      const rows = []
      let storage = 'blocked'
      try {
        if (typeof window !== 'undefined' && window.localStorage) {
          window.localStorage.setItem('tm-probe', '1')
          window.localStorage.removeItem('tm-probe')
          storage = 'available'
        }
      } catch (_) {
        storage = 'blocked'
      }
      rows.push({ k: t('Storage'), v: t(storage) })
      let notice = 'not supported'
      try {
        if (typeof window !== 'undefined' && typeof window.Notification === 'function') {
          notice = String(window.Notification.permission || 'default')
        }
      } catch (_) {
        notice = 'not supported'
      }
      rows.push({ k: t('Notifications'), v: t(notice) })
      let size = 'unknown'
      try {
        if (typeof window !== 'undefined' && isNum(window.innerWidth)) {
          size = `${Math.round(window.innerWidth)}×${Math.round(window.innerHeight)}`
        }
      } catch (_) {
        size = 'unknown'
      }
      rows.push({ k: t('Window'), v: size })
      return rows
    }

    /**
     * The same rows as one block of text, so a report can be pasted instead of
     * retyped. The user agent and the panel's own rect are appended because a
     * blank panel is usually a layout problem, and those two numbers say whether
     * the frame has an area at all.
     */
    function diagnosticsText(t) {
      const lines = diagnostics(t).map((row) => `${row.k}: ${row.v}`)
      try {
        if (typeof navigator !== 'undefined' && navigator.userAgent) lines.push(`UA: ${navigator.userAgent}`)
      } catch (_) {}
      try {
        const page =
          typeof document !== 'undefined' && typeof document.querySelector === 'function'
            ? document.querySelector('.tm-page')
            : null
        if (page && typeof page.getBoundingClientRect === 'function') {
          const rect = page.getBoundingClientRect()
          lines.push(`Panel: ${Math.round(rect.width)}x${Math.round(rect.height)}`)
        }
      } catch (_) {}
      return lines.join('\n')
    }

    const LEGEND = [
      { mark: '★', label: 'On the watchlist' },
      { mark: 'Held', label: 'You hold a position in it (cost basis filled in)' },
      { mark: 'today', label: 'What the day did to that position, in money' },
      { mark: 'last look', label: 'Change since this panel was last open, not since the previous close' },
      { mark: 'week', label: 'An event inside the next seven days is marked in amber' },
      { mark: 'same day', label: 'Two calendars land on the same day' },
    ]

    // `?` must not fire while the caret is in a field, and must not swallow the
    // browser shortcuts that also use it (Cmd+? on some layouts).
    function wantsHelp(event) {
      if (!event || event.defaultPrevented) return false
      if (event.altKey || event.ctrlKey || event.metaKey) return false
      if (event.key !== '?') return false
      const node = event.target
      const tag = (node && node.tagName) || ''
      return !(tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (node && node.isContentEditable))
    }

    function volumeText(value) {
      if (!isNum(value)) return '—'
      const abs = Math.abs(value)
      if (abs >= 1e9) return `${(value / 1e9).toFixed(2)}B`
      if (abs >= 1e6) return `${(value / 1e6).toFixed(2)}M`
      if (abs >= 1e3) return `${(value / 1e3).toFixed(1)}K`
      return String(Math.round(value))
    }

    /**
     * Compact money for figures that would otherwise be fourteen characters
     * wide: SEC revenue and balance-sheet lines are in the hundred-billions.
     */
    function compactMoney(value, currency) {
      if (!isNum(value)) return '—'
      const sign = CURRENCY_SIGN[currency] || ''
      const abs = Math.abs(value)
      if (abs >= 1e12) return `${sign}${(value / 1e12).toFixed(2)}T`
      if (abs >= 1e9) return `${sign}${(value / 1e9).toFixed(2)}B`
      if (abs >= 1e6) return `${sign}${(value / 1e6).toFixed(2)}M`
      if (abs >= 1e3) return `${sign}${(value / 1e3).toFixed(1)}K`
      return `${sign}${value.toFixed(2)}`
    }

    function clockOf(value) {
      const ms = epochOf(value)
      if (!ms) return '—'
      const d = new Date(ms)
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    }

    function dateTimeOf(value) {
      const ms = epochOf(value)
      if (!ms) return '—'
      const d = new Date(ms)
      const pad = (n) => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    }

    function dateOf(value) {
      const ms = epochOf(value)
      if (!ms) return '—'
      const d = new Date(ms)
      const pad = (n) => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    }

    // Calendar dates that come from upstream (ex-dividend days) are UTC
    // midnights, not local instants: formatting them in local time shifts a
    // 2026-11-12 payout to 11-11 anywhere west of Greenwich.
    function dateOfUtc(value) {
      const ms = epochOf(value)
      if (!ms) return '—'
      const d = new Date(ms)
      const pad = (n) => String(n).padStart(2, '0')
      return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
    }

    // "today" / "tomorrow" / "in 5 days" for a future date, empty otherwise —
    // used for scheduled facts such as the ex-dividend day, which Yahoo may
    // already have moved into the past. Day boundaries are UTC for the same
    // reason as above.
    function relativeDayOf(value, translator) {
      const ms = epochOf(value)
      if (!ms) return ''
      // A page can be read in either language, so the caller's translator wins;
      // the bare string is the unbound English default.
      const tr = typeof translator === 'function' ? translator : (text, vars) => translate(text).replace(/\{(\w+)\}/g, (match, key) => (vars && vars[key] != null ? String(vars[key]) : match))
      const floorUtc = (t0) => Math.floor(t0 / 86_400_000) * 86_400_000
      const days = Math.round((floorUtc(ms) - floorUtc(Date.now())) / 86_400_000)
      if (days < 0) return ''
      if (days === 0) return tr('today')
      if (days === 1) return tr('tomorrow')
      return tr('in {n} days', { n: days })
    }

    /**
     * Compact age for a headline: 12m, 3h, 2d. Deliberately coarser than a
     * timestamp — a news card answers "how stale is this", not "when exactly",
     * and the exact time sits in the row's tooltip.
     */
    // The holdings feed answers "what happened"; the today filter answers "what
    // happened since I last looked". Rows without a usable stamp never qualify.
    function recentNews(items, now = Date.now(), hours = 24) {
      const floor = now - hours * 3600 * 1000
      return (items || []).filter((item) => isNum(item.at) && item.at >= floor)
    }

    /**
     * Why the news card has no rows, in the reader's words.
     *
     * A feed that answers with nothing is information: hiding the card made an
     * empty answer look like a missing feature, and the usual cause (a
     * rate-limited upstream whose empty reply is already cached) is exactly the
     * case worth saying out loud. `null` means there is nothing to explain.
     */
    function newsEmptyReason(payload, rows, error) {
      if (Array.isArray(rows) && rows.length) return null
      if (error) return 'The news feed could not be reached.'
      if (!Array.isArray(payload)) return null
      if (payload.length) return 'Nothing in the last 24 hours — turn the filter off to see older headlines.'
      return 'The feed answered with nothing — it may be rate limited, or this ticker had no story.'
    }

    function agoOf(value, now = Date.now()) {
      const ms = epochOf(value)
      if (!ms || !Number.isFinite(now)) return ''
      const minutes = Math.floor((now - ms) / 60_000)
      if (minutes < 1) return translate('just now')
      if (minutes < 60) return `${minutes}m`
      const hours = Math.round(minutes / 60)
      if (hours < 24) return `${hours}h`
      const days = Math.round(hours / 24)
      return days < 30 ? `${days}d` : `${Math.round(days / 30)}mo`
    }

    function epochOf(value) {
      if (isNum(value)) return value > 1e12 ? value : value > 1e9 ? value * 1000 : null
      if (typeof value === 'string' && value) {
        const parsed = Date.parse(value)
        return Number.isFinite(parsed) ? parsed : null
      }
      return null
    }

    function nameOf(record, fallback) {
      if (!record) return fallback || '—'
      return record.name || record.nameZh || record.symbol || fallback || '—'
    }

    /* The row name is read at a glance, never hovered, and production rows
       carry both names. Chinese mode used to print the English one first
       ('Vanguard Information Technology Index Fund ETF Shares · 先锋信息技术 ETF'), which
       spent forty characters of English before the reader reached the name
       they actually scan for. The tooltip keeps both, so nothing is lost. */
    function rowName(item, lang) {
      if (!item) return '—'
      const en = item.name || ''
      const zh = item.nameZh || ''
      if (lang === 'zh') return zh || en || item.symbol || '—'
      return en || zh || item.symbol || '—'
    }

    function rowNameTitle(item, lang) {
      if (!item) return ''
      const parts = []
      for (const value of [rowName(item, lang), item.name, item.nameZh]) {
        if (value && parts.indexOf(value) === -1) parts.push(value)
      }
      return parts.join(' · ')
    }

    /* An index tile gives its name one line, and the data source sends the
       official title ('Dow Jones Industrial Average', 'PHLX Semiconductor
       Index'), which clips inside a 152px tile at every width. The tile prints
       the name a desk would say; the full title stays in the tooltip. Chinese
       names are already short enough, so they are left alone. */
    const INDEX_SHORT_NAME = {
      '^IXIC': 'Nasdaq Composite',
      '^NDX': 'Nasdaq-100',
      '^GSPC': 'S&P 500',
      '^DJI': 'Dow Jones',
      '^SOX': 'PHLX Semiconductor',
      '^RUT': 'Russell 2000',
      '^VIX': 'VIX',
      '^TNX': '10Y Treasury',
      'DX-Y.NYB': 'Dollar Index',
    }

    function indexFullName(item, lang) {
      if (!item) return ''
      if (lang === 'zh') return item.nameZh || item.name || item.symbol || ''
      return item.name || item.nameZh || item.symbol || ''
    }

    function indexTileName(item, lang) {
      const full = indexFullName(item, lang)
      if (lang === 'zh') return full
      return INDEX_SHORT_NAME[String((item && item.symbol) || '').toUpperCase()] || full
    }

    /* Nine tiles over six columns leaves three empty cells, and the hole reads
       as a layout mistake before any number on the card does. This says how many
       trailing tiles to widen and how far: only when the remainder divides the
       column count evenly (9 over 6 -> the last 3 tiles take 2 columns each), so
       a lone leftover tile keeps its own width instead of stretching across the
       whole card. */
    function lastRowSpan(tileCount, columns) {
      const none = { span: 1, from: tileCount }
      if (!(tileCount > 0) || !(columns > 1)) return none
      const rest = tileCount % columns
      if (rest === 0 || rest === 1) return none
      if (columns % rest !== 0) return none
      return { span: columns / rest, from: tileCount - rest }
    }

    /** Apply lastRowSpan to a rendered grid: the column count exists only after layout. */
    function fillLastRow(node) {
      if (!node || !node.children || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return
      const tiles = []
      for (let i = 0; i < node.children.length; i += 1) {
        const child = node.children[i]
        if (child && String(child.className || '').indexOf('tm-index') !== -1) tiles.push(child)
      }
      if (!tiles.length) return
      const computed = window.getComputedStyle(node)
      const columns = String(computed.gridTemplateColumns || '').trim().split(/\s+/).filter(Boolean).length
      const plan = lastRowSpan(tiles.length, columns)
      for (let i = 0; i < tiles.length; i += 1) {
        const want = plan.span > 1 && i >= plan.from ? `span ${plan.span}` : ''
        if ((tiles[i].style.gridColumn || '') !== want) tiles[i].style.gridColumn = want
      }
    }

    function trendClass(value) {
      if (!isNum(value)) return ''
      return value > 0 ? 'tm-up' : value < 0 ? 'tm-down' : 'tm-flat'
    }

    function toneOf(price, previousClose) {
      if (!isNum(price) || !isNum(previousClose) || price === previousClose) return ''
      return price > previousClose ? 'tm-up' : 'tm-down'
    }

    // -------------------------------------------------------------------- http
    // The panel mounts several independent readers, and more than one of them
    // can ask for the same path in the same tick — the event board and the
    // earnings column both want /earnings?days=14. A duplicate read costs a
    // full round trip for a payload that is already in flight, so identical
    // GETs share one fetch until the first one settles. The shared fetch is
    // given no signal: a caller that walks away (unmount, a re-run of the same
    // effect) must not cancel the answer someone else is still waiting for; the
    // caller's own abort is applied to its own promise below.
    const readsInFlight = new Map()

    function abortedError() {
      const error = new Error('aborted')
      error.name = 'AbortError'
      return error
    }

    function abortable(promise, signal) {
      if (!signal) return promise
      if (signal.aborted) return Promise.reject(abortedError())
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(abortedError())
        signal.addEventListener('abort', onAbort)
        const settle = (fn) => (value) => {
          signal.removeEventListener('abort', onAbort)
          fn(value)
        }
        promise.then(settle(resolve), settle(reject))
      })
    }

    function sharedRead(key, run) {
      const pending = readsInFlight.get(key)
      if (pending) return pending
      const promise = run()
      readsInFlight.set(key, promise)
      const clear = () => {
        if (readsInFlight.get(key) === promise) readsInFlight.delete(key)
      }
      promise.then(clear, clear)
      return promise
    }

    async function send(path, options) {
      const opts = Object.assign({ credentials: 'same-origin', headers: {} }, options || {})
      if (opts.body !== undefined && typeof opts.body !== 'string') {
        opts.body = JSON.stringify(opts.body)
        opts.headers = Object.assign({ 'content-type': 'application/json' }, opts.headers)
      }
      opts.headers = Object.assign({ accept: 'application/json' }, opts.headers)
      const response = await fetch(API_BASE + path, opts)
      let payload = null
      try {
        payload = await response.json()
      } catch (_) {
        payload = null
      }
      if (!response.ok || !payload || payload.ok === false) {
        const info = (payload && payload.error) || {}
        const error = new Error(info.message || `request failed with status ${response.status}`)
        error.code = info.code || `HTTP_${response.status}`
        error.status = response.status
        // 0.7.0: surface the server's own retry hint so the panel can say "wait N s".
        const headerRetry = response.headers && typeof response.headers.get === 'function' ? Number(response.headers.get('retry-after')) : NaN
        error.retryAfterMs = info.retryAfterMs || (Number.isFinite(headerRetry) && headerRetry > 0 ? headerRetry * 1000 : null)
        throw error
      }
      return payload.value
    }

    async function request(path, options) {
      const opts = options || {}
      const read = !opts.method || String(opts.method).toUpperCase() === 'GET'
      if (!read) return send(path, opts)
      const key = path + (opts.body === undefined ? '' : ' ' + (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)))
      const promise = sharedRead(key, () => send(path, Object.assign({}, opts, { signal: undefined })))
      return abortable(promise, opts.signal)
    }

    const apiGet = (path, signal) => request(path, { signal })
    const apiPost = (path, body, signal) => request(path, { method: 'POST', body: body || {}, signal })

    /* /quote, /profile and /news/<symbol> answer `{ data, meta }` so a card can
       say how old a number is; /candles keeps data, meta and technical side by
       side, and /quotes answers an array of the same envelopes. Reads that want
       the payload itself go through here: a body that carries a meta sibling is
       unwrapped, everything else is handed back untouched so a direct answer
       keeps working and no caller has to know which build it talks to. */
    function envelope(payload) {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload
      return payload.meta && payload.data !== undefined ? payload.data : payload
    }

    /**
     * The calendar route can answer for the tickers on screen instead of the whole
     * market, and for a watchlist of eleven that is a few rows out of a few
     * hundred. Above the cap the URL stops being worth it, and an empty list means
     * there is nothing to narrow — both fall back to the full window.
     */
    const CALENDAR_SYMBOL_CAP = 40
    function calendarPath(days, rows) {
      const symbols = []
      for (const row of rows || []) {
        // Rows are watchlist records, but a caller that already holds plain
        // tickers should not have to wrap them: a string is a symbol.
        const raw = typeof row === 'string' ? row : row && row.symbol
        const symbol = String(raw || '').trim().toUpperCase()
        if (symbol && !symbols.includes(symbol)) symbols.push(symbol)
      }
      const base = `/earnings?days=${days}`
      if (!symbols.length || symbols.length > CALENDAR_SYMBOL_CAP) return base
      return `${base}&symbols=${encodeURIComponent(symbols.join(','))}`
    }

    /**
     * Which tickers the default board can actually display: the mega caps it
     * keeps for context plus everything the reader owns. `mergeEventRows` in
     * `major` scope throws away every other earnings row, so pulling the
     * market-wide calendar to render one of its 357 rows was the worst trade on
     * the page: the narrow answer is under a kilobyte.
     */
    function eventWindowSymbols(held) {
      const symbols = []
      const listed = Array.isArray(held) ? held : held && typeof held.keys === 'function' ? [...held.keys()] : []
      for (const item of [...MEGA_CAPS, ...listed]) {
        const raw = typeof item === 'string' ? item : item && item.symbol
        const symbol = String(raw || '').trim().toUpperCase()
        if (symbol && !symbols.includes(symbol)) symbols.push(symbol)
      }
      return symbols
    }

    /**
     * The board's calendar request. `wide` is the reader asking for the whole
     * market (the 全部 chip) — the only state that earns the full download.
     */
    function eventWindowPath(options) {
      const opts = options || {}
      return opts.wide ? '/earnings?days=30' : calendarPath(30, eventWindowSymbols(opts.held))
    }

    function useAsync(loader, deps, options) {
      const opts = options || {}
      const [state, setState] = useState({ loading: Boolean(opts.immediate !== false), error: null, data: null })
      const [nonce, setNonce] = useState(0)
      const reload = useCallback(() => setNonce((n) => n + 1), [])
      useEffect(() => {
        let alive = true
        const controller = new AbortController()
        setState((prev) => ({ loading: true, error: null, data: prev.data }))
        Promise.resolve()
          .then(() => loader(controller.signal))
          .then((data) => {
            if (alive) setState({ loading: false, error: null, data })
          })
          .catch((error) => {
            if (alive && error && error.name !== 'AbortError') setState({ loading: false, error, data: null })
          })
        return () => {
          alive = false
          controller.abort()
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, deps.concat([nonce]))
      return Object.assign({ reload }, state)
    }

    // ------------------------------------------------------------------- atoms
    function Spinner({ label }) {
      const { t } = useT()
      return h('div', { className: 'tm-spinner' }, h('span', { className: 'tm-spinner__dot' }), h('span', null, label || t('Loading…')))
    }

    function ErrorNote({ error, onRetry }) {
      const { t } = useT()
      if (!error) return null
      const rateLimited = error.code === 'RATE_LIMITED'
      const waitSeconds = error.retryAfterMs ? Math.max(1, Math.ceil(error.retryAfterMs / 1000)) : null
      // 0.8.0 (round-3 P0-b/P1⑦): say plainly why a whole panel is refused
      // instead of leaking the raw host message at the user.
      const explanation = (() => {
        if (rateLimited)
          return (
            t('Too many requests; the panel is protecting the upstream data sources.') +
            (waitSeconds ? ' ' + t('Try again in about {n} seconds.').replace('{n}', String(waitSeconds)) : '')
          )
        if (error.code === 'HOST_SECURITY_UNAVAILABLE')
          return t('This deployment has no host security fence, so the panel refuses to answer rather than serve an unverifiable caller.')
        if (error.code === 'NO_IDENTITY')
          return t('This DSH profile has no trustworthy per-user identity, so the watchlist and preferences are unavailable. Market data still works.')
        if (error.code === 'FORBIDDEN') return t('This request did not pass the DSH host/origin check.')
        if (error.code === 'UNAUTHENTICATED') return t('No authenticated DSH browser session for this request.')
        return error.message || String(error)
      })()
      return h(
        'div',
        { className: 'tm-error' },
        h('div', { className: 'tm-error__msg' }, h('strong', null, (error.code || 'ERROR') + ' '), explanation),
        onRetry ? h('button', { className: 'tm-btn tm-btn--ghost', onClick: onRetry }, t('Retry')) : null,
      )
    }

    function Empty({ children }) {
      return h('div', { className: 'tm-empty' }, children)
    }

    function Card({ title, right, children, className, id }) {
      return h(
        'section',
        { className: 'tm-card' + (className ? ' ' + className : ''), id },
        title ? h('header', { className: 'tm-card__head' }, h('h3', { className: 'tm-card__title' }, title), right || null) : null,
        h('div', { className: 'tm-card__body' }, children),
      )
    }

    function Cell({ label, value, tone, title }) {
      return h(
        'div',
        { className: 'tm-cell', title: title || undefined },
        h('span', { className: 'tm-cell__k' }, label),
        h('span', { className: 'tm-cell__v' + (tone ? ' ' + tone : '') }, value),
      )
    }

    /** EN / 中文 switch. Lives in the panel header. */
    function LangToggle() {
      const ui = useStore()
      const active = effectiveLang(ui)
      const { t } = useT()
      return h(
        'div',
        { className: 'tm-langs', role: 'group', 'aria-label': t('Language'), title: t('Language') },
        LANGS.map((lang) =>
          h(
            'button',
            {
              key: lang,
              className: 'tm-lang' + (lang === active ? ' tm-lang--active' : ''),
              title: LANG_LABEL[lang] || lang,
              'aria-pressed': lang === active,
              onClick: () => persistLang(lang),
            },
            LANG_SHORT[lang] || lang.toUpperCase(),
          ),
        ),
      )
    }

    /**
     * White-on-black / black-on-white switch. Lives in the panel header next to
     * the language switch; the visible label stays short, the tooltip spells the
     * scheme out.
     */
    function ThemeToggle() {
      const { ui, t } = useT()
      const active = effectiveTheme(ui)
      return h(
        'div',
        { className: 'tm-themes', role: 'group', 'aria-label': t('Theme'), title: t('Theme') },
        THEME_SCHEMES.map((scheme) =>
          h(
            'button',
            {
              key: scheme,
              className: 'tm-thm' + (scheme === active ? ' tm-thm--active' : ''),
              title: scheme === 'dark' ? t('Dark theme') : t('Light theme'),
              'aria-pressed': scheme === active,
              onClick: () => persistTheme(scheme),
            },
            scheme === 'dark' ? t('Dark') : t('Light'),
          ),
        ),
      )
    }

    /**
     * §21: always show the provider timestamp, never claim the data is live.
     * "Last available data" only when we are knowingly serving something stale.
     */
    function Freshness({ meta, data, compact }) {
      const { t } = useT()
      const stale = Boolean((meta && meta.stale) || (data && data.stale))
      const timestamp = (meta && meta.timestamp) || (data && data.timestamp)
      return h(
        'div',
        { className: 'tm-fresh' + (stale ? ' tm-fresh--stale' : '') + (compact ? ' tm-fresh--compact' : '') },
        h('span', { className: 'tm-fresh__time' }, t('Updated {time}', { time: clockOf(timestamp) })),
        h('span', { className: 'tm-fresh__note' }, stale ? t('Last available data') : t('Data may be delayed')),
        data && data.source ? h('span', { className: 'tm-fresh__src' }, t('Source: {source}', { source: data.source })) : null,
        stale && meta && meta.staleReason ? h('span', { className: 'tm-fresh__why', title: meta.staleReason }, t('cached')) : null,
      )
    }

    // ---------------------------------------------------------------- charting
    function downsample(bars, max) {
      if (!Array.isArray(bars)) return []
      if (bars.length <= max) return bars
      const step = Math.ceil(bars.length / max)
      const out = []
      for (let i = 0; i < bars.length; i += step) out.push(bars[i])
      if (out[out.length - 1] !== bars[bars.length - 1]) out.push(bars[bars.length - 1])
      return out
    }

    function buildGeometry(bars, series, width, height, marks) {
      const highs = bars.map((b) => b.high).filter(isNum)
      const lows = bars.map((b) => b.low).filter(isNum)
      const max = highs.length ? Math.max.apply(null, highs) : 0
      const min = lows.length ? Math.min.apply(null, lows) : 0
      const span = max - min || Math.max(max * 0.01, 1)
      const padTop = 10
      const padBottom = 6
      const priceH = height * 0.72 - padTop - padBottom
      const volumeTop = height * 0.74
      const volumeH = height - volumeTop - 14
      const slot = width / bars.length
      const bodyW = Math.max(1, Math.min(slot * 0.62, 14))
      const yOf = (price) => padTop + (1 - (price - min) / span) * priceH
      const volumeMax = Math.max.apply(null, bars.map((b) => (isNum(b.volume) ? b.volume : 0)).concat([1]))
      const grid = [0, 0.25, 0.5, 0.75, 1].map((t) => padTop + t * priceH)
      const wicks = []
      const bodies = []
      const volumes = []
      bars.forEach((bar, i) => {
        const x = i * slot + slot / 2
        const up = (bar.close ?? 0) >= (bar.open ?? 0)
        wicks.push({ key: 'w' + i, x1: x, x2: x, y1: yOf(bar.high), y2: yOf(bar.low), up })
        const openY = yOf(bar.open)
        const closeY = yOf(bar.close)
        bodies.push({ key: 'b' + i, x: x - bodyW / 2, y: Math.min(openY, closeY), w: bodyW, h: Math.max(1, Math.abs(closeY - openY)), up })
        const volume = isNum(bar.volume) ? bar.volume : 0
        const barH = Math.max(0.5, (volume / volumeMax) * volumeH)
        volumes.push({ key: 'v' + i, x: x - bodyW / 2, y: volumeTop + (volumeH - barH), w: bodyW, h: barH, up })
      })
      // A horizontal mark is only drawn when the price is inside the window the
      // chart is showing: a cost line far outside the range would sit on the
      // frame and imply a scale the bars do not have.
      const levels = []
      for (const mark of Array.isArray(marks) ? marks : []) {
        if (!mark || !isNum(mark.price)) continue
        if (mark.price < min || mark.price > max) continue
        levels.push({ key: mark.key || String(mark.price), label: mark.label || '', price: mark.price, y: yOf(mark.price) })
      }
      const lines = []
      if (series && Array.isArray(series.timestamp)) {
        const lookup = { ma20: new Map(), ma50: new Map(), ma200: new Map() }
        series.timestamp.forEach((ts, i) => {
          ;['ma20', 'ma50', 'ma200'].forEach((key) => {
            const value = series[key] && series[key][i]
            if (isNum(value)) lookup[key].set(epochOf(ts), value)
          })
        })
        ;['ma20', 'ma50', 'ma200'].forEach((key) => {
          const points = []
          bars.forEach((bar, i) => {
            const value = lookup[key].get(epochOf(bar.timestamp))
            if (isNum(value)) points.push(`${(i * slot + slot / 2).toFixed(1)},${yOf(value).toFixed(1)}`)
          })
          if (points.length > 1) lines.push({ key, points: points.join(' ') })
        })
      }
      return { grid, wicks, bodies, volumes, lines, levels, min, max, first: bars[0], last: bars[bars.length - 1] }
    }

    function CandleChart({ candles, series, interval, degraded, read, cost }) {
      const { t } = useT()
      const bars = useMemo(() => downsample(candles || [], 320), [candles])
      const marks = useMemo(
        () => (isNum(cost) ? [{ key: 'cost', price: cost, label: t('Your cost') }] : []),
        [cost],
      )
      const geo = useMemo(() => buildGeometry(bars, series, 1000, 340, marks), [bars, series, marks])
      if (!bars.length) return h(Empty, null, t('Data unavailable'))
      return h(
        'div',
        { className: 'tm-chart' },
        h(
          'svg',
          {
            className: 'tm-chart__svg',
            viewBox: '0 0 1000 340',
            preserveAspectRatio: 'none',
            role: 'img',
            // A drawn chart is opaque to a screen reader; the label says what
            // the picture is (how many bars, which window, where it closed).
            'aria-label': geo.last
              ? t('{n} bars, {from} to {to}; last close {close}', {
                  n: bars.length,
                  from: monthDay(geo.first.timestamp),
                  to: monthDay(geo.last.timestamp),
                  close: plain(geo.last.close),
                })
              : t('Price chart'),
          },
          geo.grid.map((y, i) => h('line', { key: 'g' + i, className: 'tm-chart__grid', x1: 0, x2: 1000, y1: y, y2: y })),
          geo.levels.map((level) =>
            h(
              'g',
              { key: 'lv' + level.key },
              h('line', { className: 'tm-chart__level', x1: 0, x2: 1000, y1: level.y, y2: level.y }),
              h('text', { className: 'tm-chart__level-tag', x: 994, y: Math.max(11, level.y - 4), textAnchor: 'end' }, `${level.label} ${plain(level.price)}`),
            ),
          ),
          geo.volumes.map((v) => h('rect', { key: v.key, className: 'tm-chart__vol' + (v.up ? ' tm-chart__vol--up' : ''), x: v.x, y: v.y, width: v.w, height: v.h })),
          geo.wicks.map((w) => h('line', { key: w.key, className: 'tm-chart__wick' + (w.up ? ' tm-up-stroke' : ' tm-down-stroke'), x1: w.x1, x2: w.x2, y1: w.y1, y2: w.y2 })),
          geo.bodies.map((b) => h('rect', { key: b.key, className: 'tm-chart__body' + (b.up ? ' tm-up-fill' : ' tm-down-fill'), x: b.x, y: b.y, width: b.w, height: b.h })),
          geo.lines.map((l) => h('polyline', { key: l.key, className: 'tm-chart__ma tm-chart__ma--' + l.key, points: l.points, fill: 'none' })),
        ),
        h(
          'div',
          { className: 'tm-chart__legend' },
          h('span', null, t('High {value}', { value: plain(geo.max) })),
          h('span', null, t('Low {value}', { value: plain(geo.min) })),
          h('span', null, t('{count} bars', { count: bars.length })),
          degraded
            ? h(
                'span',
                {
                  className: 'tm-chart__partial',
                  title: t('The feed returned fewer bars than this range asks for; no reachable source publishes the rest.'),
                },
                t('partial history'),
              )
            : null,
          interval ? h('span', null, t('Interval {interval}', { interval })) : null,
          h('span', { className: 'tm-chart__ma-key tm-chart__ma-key--ma20' }, 'MA20'),
          h('span', { className: 'tm-chart__ma-key tm-chart__ma-key--ma50' }, 'MA50'),
          h('span', { className: 'tm-chart__ma-key tm-chart__ma-key--ma200' }, 'MA200'),
        ),
        read
          ? h('div', { className: 'tm-chart__read', title: t('A summary of what the indicators say, not a recommendation.') }, read)
          : null,
        h(
          'div',
          { className: 'tm-chart__footer' },
          h('span', null, `${dateOf(geo.first && geo.first.timestamp)} → ${dateOf(geo.last && geo.last.timestamp)}`),
          h('span', null, t('Last close {value}', { value: plain(geo.last && geo.last.close) })),
        ),
      )
    }

    // ------------------------------------------------------------------ search
    /**
     * Rows of a `/search` answer.
     *
     * Every host route is wrapped by `service.envelope()` as `{ data, meta }`, and
     * the search payload itself is `{ query, market, results, source }` — so the
     * rows live at `payload.data.results`. Reading `payload.results` (the mistake
     * that kept this panel empty) silently yields `undefined` and renders "no
     * matches" for a query the host answered perfectly. Accept the flattened
     * shape as well, so the panel still works if the envelope ever changes.
     */
    function searchRowsOf(payload) {
      const inner = payload && payload.data && typeof payload.data === 'object' ? payload.data : payload
      return inner && Array.isArray(inner.results) ? inner.results : []
    }

    /**
     * 1.1: the search index only knows names and codes, but the owner's own
     * rows also answer to their group tags ("核心仓", "watch") and to their
     * Chinese aliases. Matching the local rows first costs nothing and makes
     * "typing 核心" a real way to reach the tagged positions.
     */
    function localMatches(rows, text) {
      const needle = String(text || '').trim().toLowerCase()
      if (!needle) return []
      return (Array.isArray(rows) ? rows : [])
        .filter((row) => {
          const tags = Array.isArray(row && row.tags) ? row.tags : []
          const hay = [row && row.symbol, row && row.name, row && row.nameZh].concat(tags).filter(Boolean).join(' ').toLowerCase()
          return hay.includes(needle)
        })
        .slice(0, 6)
        .map((row) => ({ symbol: row.symbol, market: row.market || 'US', name: row.name || row.nameZh || '' }))
    }

    /**
     * The one and only search surface, and it stays at the top of the page.
     *
     * A code (`0700`, `600519.SH`), an English name (`Apple`, `NVIDIA`) or a
     * Chinese name (`苹果`, `腾讯`) is answered by `/search`, which the host runs
     * across every enabled market — US, HK, CN, JP and crypto — and returns
     * relevance-ranked. Matches open in a floating panel that overlays the page
     * instead of pushing the watchlist down, and every row ends in a `+` that adds
     * that symbol to the watchlist. Adding is therefore never a separate mode,
     * and no second search box further down the page can disagree with this one.
     */
    // 1.1: search history persistence mirrors the sort key rules — a private
    // localStorage slot, capped at 8, and every access wrapped because file://
    // contexts deny storage outright.
    const RECENT_KEY = 'tm-search-recent'
    const readRecent = () => {
      try {
        const raw = window.localStorage.getItem(RECENT_KEY)
        const list = raw ? JSON.parse(raw) : null
        return Array.isArray(list) ? list.filter((item) => item && typeof item.symbol === 'string').slice(0, 8) : []
      } catch (_) {
        return []
      }
    }

    // 1.2: price alerts are a local note-to-self, not a server feature — the
    // panel already holds a live quote for every row, so checking a bound costs
    // no request. Both bounds are optional and independent: "tell me above X"
    // and "tell me under Y" are different intentions, and one alert can hold
    // both. Keys are market-qualified for the same reason the watchlist is.
    const ALERTS_KEY = 'tm-alerts'
    const boundOf = (value) => {
      const n = typeof value === 'number' ? value : Number.parseFloat(value)
      return Number.isFinite(n) && n > 0 ? n : null
    }
    function readAlerts() {
      try {
        const raw = window.localStorage.getItem(ALERTS_KEY)
        const map = raw ? JSON.parse(raw) : null
        return map && typeof map === 'object' && !Array.isArray(map) ? map : {}
      } catch (_) {
        return {}
      }
    }
    function writeAlerts(map) {
      try {
        window.localStorage.setItem(ALERTS_KEY, JSON.stringify(map))
      } catch (_) {
        /* storage denied: the alert still holds until the panel is reloaded */
      }
    }
    /**
     * The bounds one row carries, or null when nothing is armed. A half-written
     * entry (blank strings, NaN) collapses to null so neither the row flag nor
     * the banner promises a check that will never fire.
     */
    function alertOf(map, record) {
      if (!map || !record) return null
      const entry = map[trackKey(record)]
      if (!entry || typeof entry !== 'object') return null
      const above = boundOf(entry.above)
      const below = boundOf(entry.below)
      const loss = boundOf(entry.loss)
      const move = boundOf(entry.move)
      // An armed plan is dismissed by the same rule as a lower bound: it stays
      // quiet until the price moves another point further past the level.
      const stop = boundOf(entry.stop)
      return above === null && below === null && loss === null && move === null && stop === null
        ? null
        : { above, below, loss, move, stop }
    }
    /**
     * Which armed bound the last price has crossed. `above` fires at or over the
     * upper bound, `below` at or under the lower one; a missing price never
     * fires, because a stale or failed quote must not raise a false alarm. A plan
     * this row has armed is checked in the same pass, so a name with only an
     * armed plan still reports its hit — the caller does not have to know which
     * kind of watch fired.
     */
    function alertHit(price, alert, armedStop) {
      if (!isNum(price)) return null
      if (alert) {
        if (isNum(alert.above) && price >= alert.above) return 'above'
        if (isNum(alert.below) && price <= alert.below) return 'below'
      }
      return stopHit(price, armedStop)
    }
    /**
     * The plan's own level, checked against the same print the price bounds use.
     * A stop is decided once and then needs watching every session, while a
     * typed bound belongs to that draft — so this reads the sizing card instead
     * of adding a fifth field. `stop` on its own never fires anything: it is a
     * plan, not an alarm, until the user arms it.
     */
    function stopHit(price, armed) {
      if (!armed || !armed.armed || !isNum(armed.price) || !isNum(price)) return null
      return price <= armed.price ? 'stop' : null
    }
    /**
     * The same note-to-self in percent: "tell me when this holding is down N%
     * from what I paid". It needs a cost basis, so a row without one never
     * fires — no cost, no claim about a loss.
     */
    function lossHit(position, alert) {
      if (!position || !isNum(position.pct) || !alert || !isNum(alert.loss)) return null
      return position.pct <= -alert.loss ? 'loss' : null
    }
    /**
     * An event, not a level: "tell me when this one moves N% in a day". The
     * quote already carries the session change, so it costs no request, and a
     * missing change never fires.
     */
    function moveHit(quote, alert) {
      if (!quote || !alert || !isNum(alert.move) || !isNum(quote.changePct)) return null
      if (Math.abs(quote.changePct) < alert.move) return null
      return quote.changePct < 0 ? 'down' : 'up'
    }
    /** The armed bounds as one line of text, for tooltips and the banner. */
    function alertBoundsText(alert, t, currency) {
      const parts = []
      if (alert) {
        if (isNum(alert.above)) parts.push(`${t('above')} ${money(alert.above, currency || 'USD')}`)
        if (isNum(alert.below)) parts.push(`${t('below')} ${money(alert.below, currency || 'USD')}`)
        if (isNum(alert.loss)) parts.push(t('max loss {n}%', { n: alert.loss }))
        if (isNum(alert.move)) parts.push(t('day move {n}%', { n: alert.move }))
      }
      // The plan is described as what it is — a level the position would be
      // exited at — so it never reads like a fourth typed bound.
      if (alert && alert.stop) parts.push(`${t('stop')} ${money(alert.stop, currency || 'USD')}`)
      return parts.join(' · ')
    }
    /**
     * The same bounds in the compact form the row chip has room for. The row used
     * to print only 「提醒」 and keep the numbers in a tooltip — the same hiding the
     * detail page's state line had, except this is the screen that is scanned
     * rather than read. Arrows carry the direction without a word, so a chip stays
     * short enough to sit beside the price instead of pushing the row into a third
     * line.
     */
    function alertChipText(alert, currency) {
      const parts = []
      if (alert) {
        if (isNum(alert.above)) parts.push(`↑${plain(alert.above, 2)}`)
        if (isNum(alert.below)) parts.push(`↓${plain(alert.below, 2)}`)
        if (isNum(alert.loss)) parts.push(`−${plain(alert.loss, 0)}%`)
        if (isNum(alert.move)) parts.push(`±${plain(alert.move, 0)}%`)
        if (isNum(alert.stop)) parts.push(`⏹${plain(alert.stop, 2)}`)
      }
      return parts.join(' ')
    }
    /**
     * Which watch fired, and at what level. The state line used to print a bare
     * 「已触发」 and leave the reader to work out whether it was the price bound,
     * the armed stop, the drawdown or the daily move — four rules, one word, and
     * the answer decides what the user does next.
     */
    function firedRuleText(alert, stop, price, position, quote, currency, t) {
      const kind = alertHit(price, alert, stop)
      if (kind === 'stop' && stop && isNum(stop.price)) return `${t('stop')} ${money(stop.price, currency || 'USD')}`
      if (kind === 'above') return `${t('above')} ${money(alert.above, currency || 'USD')}`
      if (kind === 'below') return `${t('below')} ${money(alert.below, currency || 'USD')}`
      if (lossHit(position, alert) === 'loss') return t('max loss {n}%', { n: alert.loss })
      const move = moveHit(quote, alert)
      if (move) return `${move === 'down' ? t('day move down') : t('day move up')} ${alert.move}%`
      return ''
    }
    /**
     * The most recent print on a symbol, and the session that produced it. After
     * the bell the regular price stops moving, so an alert armed for the next
     * session would sit silent all evening; the pre/post print is the latest
     * trade and it is already on the quote, so it is what an alert watches.
     */
    function latestPrint(quote) {
      if (!quote || typeof quote !== 'object') return null
      const ext = quote.extended
      if (ext && isNum(ext.price) && (ext.session === 'pre' || ext.session === 'post')) {
        return { price: ext.price, session: ext.session }
      }
      return isNum(quote.price) ? { price: quote.price, session: 'regular' } : null
    }

    // 1.3: the armed plan belongs to the symbol, not to the draft. The sizing
    // card keeps one shared draft across every page — that is right for a set of
    // inputs, and wrong for an alarm, which would then follow the plan typed on
    // one name onto every other name in the list. So this lives in its own
    // per-symbol store, keyed exactly like the watchlist and the alerts are.
    const STOPS_KEY = 'tm-stops'
    function readStops() {
      try {
        const raw = window.localStorage.getItem(STOPS_KEY)
        const map = raw ? JSON.parse(raw) : null
        return map && typeof map === 'object' && !Array.isArray(map) ? map : {}
      } catch (_) {
        return {}
      }
    }
    function writeStops(map) {
      try {
        window.localStorage.setItem(STOPS_KEY, JSON.stringify(map))
      } catch (_) {
        /* storage denied: the armed stop still holds until the panel is reloaded */
      }
    }
    /** The plan one symbol has armed, or null. A price is required to arm it. */
    function stopOf(map, record) {
      if (!map || !record) return null
      const entry = map[trackKey(record)]
      if (!entry || typeof entry !== 'object') return null
      const price = boundOf(entry.price)
      // Arming is the whole state: a stored number that was never armed is a
      // leftover from an earlier draft, and a leftover must not fire.
      return price === null || !entry.armed ? null : { price, armed: true }
    }

    /** How many sessions the detail header sparkline covers. */
    const SPARK_SESSIONS = 20

    /**
     * Point list for the header sparkline: the last N closes squashed into a
     * small viewBox. A flat series still gets a line through the middle, so the
     * header never reserves width for nothing; under two closes returns null.
     */
    function sparkPoints(candles, width = 88, height = 26, span = SPARK_SESSIONS) {
      const closes = (Array.isArray(candles) ? candles : [])
        .map((c) => (c && isNum(c.close) ? c.close : null))
        .filter((v) => v !== null)
        .slice(-span)
      if (closes.length < 2) return null
      const min = Math.min(...closes)
      const max = Math.max(...closes)
      const pad = 2
      const inner = height - pad * 2
      const stepX = width / (closes.length - 1)
      const points = closes
        .map((v, i) => {
          const x = +(i * stepX).toFixed(2)
          const y = max === min ? height / 2 : +(pad + inner - ((v - min) / (max - min)) * inner).toFixed(2)
          return `${x},${y}`
        })
        .join(' ')
      return { points, up: closes[closes.length - 1] >= closes[0], from: closes[0], to: closes[closes.length - 1] }
    }

    /**
     * The detail page as plain text, for a note or a chat. Lines are left out
     * rather than filled with dashes: a number the panel does not have is
     * simply absent, and "—" reads like something that was checked.
     */
    function digestLines(input, t) {
      const src = input && typeof input === 'object' ? input : {}
      const out = []
      const head = [src.symbol, src.name].filter(Boolean).join(' · ')
      if (head) out.push(head)
      // A yield copies as "4.86%", not "$4.86": the unit belongs to the level,
      // not to a currency the index does not trade in.
      const priceText = isNum(src.price)
        ? src.unit
          ? plain(src.price, 2) + String(src.unit)
          : money(src.price, src.currency)
        : null
      if (priceText) {
        const move = [
          isNum(src.change) ? signed(src.change, 2) : null,
          isNum(src.changePct) ? percent(src.changePct) : null,
        ]
          .filter(Boolean)
          .join(' ')
        out.push(move ? `${priceText}  ${move}` : priceText)
      }
      const ext = src.ext
      if (ext && isNum(ext.price) && (ext.session === 'pre' || ext.session === 'post')) {
        out.push(
          `${sessionLabel(ext.session, t)} ${money(ext.price, src.currency)}${isNum(ext.changePct) ? ` · ${percent(ext.changePct)}` : ''}`,
        )
      }
      const pos = src.position
      if (pos && isNum(pos.value)) {
        out.push(
          `${t('Position')} ${pos.shares} @ ${money(pos.cost, pos.currency)} · ${t('Value')} ${money(pos.value, pos.currency)}${isNum(pos.pnl) ? ` · ${t('Open P&L')} ${signed(pos.pnl, 2)}${isNum(pos.pct) ? ` (${percent(pos.pct)})` : ''}` : ''}`,
        )
      }
      if (isNum(src.exDividendDate)) out.push(`${t('Ex-dividend')} ${dateOfUtc(src.exDividendDate)}`)
      return out
    }

    /**
     * The whole brief as plain text, in the order it is read on screen. The
     * suggestion copy next to the list keeps the checklist alone; this one is
     * for pasting a complete picture — board, prints, ideas, and the local
     * cost-basis lines — into a note or a message.
     */
    /**
     * A suggestion that opens with a ticker can show, on hover, the same facts
     * the brief was read against — no new request, no model knowledge beyond
     * what the panel already has. Empty when the line has no lead symbol or
     * the brief carried no digest (older responses, thin fixtures).
     * @param {string} line one suggestion line
     * @param {any[]} [stocks] the meta.stocks digest from the brief response
     * @param {(text: string, vars?: object) => string} [t] translator
     */
    function suggestionWhy(line, stocks, t) {
      if (typeof line !== 'string' || !Array.isArray(stocks)) return ''
      const lead = /^([A-Z][A-Z0-9.\-]{0,6})\b/.exec(line)
      if (!lead) return ''
      const entry = stocks.find((s) => s && String(s.symbol).toUpperCase() === lead[1])
      if (!entry || !isNum(entry.price)) return ''
      const tr = typeof t === 'function' ? t : makeT('en')
      const parts = []
      if (isNum(entry.changePct)) parts.push(signed(entry.changePct, 1) + '%')
      const tech = technicalDigest(entry, entry.price, tr)
      if (tech) parts.push(tech)
      if (isNum(entry.earningsInDays)) parts.push(tr('earnings in {n}d', { n: plain(entry.earningsInDays, 0) }))
      return parts.join(' · ')
    }

    /**
     * A book of twenty positions turns the brief's tail into a wall of text and
     * pushes the suggestions it was meant to support off the screen. Five is
     * the point where the list still reads as a summary; the rest is counted,
     * never silently dropped, and the full set stays in the CSV export.
     */
    const POSITION_LINES_MAX = 5

    function capPositions(positions, cap = POSITION_LINES_MAX) {
      const list = Array.isArray(positions) ? positions : []
      const limit = cap > 0 ? cap : POSITION_LINES_MAX
      return { shown: list.slice(0, limit), hidden: Math.max(0, list.length - limit) }
    }

    function briefLines(brief, positions, t, lang) {
      if (!brief || typeof brief !== 'object') return []
      const out = []
      const stamp = brief.generatedAt && briefWhen(brief.generatedAt)
      out.push(stamp ? `${t('AI Watchlist Brief')} · ${t('Generated {time}', { time: stamp })}` : t('AI Watchlist Brief'))
      if (brief.headline) out.push(String(brief.headline))

      const counts = []
      if (Number.isFinite(brief.stocksTracked)) counts.push(`${t('Stocks tracked')} ${brief.stocksTracked}`)
      if (Number.isFinite(brief.upCount)) counts.push(`${t('Up')} ${brief.upCount}`)
      if (Number.isFinite(brief.downCount)) counts.push(`${t('Down')} ${brief.downCount}`)
      if (counts.length) out.push(counts.join(' · '))

      const movers = []
      if (brief.strongestMover) movers.push(`${t('Strongest mover')}: ${brief.strongestMover}`)
      if (brief.largestDecline) movers.push(`${t('Largest decline')}: ${brief.largestDecline}`)
      if (movers.length) out.push(movers.join('　·　'))

      if (Array.isArray(brief.unusualVolume) && brief.unusualVolume.length) {
        out.push(`${t('Unusual volume')}:`)
        for (const line of brief.unusualVolume) out.push(`- ${line}`)
      }
      if (Array.isArray(brief.keyObservations) && brief.keyObservations.length) {
        out.push(`${t('Key observations')}:`)
        for (const line of brief.keyObservations) out.push(`- ${line}`)
      }
      if (Array.isArray(brief.suggestions) && brief.suggestions.length) {
        out.push(`${t('Action ideas')}:`)
        brief.suggestions.forEach((line, i) => out.push(`${i + 1}. ${line}`))
      }
      // The cost-basis lines are computed on this device and read as one more
      // section: a reader of the paste cannot tell them apart from the model's
      // text otherwise.
      if (Array.isArray(positions) && positions.length) {
        out.push(`${t('Your positions (local)')}:`)
        const capped = capPositions(positions)
        for (const line of capped.shown) out.push(`- ${line}`)
        if (capped.hidden) out.push(`- ${t('{n} more positions', { n: capped.hidden })}`)
      }
      return out
    }

    /**
     * How many days until the next earnings date loaded for this row, or null
     * when the calendar window does not reach it. The sort uses this so a row
     * with a print next week can float above rows that have nothing coming.
     */
    function eventDaysOf(row, earnings) {
      if (!row || !earnings) return null
      const entry = eventIndex(earnings)[String(row.symbol).toUpperCase()]
      if (!entry || !entry.date) return null
      const days = daysBetween(entry.date, earnings.today || entry.date)
      return Number.isFinite(days) ? days : null
    }

    /** How far an extended-hours print must move to earn a line on the board. */
    const AFTER_HOURS_BOARD_PCT = 1

    /** Breadth and the biggest single move across the loaded rows. */
    function marketPulse(rows) {
      const list = Array.isArray(rows) ? rows : []
      let up = 0
      let down = 0
      let flat = 0
      let lead = null
      let seen = 0
      for (const row of list) {
        const pct = row && row.quote && row.quote.changePct
        if (!isNum(pct)) continue
        seen += 1
        if (pct > 0) up += 1
        else if (pct < 0) down += 1
        else flat += 1
        if (pct !== 0 && (!lead || Math.abs(pct) > Math.abs(lead.changePct))) {
          lead = { symbol: row.symbol, market: row.market || null, changePct: pct }
        }
      }
      return { total: list.length, counted: seen, up, down, flat, lead }
    }

    /**
     * Equal-weighted watchlist against the broad tape. The board figure is a
     * plain average of the rows' day change — no market-cap weighting, because
     * the watchlist is the reader's own list, not an index. The gap is
     * arithmetic, not a verdict: eight names against five hundred is a
     * different risk profile, so the line reads "gap" and never "beating".
     */
    function boardVsIndex(rows, items, indexSymbol = '^GSPC', held) {
      const list = Array.isArray(rows) ? rows : []
      const source = held instanceof Set ? held : Array.isArray(held) ? held : []
      const owned = new Set([...source].map((sym) => String(sym || '').toUpperCase()))
      let sum = 0
      let n = 0
      let heldSum = 0
      let heldN = 0
      for (const row of list) {
        const pct = row && row.quote && row.quote.changePct
        if (!isNum(pct)) continue
        sum += pct
        n += 1
        // The list is the reader's own selection; the second average is the
        // part of it they actually own. The gap between the two says whether
        // the money sits in the better half, without claiming to know what the
        // better half is.
        if (owned.has(String(row.symbol || '').toUpperCase())) {
          heldSum += pct
          heldN += 1
        }
      }
      const pick = (Array.isArray(items) ? items : []).find((item) => {
        const pct = item && item.quote && item.quote.changePct
        return item && item.symbol === indexSymbol && isNum(pct)
      })
      if (!n || !pick) return null
      const board = sum / n
      const indexPct = pick.quote.changePct
      const heldBoard = heldN ? heldSum / heldN : null
      return {
        board,
        n,
        heldBoard,
        heldN,
        indexPct,
        indexSymbol,
        indexName: pick.nameZh || pick.name || indexSymbol,
        gap: board - indexPct,
        heldGap: heldBoard == null ? null : heldBoard - indexPct,
      }
    }

    /** Rows whose pre/post print moved at least `minPct`, steepest first. */
    function afterHoursMovers(rows, minPct = AFTER_HOURS_BOARD_PCT) {
      const out = []
      for (const row of rows || []) {
        const ext = row && row.quote && row.quote.extended
        if (!ext || (ext.session !== 'pre' && ext.session !== 'post')) continue
        if (!isNum(ext.changePct) || !isNum(ext.price) || ext.price <= 0) continue
        if (Math.abs(ext.changePct) < minPct) continue
        out.push({ row, session: ext.session, price: ext.price, changePct: ext.changePct, at: ext.at || null })
      }
      return out.sort((a, b) => Math.abs(b.changePct) - Math.abs(a.changePct))
    }

    // One module-level cell plus a listener set: arming an alert on the detail
    // page marks the row and the banner without a reload, and two tabs converge
    // on whatever storage last wrote.
    let alertCache = null
    const alertListeners = new Set()
    function useAlerts() {
      const [alerts, setAlerts] = useState(() => {
        if (!alertCache) alertCache = readAlerts()
        return alertCache
      })
      useEffect(() => {
        const fn = (next) => setAlerts(next)
        alertListeners.add(fn)
        const fresh = readAlerts()
        if (JSON.stringify(fresh) !== JSON.stringify(alertCache)) {
          alertCache = fresh
          setAlerts(fresh)
        }
        return () => {
          alertListeners.delete(fn)
        }
      }, [])
      const update = useCallback((record, patch) => {
        const key = trackKey(record)
        const previous = (alertCache && alertCache[key]) || {}
        const merged = {
          above: patch && 'above' in patch ? boundOf(patch.above) : boundOf(previous.above),
          below: patch && 'below' in patch ? boundOf(patch.below) : boundOf(previous.below),
          loss: patch && 'loss' in patch ? boundOf(patch.loss) : boundOf(previous.loss),
          move: patch && 'move' in patch ? boundOf(patch.move) : boundOf(previous.move),
        }
        const next = Object.assign({}, alertCache || {})
        if (merged.above === null && merged.below === null && merged.loss === null && merged.move === null) delete next[key]
        else next[key] = merged
        alertCache = next
        writeAlerts(next)
        // A new bound is a new question: the old acknowledgement was an answer
        // about a different line and must not silence the fresh one.
        forgetAck(key)
        for (const fn of alertListeners) fn(next)
      }, [])
      return [alerts, update]
    }

    // Same shape as useAlerts: one module-level cell so arming a plan on the
    // detail page marks its row and the banner without a reload. `price` null is
    // a disarm — the entry goes away rather than sitting there unarmed, because a
    // store full of disarmed plans is indistinguishable from a broken one.
    let stopCache = null
    const stopListeners = new Set()
    function useStops() {
      const [stops, setStops] = useState(() => {
        if (!stopCache) stopCache = readStops()
        return stopCache
      })
      useEffect(() => {
        const fn = (next) => setStops(next)
        stopListeners.add(fn)
        const fresh = readStops()
        if (JSON.stringify(fresh) !== JSON.stringify(stopCache)) {
          stopCache = fresh
          setStops(fresh)
        }
        return () => {
          stopListeners.delete(fn)
        }
      }, [])
      const update = useCallback((record, price) => {
        const key = trackKey(record)
        const next = Object.assign({}, stopCache || {})
        const bound = boundOf(price)
        if (bound === null) delete next[key]
        else next[key] = { price: bound, armed: true }
        stopCache = next
        writeStops(next)
        // Arming or clearing a plan is a new question about that symbol; the
        // old acknowledgement answered an earlier version of it.
        forgetAck(key)
        for (const fn of stopListeners) fn(next)
      }, [])
      return [stops, update]
    }

    // 1.2: dismissing an alert has to mean something across reloads, or the same
    // banner returns every time the panel is opened and people stop reading it.
    // An acknowledgement remembers the print that was dismissed; the alert stays
    // quiet until the price moves a full point further in the same direction, so
    // "it is still over the line" is not news while "it kept going" is.
    const ACKS_KEY = 'tm-alert-acks'
    const ACK_MARGIN_PCT = 1
    function readAcks() {
      try {
        const raw = window.localStorage.getItem(ACKS_KEY)
        const map = raw ? JSON.parse(raw) : null
        return map && typeof map === 'object' && !Array.isArray(map) ? map : {}
      } catch (_) {
        return {}
      }
    }
    function writeAcks(map) {
      try {
        window.localStorage.setItem(ACKS_KEY, JSON.stringify(map))
      } catch (_) {
        /* storage denied: the acknowledgement still holds for this page */
      }
    }
    /** The acknowledged levels one row carries, or null when it says nothing. */
    function ackOf(map, record) {
      if (!map || !record) return null
      const entry = map[trackKey(record)]
      if (!entry || typeof entry !== 'object') return null
      const above = boundOf(entry.above)
      const below = boundOf(entry.below)
      const loss = boundOf(entry.loss)
      const move = boundOf(entry.move)
      // An armed plan is dismissed by the same rule as a lower bound: it stays
      // quiet until the price moves another point further past the level.
      const stop = boundOf(entry.stop)
      return above === null && below === null && loss === null && move === null && stop === null
        ? null
        : { above, below, loss, move, stop }
    }
    /**
     * Whether a crossed bound has already been seen at this level. `level` is the
     * price for a price bound and the absolute drawdown for a loss bound, so the
     * same margin reads as "another point" either way.
     */
    function alertSnoozed(hit, level, ack, margin = ACK_MARGIN_PCT) {
      if (!hit || !isNum(level) || !ack) return false
      const mark = ack[hit]
      if (!isNum(mark)) return false
      if (hit === 'above') return level < mark * (1 + margin / 100)
      // A plan and a lower bound are both "the price came down to this level",
      // so they are dismissed by the same rule.
      if (hit === 'below' || hit === 'stop') return level > mark * (1 - margin / 100)
      return level < mark + margin
    }
    /** The number a given hit is compared at: a price, or a drawdown in points. */
    function alertLevel(hit, latest, position, quote) {
      if (hit === 'loss') return position && isNum(position.pct) ? Math.abs(position.pct) : null
      if (hit === 'up' || hit === 'down') return quote && isNum(quote.changePct) ? Math.abs(quote.changePct) : null
      return latest && isNum(latest.price) ? latest.price : null
    }

    let ackCache = null
    const ackListeners = new Set()
    function forgetAck(key) {
      if (!ackCache || !ackCache[key]) return
      const next = Object.assign({}, ackCache)
      delete next[key]
      ackCache = next
      writeAcks(next)
      for (const fn of ackListeners) fn(next)
    }
    function useAcks() {
      const [acks, setAcks] = useState(() => {
        if (!ackCache) ackCache = readAcks()
        return ackCache
      })
      useEffect(() => {
        const fn = (next) => setAcks(next)
        ackListeners.add(fn)
        const fresh = readAcks()
        if (JSON.stringify(fresh) !== JSON.stringify(ackCache)) {
          ackCache = fresh
          setAcks(fresh)
        }
        return () => {
          ackListeners.delete(fn)
        }
      }, [])
      const mark = useCallback((record, hit, level) => {
        if (!hit || !isNum(level)) return
        const key = trackKey(record)
        const previous = (ackCache && ackCache[key]) || {}
        const next = Object.assign({}, ackCache || {})
        next[key] = Object.assign({}, previous, { [hit]: level })
        ackCache = next
        writeAcks(next)
        for (const fn of ackListeners) fn(next)
      }, [])
      const markAll = useCallback((entries) => {
        const next = Object.assign({}, ackCache || {})
        for (const entry of entries) {
          if (!entry || !entry.hit || !isNum(entry.level)) continue
          const key = trackKey(entry.record)
          next[key] = Object.assign({}, next[key] || {}, { [entry.hit]: entry.level })
        }
        ackCache = next
        writeAcks(next)
        for (const fn of ackListeners) fn(next)
      }, [])
      return [acks, mark, markAll]
    }

    // A log of what actually fired. The banner is transient and the
    // notification only helps if the browser allows it, so a user who was away
    // has no way to answer "did anything trigger while I was out". Written from
    // the same hit pass the banner already runs — no second scan, no request,
    // and it never leaves this device.
    const ALERT_LOG_KEY = 'tm-alert-log'
    const ALERT_LOG_MAX = 30
    const ALERT_LOG_GAP_MS = 5 * 60 * 1000
    function readAlertLog() {
      try {
        const raw = window.localStorage.getItem(ALERT_LOG_KEY)
        const list = raw ? JSON.parse(raw) : null
        return Array.isArray(list) ? list.filter((item) => item && typeof item.key === 'string' && item.hit) : []
      } catch (_) {
        return []
      }
    }
    function writeAlertLog(list) {
      try {
        window.localStorage.setItem(ALERT_LOG_KEY, JSON.stringify(list))
      } catch (_) {
        /* storage denied: the log lives for this page only */
      }
    }
    /**
     * Newest first, capped, and quiet about a repeat: the same alert firing
     * again a few seconds later is the same event, not a second one.
     */
    function appendAlerts(list, entries, now = Date.now()) {
      const next = Array.isArray(list) ? list.slice() : []
      for (const entry of entries || []) {
        if (!entry || !entry.key || !entry.hit) continue
        const head = next[0]
        if (head && head.key === entry.key && head.hit === entry.hit && now - head.at < ALERT_LOG_GAP_MS) continue
        next.unshift({
          key: entry.key,
          symbol: entry.symbol || entry.key.split(':').pop(),
          hit: entry.hit,
          level: isNum(entry.level) ? entry.level : null,
          rule: isNum(entry.rule) ? entry.rule : null,
          pct: isNum(entry.pct) ? entry.pct : null,
          currency: entry.currency || 'USD',
          type: entry.type || null,
          when: entry.when || null,
          at: now,
        })
      }
      return next.slice(0, ALERT_LOG_MAX)
    }
    // The log keeps thirty entries, which can span days; "what fired today" is the
    // question people actually ask, so the same list is filterable by local day.
    function alertLogToday(entries, now = Date.now()) {
      if (!Array.isArray(entries) || !entries.length) return []
      const start = new Date(now)
      start.setHours(0, 0, 0, 0)
      const floor = start.getTime()
      return entries.filter((entry) => isNum(entry.at) && entry.at >= floor && entry.at <= now)
    }

    /** Collapsed group labels survive a reload; a bad value is not fatal. */
    const GROUPS_KEY = 'tm-groups-collapsed'
    function readCollapsedGroups() {
      try {
        const raw = window.localStorage.getItem(GROUPS_KEY)
        const list = raw ? JSON.parse(raw) : []
        return Array.isArray(list) ? list.filter((label) => typeof label === 'string') : []
      } catch (error) {
        return []
      }
    }
    function writeCollapsedGroups(labels) {
      try {
        window.localStorage.setItem(GROUPS_KEY, JSON.stringify(labels))
      } catch (error) {
        /* private mode: the fold still works for this page */
      }
    }
    /** Add or remove one label, leaving the rest in place. */
    function toggleInList(list, value) {
      const next = new Set(Array.isArray(list) ? list : [])
      if (next.has(value)) next.delete(value)
      else next.add(value)
      return Array.from(next)
    }

    /** The history as plain text, one line per entry, newest first. */
    function alertLogText(entries, t) {
      if (!Array.isArray(entries)) return [];
      return entries
        .filter((entry) => entry && typeof entry.symbol === 'string')
        .map((entry) => {
          const reason = alertLogReason(entry, t);
          const when = isNum(entry.at) ? clockOf(entry.at) : '';
          return [when, entry.symbol, reason].filter((part) => part !== '').join(' \u00b7 ');
        });
    }

    /**
     * The bound that fired, not the price that tripped it. The log used to store
     * only the price, so a row read 「高于 $299.23」 for a rule of 260 — the reader
     * was told a threshold that was never set.
     */
    function armedLevelOf(armed, crossed) {
      if (!armed || typeof armed !== 'object') return null
      if (crossed === 'above') return isNum(armed.above) ? armed.above : null
      if (crossed === 'below') return isNum(armed.below) ? armed.below : null
      if (crossed === 'stop') return isNum(armed.stop) ? armed.stop : null
      return null
    }

    function alertLogReason(entry, t) {
      if (!entry) return ''
      // A calendar entry has no price to quote: the useful fact is which kind
      // of event it is and how soon, and both are rebuilt from stored codes at
      // render time so switching language rewrites the whole history.
      if (entry.hit === 'event') {
        const kind = t(EVENT_TYPE_CHIP[entry.type] || 'Event')
        return `${kind} \u00b7 ${t(entry.when === 'today' ? 'today' : 'tomorrow')}`
      }
      if (entry.hit === 'above' || entry.hit === 'below') {
        if (isNum(entry.rule)) {
          const seen = isNum(entry.level) ? ` \u00b7 ${t('now {price}', { price: money(entry.level, entry.currency) })}` : ''
          return `${t(entry.hit)} ${money(entry.rule, entry.currency)}${seen}`
        }
        // An entry written before the bound was stored cannot claim a threshold:
        // it says which way the price moved and nothing more.
        if (!isNum(entry.level)) return t(entry.hit)
        return `${t(entry.hit === 'above' ? 'crossed above' : 'crossed below')} ${money(entry.level, entry.currency)}`
      }
      if (entry.hit === 'stop') {
        if (isNum(entry.rule)) {
          const seen = isNum(entry.level) ? ` \u00b7 ${t('now {price}', { price: money(entry.level, entry.currency) })}` : ''
          return `${t('reached the armed stop')} ${money(entry.rule, entry.currency)}${seen}`
        }
        return isNum(entry.level) ? `${t('reached the armed stop')} ${money(entry.level, entry.currency)}` : t('reached the armed stop')
      }
      if (entry.hit === 'loss') return t('down {pct} from your cost', { pct: percent(entry.pct) })
      return t('{pct} today', { pct: percent(entry.pct) })
    }
    let alertLogCache = null
    const alertLogListeners = new Set()
    function useAlertLog() {
      const [entries, setEntries] = useState(() => {
        if (!alertLogCache) alertLogCache = readAlertLog()
        return alertLogCache
      })
      useEffect(() => {
        const fn = (next) => setEntries(next)
        alertLogListeners.add(fn)
        const fresh = readAlertLog()
        if (JSON.stringify(fresh) !== JSON.stringify(alertLogCache)) {
          alertLogCache = fresh
          setEntries(fresh)
        }
        return () => {
          alertLogListeners.delete(fn)
        }
      }, [])
      const record = useCallback((items) => {
        const next = appendAlerts(alertLogCache || [], items)
        alertLogCache = next
        writeAlertLog(next)
        for (const fn of alertLogListeners) fn(next)
      }, [])
      const clear = useCallback(() => {
        alertLogCache = []
        writeAlertLog([])
        for (const fn of alertLogListeners) fn([])
      }, [])
      return [entries, record, clear]
    }

    // 1.2: a cost basis is the same kind of local note-to-self as an alert —
    // nothing leaves the panel, every row already carries a live quote, so the
    // position value and the open P&L cost no request. Keys stay market-qualified,
    // so a coin and a ticker sharing a symbol never share a position.
    const COSTS_KEY = 'tm-costs'
    function readCosts() {
      try {
        const raw = window.localStorage.getItem(COSTS_KEY)
        const map = raw ? JSON.parse(raw) : null
        return map && typeof map === 'object' && !Array.isArray(map) ? map : {}
      } catch (_) {
        return {}
      }
    }
    function writeCosts(map) {
      try {
        window.localStorage.setItem(COSTS_KEY, JSON.stringify(map))
      } catch (_) {
        /* storage denied: the basis still holds until the panel is reloaded */
      }
    }
    // A sale is the one moment open P&L becomes real, and the panel had nowhere
    // to put it: lowering the share count silently erased the money from every
    // number on the page. The ledger is local, one entry per sale, so the
    // realized figure can be traced back to the trade that produced it.
    const REALIZED_KEY = 'tm-realized'
    const REALIZED_MAX = 200
    function readRealized() {
      try {
        const raw = window.localStorage.getItem(REALIZED_KEY)
        const list = raw ? JSON.parse(raw) : null
        return Array.isArray(list)
          ? list.filter((entry) => entry && typeof entry === 'object' && isNum(entry.pnl) && isNum(entry.shares))
          : []
      } catch (_) {
        return []
      }
    }
    function writeRealized(list) {
      try {
        window.localStorage.setItem(REALIZED_KEY, JSON.stringify((list || []).slice(0, REALIZED_MAX)))
      } catch (_) {
        /* storage denied: the ledger still holds until the panel is reloaded */
      }
    }
    /**
     * One sale, priced against the average cost it came out of. Selling never
     * moves the average, so what stays behind keeps its basis and the ledger
     * carries the difference. `cost: null` means the last share left and the
     * caller should drop the entry rather than keep a position of zero shares.
     */
    function sellPosition(cost, sharesSold, price, at = Date.now()) {
      if (!cost || !isNum(cost.price) || !isNum(cost.shares)) return null
      const wanted = boundOf(sharesSold)
      const exit = boundOf(price)
      if (wanted === null || exit === null) return null
      const shares = Math.round(Math.min(wanted, cost.shares) * 1e6) / 1e6
      if (!(shares > 0)) return null
      const remaining = Math.round((cost.shares - shares) * 1e6) / 1e6
      return {
        cost: remaining > 0 ? { price: cost.price, shares: remaining } : null,
        entry: {
          shares,
          price: exit,
          avg: cost.price,
          pnl: Math.round((exit - cost.price) * shares * 100) / 100,
          at,
        },
      }
    }
    /** Realized cash for one book; the count is what makes "3 笔" honest. */
    /**
     * One row per calendar month that recorded a sale, newest first.
     *
     * The totals line answers "how much have I made"; this answers "when",
     * which is the question the reader asks after the first few sales. Months
     * are the reader's own calendar (a sale at 23:50 on the 31st belongs to
     * that month, not to UTC's next one).
     */
    /**
     * The ledger as a spreadsheet row per sale. Same escaping rule as the alert
     * log: only quote a cell that carries a comma, a quote or a newline, so a
     * plain file stays readable in a text editor as well as in a sheet.
     */
    function realizedCsv(list) {
      const rows = Array.isArray(list) ? list : []
      const cell = (value) => {
        const text = value === null || value === undefined ? '' : String(value)
        return /[" ,\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text
      }
      const lines = ['Sold at,Symbol,Market,Currency,Shares,Price,Average,Realized']
      for (const entry of rows) {
        if (!entry || !isNum(entry.pnl)) continue
        lines.push(
          [
            isNum(entry.at) && entry.at > 0 ? new Date(entry.at).toISOString() : '',
            entry.symbol || '',
            entry.market || '',
            entry.currency || '',
            isNum(entry.shares) ? entry.shares : '',
            isNum(entry.price) ? entry.price : '',
            isNum(entry.avg) ? entry.avg : '',
            entry.pnl,
          ]
            .map(cell)
            .join(','),
        )
      }
      return lines.join('\r\n')
    }

    function realizedMonths(list) {
      const buckets = new Map()
      for (const entry of Array.isArray(list) ? list : []) {
        if (!entry || !isNum(entry.pnl)) continue
        // A row without a real timestamp has no month — `Number(undefined) || 0`
        // would quietly file it under 1970, which is worse than dropping it.
        // A row without a real timestamp has no month — `Number(undefined) || 0`
        // would quietly file it under 1970, which is worse than dropping it.
        const at = Number(entry.at)
        if (!Number.isFinite(at) || at <= 0) continue
        const date = new Date(at)
        const month = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
        const bucket = buckets.get(month) || { month, total: 0, count: 0 }
        bucket.total += entry.pnl
        bucket.count += 1
        buckets.set(month, bucket)
      }
      return [...buckets.values()]
        .sort((a, b) => (a.month < b.month ? 1 : a.month > b.month ? -1 : 0))
        .map((row) => ({ month: row.month, total: Math.round(row.total * 100) / 100, count: row.count }))
    }

    /** `2026-12` as the reader's own label: 2026 年 12 月, or 12/2026. */
    function monthHeading(month, lang) {
      const parts = String(month || '').split('-')
      const year = Number(parts[0])
      const mon = Number(parts[1])
      if (!Number.isFinite(year) || !Number.isFinite(mon)) return String(month || '')
      return lang === 'zh' ? `${year} 年 ${mon} 月` : `${String(mon).padStart(2, '0')}/${year}`
    }
    function realizedTotals(list, currency) {
      const want = String(currency || 'USD')
      let pnl = 0
      let count = 0
      for (const entry of list || []) {
        if (!entry || !isNum(entry.pnl)) continue
        if (String(entry.currency || 'USD') !== want) continue
        pnl += entry.pnl
        count += 1
      }
      return { pnl: Math.round(pnl * 100) / 100, count }
    }
    /**
     * Price paid and share count together, or nothing. Half a position is no
     * position: showing a value off a guessed share count would be worse than
     * showing none.
     */
    /**
     * Prefill the row's two cost fields from an existing entry. Strings, because
     * they are inputs: an unrecorded position means two empty boxes, not a `null`
     * the reader would have to delete before typing.
     */
    function costDraftOf(cost) {
      const filled = Boolean(cost) && isNum(cost.price) && isNum(cost.shares)
      return { price: filled ? String(cost.price) : '', shares: filled ? String(cost.shares) : '' }
    }
    /**
     * The lazy default for a sale: everything, at the price on the screen. A
     * reader who is closing a position should be able to open the editor and
     * press one button, and someone trimming a few shares only edits one box.
     */
    function sellDraftOf(cost, quote) {
      return {
        shares: cost && isNum(cost.shares) ? String(cost.shares) : '',
        price: isNum(quote && quote.price) ? String(quote.price) : '',
      }
    }

    /**
     * Prefill the row's four alert fields from an armed watch. Strings for the
     * same reason as the cost fields: an unarmed row means four empty boxes, not
     * four `null`s the reader would have to clear before typing.
     */
    function alertDraftOf(alert) {
      const pick = (value) => (isNum(value) ? String(value) : '')
      return {
        above: pick(alert && alert.above),
        below: pick(alert && alert.below),
        loss: pick(alert && alert.loss),
        move: pick(alert && alert.move),
        // The armed plan travels with the draft so opening the editor never shows
        // an empty form for a row whose chip already displays a level.
        stop: pick(alert && alert.stop),
      }
    }

    function costOf(map, record) {
      if (!map || !record) return null
      const entry = map[trackKey(record)]
      if (!entry || typeof entry !== 'object') return null
      const price = boundOf(entry.price)
      const shares = boundOf(entry.shares)
      return price === null || shares === null ? null : { price, shares }
    }

    // ------------------------------------------------------------------ 定投
    // A recurring buy is the one decision already made: which fund, how much,
    // which day. The panel's job is to say where this month stands and to record
    // the fill in one click, so the cost basis stays true without anyone
    // recomputing an average by hand. Everything lives in localStorage next to
    // the alerts and the cost basis; nothing here is sent anywhere.
    const DCA_KEY = 'tm-dca'
    /** Days are clamped to 28 so "on the 30th" never silently skips February. */
    function dcaDayOf(value) {
      const n = Math.round(Number(value))
      if (!Number.isFinite(n)) return 1
      return Math.min(28, Math.max(1, n))
    }
    function monthKeyOf(date) {
      const d = date instanceof Date ? date : new Date(date)
      if (!Number.isFinite(d.getTime())) return ''
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
    }
    function dcaDueOf(day, now) {
      const base = now instanceof Date ? now : new Date()
      return new Date(base.getFullYear(), base.getMonth(), dcaDayOf(day), 12, 0, 0, 0)
    }
    /**
     * How many monthly buys have quietly gone by without a record. The count
     * starts after the last logged month and stops at today, so a plan that has
     * never been logged counts only the month currently due — inventing history
     * for a plan added yesterday would be worse than saying nothing. Two years
     * is the cap: the number is a nudge, not an audit.
     */
    function dcaMissed(plan, now) {
      const at = now instanceof Date ? now : new Date()
      if (!Number.isFinite(at.getTime())) return 0
      const current = monthKeyOf(at)
      if (!current) return 0
      const last = plan && typeof plan.lastMonth === 'string' ? plan.lastMonth : ''
      if (last === current) return 0
      const today = new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime()
      const settled = /^\d{4}-\d{2}$/.test(last)
        ? new Date(Number(last.slice(0, 4)), Number(last.slice(5, 7)) - 1, 1)
        : null
      let cursor = settled
        ? new Date(settled.getFullYear(), settled.getMonth() + 1, 1)
        : new Date(at.getFullYear(), at.getMonth(), 1)
      let count = 0
      for (let guard = 0; guard < 24; guard += 1) {
        const due = new Date(cursor.getFullYear(), cursor.getMonth(), dcaDayOf(plan && plan.day)).getTime()
        if (due > today) break
        count += 1
        cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1)
      }
      return count
    }
    /**
     * Where this month's buy stands. `logged` outranks the calendar: a fill
     * recorded today must not keep shouting that the day is due, and a skipped
     * month is the same kind of settled fact (the reader decided, and the panel
     * stops asking).
     */
    function dcaState(plan, now) {
      const at = now instanceof Date ? now : new Date()
      const due = dcaDueOf(plan && plan.day, at)
      const month = monthKeyOf(at)
      const missed = dcaMissed(plan, at)
      if (plan && plan.lastMonth === month) return { kind: 'logged', days: 0, missed: 0, month, due: due.toISOString() }
      const midnight = (value) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime()
      const days = Math.round((midnight(due) - midnight(at)) / 86400000)
      const kind = days < 0 ? 'late' : days === 0 ? 'today' : days <= 7 ? 'soon' : 'later'
      return { kind, days, missed, month, due: due.toISOString() }
    }
    /**
     * Weighted average of the position and one new fill. Fractional shares are
     * kept to six decimals (the broker's own limit) and the average price to
     * four, so repeated buys cannot drift into a number that disagrees with the
     * broker statement by more than a cent.
     */
    /**
     * The period a 「记一笔」 press records. One press is one month: with three
     * months owed it records the oldest, so the backlog counts down 3 → 2 → 1
     * instead of a single click silently claiming all three were bought at
     * today's price.
     */
    function dcaOwedMonth(plan, at) {
      const now = at instanceof Date ? at : new Date(at)
      const current = monthKeyOf(now)
      const last = plan && typeof plan.lastMonth === 'string' && /^\d{4}-\d{2}$/.test(plan.lastMonth) ? plan.lastMonth : ''
      if (!last || last >= current) return current
      const [year, month] = last.split('-').map(Number)
      const index = year * 12 + (month - 1) + 1
      return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`
    }
    function dcaMerge(cost, addShares, addPrice) {
      const shares = boundOf(addShares)
      const price = boundOf(addPrice)
      if (shares === null || price === null) return cost || null
      const prevShares = cost && isNum(cost.shares) ? cost.shares : 0
      const prevPrice = cost && isNum(cost.price) ? cost.price : 0
      const total = prevShares + shares
      if (!(total > 0)) return null
      const round = (value, places) => Math.round(value * Math.pow(10, places)) / Math.pow(10, places)
      return { shares: round(total, 6), price: round((prevShares * prevPrice + shares * price) / total, 4) }
    }
    function readDca() {
      try {
        const raw = window.localStorage.getItem(DCA_KEY)
        const parsed = raw ? JSON.parse(raw) : null
        const plans = parsed && Array.isArray(parsed.plans) ? parsed.plans : []
        return plans
          .filter((plan) => plan && typeof plan.symbol === 'string' && plan.symbol.trim() && boundOf(plan.amount) !== null)
          .map((plan) => ({
            symbol: plan.symbol.trim().toUpperCase(),
            market: plan.market || 'US',
            amount: boundOf(plan.amount),
            day: dcaDayOf(plan.day),
            lastMonth: typeof plan.lastMonth === 'string' ? plan.lastMonth : '',
          }))
      } catch (_) {
        return []
      }
    }
    function writeDca(plans) {
      try {
        window.localStorage.setItem(DCA_KEY, JSON.stringify({ plans: plans || [] }))
      } catch (_) {
        /* storage denied: the plan still holds until the panel is reloaded */
      }
    }
    /**
     * Value, cost and open P&L for one row at the last regular price. Kept in
     * one place so the watchlist total and the detail read-out cannot disagree
     * about the same arithmetic.
     */
    /**
     * What the dividend actually pays on this position, not what the quote page
     * says per share. A 0.6% yield is background noise on a $300 position and a
     * real income line on a $30,000 one, and the reader can only see which by
     * multiplying — so the panel multiplies for them. Cost yield (income over
     * what was paid) is the number that ages well: it rises when the stock
     * falls, which is the opposite of the headline yield.
     */
    function dividendIncome(profile, held) {
      const rate = profile && isNum(profile.dividendRate) ? profile.dividendRate : null
      const shares = held && isNum(held.shares) ? held.shares : null
      if (rate === null || shares === null || rate <= 0 || shares <= 0) return null
      const annual = rate * shares
      return { annual, onCost: held.basis > 0 ? (annual / held.basis) * 100 : null, currency: held.currency || 'USD' }
    }

    function positionOf(quote, cost) {
      if (!cost || !quote || !isNum(quote.price)) return null
      const value = quote.price * cost.shares
      const basis = cost.price * cost.shares
      const pnl = value - basis
      return {
        shares: cost.shares,
        cost: cost.price,
        value,
        basis,
        pnl,
        pct: basis > 0 ? (pnl / basis) * 100 : null,
        // Today's move in cash, which is the number a holder actually feels —
        // open P&L describes the whole position, this describes the session.
        today: isNum(quote.change) ? quote.change * cost.shares : null,
        todayPct: isNum(quote.changePct) ? quote.changePct : null,
        currency: quote.currency || 'USD',
      }
    }
    /**
     * The card's summary line, one bucket per currency. Currencies are never
     * converted — a made-up rate would be a number nobody can audit — and a
     * bucket only reports today's move once at least one row has one.
     */
    const HISTORY_KEY = 'tm-portfolio-history'
    const HISTORY_MAX_DAYS = 120
    const HISTORY_WINDOW_DAYS = 30
    function readHistory() {
      try {
        const parsed = JSON.parse(localStorage.getItem(HISTORY_KEY) || 'null')
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
      } catch (err) {
        return {}
      }
    }
    function writeHistory(map) {
      try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(map))
      } catch (err) {
        // private mode: the series simply will not survive a reload
      }
    }
    // One point per local day, replaced as the day goes on: an intraday curve of
    // a value we only sample when the panel is open would be a lie about time.
    function recordHistory(map, currency, value, at = Date.now()) {
      const key = String(currency || 'USD')
      if (!isNum(value) || value <= 0) return map
      const day = new Date(at)
      day.setHours(0, 0, 0, 0)
      const stamp = day.getTime()
      const list = Array.isArray(map[key]) ? map[key].slice() : []
      const last = list.length ? list[list.length - 1] : null
      if (last && last.at === stamp) list[list.length - 1] = { at: stamp, value }
      else list.push({ at: stamp, value })
      while (list.length > HISTORY_MAX_DAYS) list.shift()
      return Object.assign({}, map, { [key]: list })
    }
    // The same series as a line: the number says how much, the line says how it
    // got there - a straight rise and a round trip back to flat read alike.
    function historyPoints(list, width = 56, height = 14, days = HISTORY_WINDOW_DAYS) {
      const trend = historyChange(list, days)
      if (!trend) return null
      const points = (Array.isArray(list) ? list : []).filter((point) => point && isNum(point.value) && point.value > 0 && isNum(point.at))
      const floor = points[points.length - 1].at - days * 86400000
      const windowed = points.filter((point) => point.at >= floor)
      if (windowed.length < 2) return null
      const values = windowed.map((point) => point.value)
      const max = Math.max(...values)
      const min = Math.min(...values)
      const span = max - min
      const stroke = windowed
        .map((point, index) => {
          const x = windowed.length === 1 ? 0 : (index / (windowed.length - 1)) * width
          const y = span === 0 ? height / 2 : height - ((point.value - min) / span) * height
          return `${Math.round(x * 10) / 10},${Math.round(y * 10) / 10}`
        })
        .join(' ')
      return { points: stroke, up: windowed[windowed.length - 1].value >= windowed[0].value, count: windowed.length }
    }

    function historyChange(list, days = HISTORY_WINDOW_DAYS) {
      if (!Array.isArray(list)) return null
      const points = list.filter((point) => point && isNum(point.value) && point.value > 0 && isNum(point.at))
      if (points.length < 2) return null
      const end = points[points.length - 1]
      const floor = end.at - days * 86400000
      const first = points.filter((point) => point.at >= floor)[0] || points[0]
      if (!first || first.value <= 0 || first.at === end.at) return null
      const change = end.value - first.value
      return { days, from: first.value, to: end.value, change, pct: (change / first.value) * 100 }
    }

    function portfolioTotals(rows, costs) {
      const byCurrency = new Map()
      for (const row of rows || []) {
        const position = positionOf(row.quote, costOf(costs, row))
        if (!position) continue
        const bucket = byCurrency.get(position.currency) || { currency: position.currency, value: 0, basis: 0, pnl: 0, today: 0, counted: 0, count: 0 }
        bucket.value += position.value
        bucket.basis += position.basis
        bucket.pnl += position.pnl
        bucket.count += 1
        if (isNum(position.today)) {
          bucket.today += position.today
          bucket.counted += 1
        }
        byCurrency.set(position.currency, bucket)
      }
      return [...byCurrency.values()]
    }
    /**
     * The book's move today as a percentage of yesterday's value. `today` is the
     * money the day added, so yesterday's value is today's value minus that; the
     * result is what the reader can compare with an index, which quotes percent.
     */
    function bookTodayPct(bucket) {
      if (!bucket || !isNum(bucket.today) || !isNum(bucket.value)) return null
      const base = bucket.value - bucket.today
      return base > 0 ? (bucket.today / base) * 100 : null
    }

    /**
     * The day in one line: how much money it made or lost, and which positions
     * did it. The totals line already carries the number; this one names the
     * cause, because "today -$240" invites a guess and "worst NVDA -$310" does
     * not. Only the currency with the largest book speaks — a second line in a
     * second currency would be two different questions.
     */
    // What moved since the panel was last opened. A price against yesterday's
    // close answers "how is it doing"; this answers "what changed while I was
    // away", which is the question a reader actually has on returning.
    const VISIT_KEY = 'tm-last-visit'
    const VISIT_MAX_ROWS = 120
    const VISIT_MIN_PCT = 0.5

    function readVisit() {
      try {
        const parsed = JSON.parse(window.localStorage.getItem(VISIT_KEY) || 'null')
        if (!parsed || !isNum(parsed.at) || !parsed.rows || typeof parsed.rows !== 'object') return null
        return parsed
      } catch (error) {
        return null
      }
    }

    function writeVisit(rows) {
      try {
        const map = {}
        let count = 0
        for (const row of rows || []) {
          if (count >= VISIT_MAX_ROWS) break
          const symbol = String((row && row.symbol) || '').toUpperCase()
          const price = row && row.quote && row.quote.price
          if (!symbol || !isNum(price) || price <= 0) continue
          map[symbol] = price
          count += 1
        }
        if (!count) return false
        window.localStorage.setItem(VISIT_KEY, JSON.stringify({ at: Date.now(), rows: map }))
        return true
      } catch (error) {
        return false
      }
    }

    function visitChanges(prev, rows, limit = 3) {
      if (!prev || !prev.rows) return []
      const out = []
      for (const row of rows || []) {
        const symbol = String((row && row.symbol) || '').toUpperCase()
        const before = prev.rows[symbol]
        const now = row && row.quote && row.quote.price
        if (!isNum(before) || before <= 0 || !isNum(now) || now <= 0) continue
        const pct = ((now - before) / before) * 100
        if (Math.abs(pct) < VISIT_MIN_PCT) continue
        out.push({ symbol, pct, price: now })
      }
      return out.sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct)).slice(0, limit)
    }

    function dayDrivers(rows, costs) {
      const byCurrency = new Map()
      for (const row of rows || []) {
        const position = positionOf(row.quote, costOf(costs, row))
        if (!position || !isNum(position.today)) continue
        const bucket = byCurrency.get(position.currency) || { currency: position.currency, value: 0, today: 0, rows: [] }
        bucket.value += position.value
        bucket.today += position.today
        bucket.rows.push({ symbol: String(row.symbol || '').toUpperCase(), today: position.today })
        byCurrency.set(position.currency, bucket)
      }
      const list = [...byCurrency.values()].filter((bucket) => bucket.value > 0)
      if (!list.length) return null
      const main = list.sort((a, b) => b.value - a.value)[0]
      const sorted = main.rows.slice().sort((a, b) => b.today - a.today)
      return {
        currency: main.currency,
        today: main.today,
        up: sorted.find((entry) => entry.today > 0) || null,
        down: sorted.slice().reverse().find((entry) => entry.today < 0) || null,
      }
    }
    /**
     * Each row's share of the portfolio's day in percentage points: a 9-share
     * position moving 1% is 0.3pp of a $15k book, and that number is what turns
     * 「今天 +175」 into 「because SOXX moved」. Yesterday's book is today's value
     * minus the day's cash move, so the share is in the same unit as the day.
     */
    function dayShares(rows, costs) {
      const shares = new Map()
      const byCurrency = new Map()
      for (const row of rows || []) {
        const position = positionOf(row.quote, costOf(costs, row))
        if (!position || !isNum(position.today) || !isNum(position.value)) continue
        const bucket = byCurrency.get(position.currency) || { value: 0, today: 0 }
        bucket.value += position.value
        bucket.today += position.today
        byCurrency.set(position.currency, bucket)
        const symbol = String(row.symbol || '').toUpperCase()
        shares.set(symbol, { currency: position.currency, today: position.today })
      }
      const out = new Map()
      for (const [symbol, entry] of shares) {
        const bucket = byCurrency.get(entry.currency)
        const base = bucket ? bucket.value - bucket.today : null
        if (!isNum(base) || base <= 0) continue
        out.set(symbol, { currency: entry.currency, pct: (entry.today / base) * 100 })
      }
      return out
    }
    /**
     * How much of the book one row is, in percent. Concentration is the risk a
     * reader cannot see from a price: eight names at 3% each behave nothing like
     * one at 25%, and the list is where the weights actually live.
     * Returns null when the row is not a position or the bucket is empty, so the
     * chip never prints a number it cannot back.
     */
    function positionWeight(position, totals) {
      if (!position || !Array.isArray(totals)) return null
      const bucket = totals.find((entry) => entry && entry.currency === position.currency)
      if (!bucket || !(bucket.value > 0)) return null
      const pct = (position.value / bucket.value) * 100
      return isNum(pct) && pct > 0 ? { pct, currency: position.currency } : null
    }

    /**
     * Open P&L as one number per row, for sorting only: `null` means "this row
     * is not a position", which the sort treats like a missing quote instead of
     * ranking it as a flat 0%.
     */
    function pnlPercent(quote, cost) {
      const position = positionOf(quote, cost)
      if (!position || !isNum(position.pct)) return null
      return position.pct
    }
    /**
     * Local, cost-basis reading of the watchlist for the brief.
     *
     * The brief itself is written server-side from quotes alone, so it cannot
     * see `tm-costs`; these lines are appended in the panel instead of shipping
     * the cost basis upstream. Only a move big enough to invite a decision gets
     * a line — a 1% drift is noise, and a list of six daily fluctuations is not
     * an action idea.
     */
    const POSITION_NOTE_PCT = 10
    const PORTFOLIO_NOTE_PCT = 3
    // A session move of 1% across the book is already a day worth naming;
    // the 3% gate above is for a position that has drifted, not for a day.
    const PORTFOLIO_DAY_PCT = 1
    /** Share of one currency's book that makes a single name the book. */
    const POSITION_FOCUS_PCT = 40
    /** A print this close is still a date the reader can plan a size around. */
    const POSITION_PRINT_DAYS = 3
    /**
     * `earnings` is the calendar payload the panel already loads for the rows
     * (`/earnings?days=14`, keyed `bySymbol`); it is optional because the notes
     * still stand without it — they simply cannot name a print date.
     */
    function positionNotes(rows, costs, t, earnings) {
      const held = []
      for (const row of rows || []) {
        const position = positionOf(row.quote, costOf(costs, row))
        if (position && isNum(position.pct)) held.push({ row, position })
      }
      if (!held.length) return []
      const notes = []
      // Pool per currency first: adding dollars to yuan would invent an FX rate,
      // and the size of a note is measured against its own currency's book.
      // Pool per currency: adding dollars to yuan would invent an FX rate.
      const byCurrency = new Map()
      for (const { row, position } of held) {
        const bucket = byCurrency.get(position.currency) || { n: 0, pnl: 0, basis: 0, value: 0, today: 0, counted: 0, largest: null }
        bucket.n += 1
        bucket.pnl += position.pnl
        bucket.basis += position.basis
        bucket.value += position.value
        if (isNum(position.today)) {
          bucket.today += position.today
          bucket.counted += 1
        }
        if (!bucket.largest || position.value > bucket.largest.value) {
          bucket.largest = { symbol: row.symbol, value: position.value }
        }
        byCurrency.set(position.currency, bucket)
      }
      const bookOf = (currency) => {
        const bucket = byCurrency.get(currency)
        return bucket && bucket.value > 0 ? bucket.value : 0
      }
      // A 40% move on a $200 position is not a decision, it is rounding. The
      // note is sized by money: only positions that are at least a fiftieth of
      // their book earn a sentence about what to do with them.
      const notable = held.filter(({ position }) => {
        const book = bookOf(position.currency)
        return book > 0 && position.value >= book * 0.02
      })
      const biggest = notable.slice().sort((a, b) => Math.abs(b.position.pct) - Math.abs(a.position.pct))[0]
      if (biggest && Math.abs(biggest.position.pct) >= POSITION_NOTE_PCT) {
        const { row, position } = biggest
        notes.push(
          position.pct >= 0
            ? t('{sym} is {pct} on your cost ({cost} -> {last}); a gain that size is worth a decision rather than a default hold.', {
                sym: row.symbol,
                pct: `${position.pct > 0 ? '+' : ''}${position.pct.toFixed(1)}%`,
                cost: money(position.cost, position.currency),
                last: money(position.value / position.shares, position.currency),
              })
            : t('{sym} is {pct} on your cost ({cost} -> {last}); name the level where you would step out before the next print.', {
                sym: row.symbol,
                pct: `${position.pct.toFixed(1)}%`,
                cost: money(position.cost, position.currency),
                last: money(position.value / position.shares, position.currency),
              }),
        )
      }
      // A print is the one event that changes a position's risk while the position
      // does nothing. This line comes first among the forward-looking ones because it
      // expires: the card shows a few notes, and a date that has passed is worth more
      // than a general warning that stays true either way.
      // does nothing. Only names big enough to move their own book earn a sentence,
      // and only the two largest are said out loud: a calendar full of small
      // holdings would turn the notes into a date list.
      const printSoon = notable
        .filter(({ row }) => {
          const days = eventDaysOf(row, earnings)
          return isNum(days) && days >= 0 && days <= POSITION_PRINT_DAYS
        })
        .sort((a, b) => b.position.value - a.position.value)
        .slice(0, 2)
      for (const { row, position } of printSoon) {
        const book = bookOf(position.currency)
        if (book <= 0) continue
        const days = eventDaysOf(row, earnings)
        const share = ((position.value / book) * 100).toFixed(0)
        notes.push(
          days === 1
            ? t('{sym} prints tomorrow and is {pct}% of your {currency} book: the size you are willing to hold through it is a decision to make before the open, not during it.', {
                sym: row.symbol,
                pct: share,
                currency: position.currency,
              })
            : t('{sym} prints in {n} days and is {pct}% of your {currency} book: the size you are willing to hold through it is a decision to make before the day, not during it.', {
                sym: row.symbol,
                n: days,
                pct: share,
                currency: position.currency,
              }),
        )
      }
      // Concentration is the risk a per-row read cannot show: two positions can
      // both be green while one of them decides the whole book's day.
      for (const [currency, bucket] of byCurrency) {
        if (bucket.n < 2 || !(bucket.value > 0) || !bucket.largest) continue
        const share = (bucket.largest.value / bucket.value) * 100
        if (share < POSITION_FOCUS_PCT) continue
        notes.push(
          t('{sym} is {pct}% of your {currency} positions; at that weight its drawdown is your drawdown, so size any add against the book rather than the chart.', {
            sym: bucket.largest.symbol,
            pct: share.toFixed(0),
            currency,
          }),
        )
      }
      for (const [currency, bucket] of byCurrency) {
        if (bucket.n < 2 || !(bucket.basis > 0)) continue
        const pct = (bucket.pnl / bucket.basis) * 100
        if (Math.abs(pct) < PORTFOLIO_NOTE_PCT) continue
        notes.push(
          t('{n} positions are {pct} in total ({money}); the brief above speaks to the watchlist, these are your entries.', {
            n: bucket.n,
            pct: `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`,
            money: `${bucket.pnl >= 0 ? '+' : '-'}${money(Math.abs(bucket.pnl), currency)}`,
          }),
        )
      }
      // The day and the entry are different questions: mixing them into one
      // percentage makes a flat book look like a losing one.
      for (const [currency, bucket] of byCurrency) {
        if (bucket.counted < 2 || !(bucket.value - bucket.today > 0)) continue
        const pct = (bucket.today / (bucket.value - bucket.today)) * 100
        if (Math.abs(pct) < PORTFOLIO_DAY_PCT) continue
        notes.push(
          t('{n} of your positions are {pct} today ({money}) — that is the session moving, not your entry price, and nothing here has to be settled before the close.', {
            n: bucket.counted,
            pct: `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`,
            money: `${bucket.today >= 0 ? '+' : '-'}${money(Math.abs(bucket.today), currency)}`,
          }),
        )
      }
      return notes
    }
    let costCache = null
    const costListeners = new Set()
    function useCosts() {
      const [costs, setCosts] = useState(() => {
        if (!costCache) costCache = readCosts()
        return costCache
      })
      useEffect(() => {
        const fn = (next) => setCosts(next)
        costListeners.add(fn)
        const fresh = readCosts()
        if (JSON.stringify(fresh) !== JSON.stringify(costCache)) {
          costCache = fresh
          setCosts(fresh)
        }
        return () => {
          costListeners.delete(fn)
        }
      }, [])
      const update = useCallback((record, patch) => {
        const key = trackKey(record)
        const previous = (costCache && costCache[key]) || {}
        const merged = {
          price: patch && 'price' in patch ? boundOf(patch.price) : boundOf(previous.price),
          shares: patch && 'shares' in patch ? boundOf(patch.shares) : boundOf(previous.shares),
        }
        const next = Object.assign({}, costCache || {})
        if (merged.price === null && merged.shares === null) delete next[key]
        else next[key] = merged
        costCache = next
        writeCosts(next)
        for (const fn of costListeners) fn(next)
      }, [])
      return [costs, update]
    }

    let realizedCache = null
    const realizedListeners = new Set()
    function useRealized() {
      const [list, setList] = useState(() => {
        if (!realizedCache) realizedCache = readRealized()
        return realizedCache
      })
      useEffect(() => {
        const fn = (next) => setList(next)
        realizedListeners.add(fn)
        const fresh = readRealized()
        if (JSON.stringify(fresh) !== JSON.stringify(realizedCache)) {
          realizedCache = fresh
          setList(fresh)
        }
        return () => {
          realizedListeners.delete(fn)
        }
      }, [])
      const append = useCallback((entry) => {
        if (!entry) return
        const next = [entry].concat(realizedCache || []).slice(0, REALIZED_MAX)
        realizedCache = next
        writeRealized(next)
        for (const fn of realizedListeners) fn(next)
      }, [])
      const clear = useCallback(() => {
        realizedCache = []
        writeRealized([])
        for (const fn of realizedListeners) fn([])
      }, [])
      return [list, append, clear]
    }

    /**
     * A pasted link or a broker-style ticker is still a ticker. Everything else
     * passes through untouched, because 「苹果」 and 「semiconductor」 are searches,
     * not symbols — and a symbol that only differs by case must not announce
     * itself as a rewrite.
     */
    function symbolFromInput(text) {
      const raw = String(text || '').trim()
      const untouched = { symbol: raw, changed: false }
      if (!raw) return untouched
      const clean = (value) =>
        String(value || '')
          .replace(/[?#].*$/, '')
          .toUpperCase()
          .replace(/\.US$/, '')
          .trim()
      const decide = (value) => {
        const symbol = clean(value)
        return symbol && /^[A-Z][A-Z0-9.\-]{0,9}$/.test(symbol) && symbol !== raw.toUpperCase()
          ? { symbol, changed: true }
          : { symbol: symbol || raw, changed: false }
      }
      if (/^https?:\/\//i.test(raw)) {
        let decoded = raw
        try {
          decoded = decodeURIComponent(raw)
        } catch (_) {}
        const asQuery = decoded.match(/[?&](?:symbol|ticker|s)=([^&]+)/i)
        const tradingView = decoded.match(/\/symbols\/(?:[A-Za-z.]+-)?([A-Za-z][A-Za-z0-9.\-]{0,9})(?:[/?#]|$)/)
        const yahoo = decoded.match(/\/quote\/([A-Za-z][A-Za-z0-9.\-]{0,9})(?:[/?#]|$)/)
        const directory = decoded.match(/\/(?:market-activity\/stocks|investing\/stock|equities|stock)\/([A-Za-z][A-Za-z0-9.\-]{0,9})(?:[/?#]|$)/i)
        const found = (asQuery && asQuery[1]) || (tradingView && tradingView[1]) || (yahoo && yahoo[1]) || (directory && directory[1]) || ''
        return found ? decide(String(found).replace(/^[A-Za-z.]+:/, '')) : untouched
      }
      const exchange = raw.match(/^(?:NASDAQ|NYSE|NYSEARCA|AMEX|ARCA|BATS)\s*[:/]\s*(.+)$/i)
      if (exchange) return decide(exchange[1])
      if (/\.US$/i.test(raw)) return decide(raw)
      return untouched
    }

    function SearchBox({ onOpen, onAdd, owned, held, rows, autoFocus }) {
      const { t } = useT()
      const [query, setQuery] = useState('')
      const [results, setResults] = useState([])
      const [loading, setLoading] = useState(false)
      const [error, setError] = useState(null)
      const [open, setOpen] = useState(false)
      const [active, setActive] = useState(-1)
      const [composing, setComposing] = useState(false)
      const [added, setAdded] = useState(() => new Set())
      // 1.1: last-opened picks live in localStorage, so the next session opens
      // with them on tap — the fastest path back to the usual suspects.
      const [recent, setRecent] = useState(() => readRecent())
      const boxRef = useRef(null)
      const inputRef = useRef(null)

      const text = query.trim()
      const direct = symbolFromInput(text)
      const lookup = direct.changed ? direct.symbol : text
      // A symbol counts as tracked when the host bootstrap says so, or as soon as
      // this panel added it (before the reload lands). The key is market + symbol:
      // `BTC` the coin and `BTC` the listed trust are different instruments.
      const isOwned = (row) => {
        const key = trackKey(row)
        return Boolean((owned && typeof owned.has === 'function' && owned.has(key)) || added.has(key))
      }

      useEffect(() => {
        if (autoFocus && inputRef.current) {
          try {
            inputRef.current.focus()
          } catch (_) {}
        }
      }, [autoFocus])

      useEffect(() => {
        if (text.length < 1) {
          setResults([])
          setError(null)
          setLoading(false)
          setActive(-1)
          return undefined
        }
        // A Chinese/Japanese IME composes pinyin/romaji in the field first;
        // searching those intermediate letters would only flash junk, so wait for
        // the committed characters.
        if (composing) return undefined
        const controller = new AbortController()
        const timer = setTimeout(() => {
          setLoading(true)
          apiGet(`/search?q=${encodeURIComponent(lookup)}`, controller.signal)
            .then((value) => {
              // Owner rows answered by tag or alias go first; the directory
              // results follow without duplicates.
              const local = localMatches(rows, lookup)
              const byKey = new Set(local.map(trackKey))
              const remote = searchRowsOf(value).filter((row) => !byKey.has(trackKey(row)))
              setResults(local.concat(remote))
              setError(null)
              setActive(-1)
              setOpen(true)
            })
            .catch((err) => {
              if (err && err.name !== 'AbortError') {
                setError(err)
                setOpen(true)
              }
            })
            .then(() => setLoading(false))
        }, 260)
        return () => {
          clearTimeout(timer)
          controller.abort()
        }
      }, [text, lookup, composing])

      // Clicking anywhere outside the box closes the panel without touching the
      // query, so the same search can be resumed by focusing the field again.
      useEffect(() => {
        if (!open) return undefined
        const onDown = (event) => {
          const node = boxRef.current
          if (node && typeof node.contains === 'function' && node.contains(event.target)) return
          setOpen(false)
        }
        document.addEventListener('mousedown', onDown)
        return () => document.removeEventListener('mousedown', onDown)
      }, [open])

      const remember = (row) => {
        if (!row || !row.symbol) return
        const entry = { symbol: String(row.symbol), market: row.market || 'US', name: row.name || row.nameZh || '' }
        setRecent((previous) => {
          const key = trackKey(row)
          const rest = previous.filter((item) => trackKey(item) !== key)
          const next = [entry, ...rest].slice(0, 8)
          try {
            window.localStorage.setItem(RECENT_KEY, JSON.stringify(next))
          } catch (_) {}
          return next
        })
      }

      const forget = () => {
        setRecent([])
        try {
          window.localStorage.removeItem(RECENT_KEY)
        } catch (_) {}
      }

      const add = (row) => {
        if (!onAdd || !row || !row.symbol || isOwned(row)) return
        const key = trackKey(row)
        setAdded((previous) => {
          const next = new Set(previous)
          next.add(key)
          return next
        })
        onAdd(row)
      }

      const clear = () => {
        setQuery('')
        setResults([])
        setError(null)
        setOpen(false)
        setActive(-1)
        if (inputRef.current) {
          try {
            inputRef.current.focus()
          } catch (_) {}
        }
      }

      const onKeyDown = (event) => {
        if (event.key === 'Escape') {
          setOpen(false)
          setActive(-1)
          return
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          if (!results.length) return
          event.preventDefault()
          setOpen(true)
          setActive((index) =>
            event.key === 'ArrowDown' ? Math.min(index + 1, results.length - 1) : Math.max(index - 1, -1),
          )
          return
        }
        if (event.key === 'Enter') {
          // With an empty field the panel shows recents instead of results:
          // Enter then re-opens the newest pick rather than doing nothing.
          if (text.length < 1 && recent.length) {
            event.preventDefault()
            const item = recent[0]
            remember(item)
            if (onOpen) onOpen({ symbol: item.symbol, market: item.market })
            return
          }
          // A stale highlight must never swallow Enter: clamp to the current
          // result set so the pick lands on a row that actually exists.
          const pick = results[active >= 0 && active < results.length ? active : 0]
          if (pick) {
            event.preventDefault()
            remember(pick)
            if (onOpen) onOpen(pick)
          }
        }
      }

      const showPanel = open && (text.length >= 1 || recent.length > 0)

      // The empty field is the natural place to offer the usual suspects: the
      // panel opens with the recent picks (and their clear button) instead of
      // doing nothing until a character lands.

      // `/` from anywhere outside a text control jumps the caret into stock
      // search; Escape inside the field collapses the panel and clears nothing
      // the user would miss. A convenience only — mouse use stays unchanged.
      useEffect(() => {
        const onKey = (event) => {
          const node = event.target
          const tag = (node && node.tagName) || ''
          if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (node && node.isContentEditable)) return
          if (event.key !== '/') return
          event.preventDefault()
          try {
            if (inputRef.current) {
              inputRef.current.focus()
              if (typeof inputRef.current.select === 'function') inputRef.current.select()
            }
          } catch (_) {}
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [])

      return h(
        'div',
        { className: 'tm-search', ref: boxRef },
        h(
          'div',
          { className: 'tm-search__field' },
          h(Icon, { name: 'search' }),
          h('input', {
            ref: inputRef,
            className: 'tm-input',
            value: query,
            placeholder: t('Search Stocks — AAPL / Apple / 苹果 / NVIDIA / 腾讯 / 0700 / 9988'),
            spellCheck: false,
            autoComplete: 'off',
            'aria-autocomplete': 'list',
            'aria-expanded': showPanel ? 'true' : 'false',
            onKeyDown: (event) => {
              if (event.key !== 'Escape') return
              if (query) {
                setQuery('')
                setActive(-1)
              }
              setOpen(false)
              if (inputRef.current) inputRef.current.blur()
            },
            onChange: (event) => {
              setQuery(event.target.value)
              setActive(-1)
              setOpen(true)
            },
            onFocus: () => {
              if (text.length >= 1 || recent.length) setOpen(true)
            },
            onKeyDown,
            onCompositionStart: () => setComposing(true),
            onCompositionEnd: (event) => {
              setComposing(false)
              setQuery(event.target.value)
              setOpen(true)
            },
          }),
          loading ? h('span', { className: 'tm-search__hint' }, t('searching…')) : null,
          direct.changed
            ? h(
                'span',
                {
                  className: 'tm-search__hint tm-search__hint--link',
                  title: t('A pasted link or an exchange prefix is read as the ticker'),
                },
                t('Read as {symbol}', { symbol: direct.symbol }),
              )
            : null,
          text.length >= 1
            ? h('button', { className: 'tm-iconbtn', title: t('Clear the search'), onClick: clear }, h(Icon, { name: 'close' }))
            : null,
        ),
        showPanel
          ? h(
              'div',
              { className: 'tm-search__panel' },
              error ? h(ErrorNote, { error }) : null,
              // 1.1: recent picks greet an empty field — one tap back to the
              // usual suspects, nearest first, with a one-click way to forget.
              text.length < 1 && recent.length
                ? h(
                    'div',
                    { className: 'tm-search__recent', role: 'list' },
                    h('span', { className: 'tm-search__note' }, t('Recent')),
                    recent.map((item) =>
                      h(
                        'button',
                        {
                          key: trackKey(item),
                          className: 'tm-search__recent-chip',
                          title: t('Open {symbol}', { symbol: item.symbol }),
                          onClick: () => {
                            setOpen(false)
                            if (onOpen) onOpen({ symbol: item.symbol, market: item.market })
                          },
                        },
                        item.symbol,
                        item.name ? h('small', null, item.name) : null,
                        // One-tap follow-through: something you opened but never
                        // added is exactly what usually belongs on the list. The
                        // button is a sibling span so the chip stays one click.
                        onAdd && !isOwned(item)
                          ? h(
                              'span',
                              {
                                className: 'tm-search__recent-add',
                                role: 'button',
                                title: t('Add to watchlist'),
                                onClick: (event) => {
                                  event.stopPropagation()
                                  add(item)
                                },
                              },
                              '+',
                            )
                          : null,
                      ),
                    ),
                    h('button', { className: 'tm-search__recent-clear', title: t('Clear recent searches'), onClick: forget }, t('Clear')),
                  )
                : null,
              results.length
                ? h(
                    'div',
                    { className: 'tm-search__note' },
                    t('{count} matches — click a row to open it, + adds it to the watchlist', {
                      count: String(results.length),
                    }),
                  )
                : null,
              results.length
                ? h(
                    'ul',
                    { className: 'tm-results', role: 'listbox' },
                    results.map((row, index) =>
                      h(SearchRow, {
                        key: trackKey(row) || `row-${index}`,
                        row,
                        active: index === active,
                        owned: isOwned(row),
                        held: Boolean(held && held(row)),
                        onOpen: (chosen) => {
                          setOpen(false)
                          remember(chosen)
                          if (onOpen) onOpen(chosen)
                        },
                        onAdd: add,
                      }),
                    ),
                  )
                : loading
                  ? h('div', { className: 'tm-hint tm-search__empty' }, t('searching…'))
                  : error
                    ? null
                    : h('div', { className: 'tm-hint tm-search__empty' }, t('No matching stock found.')),
            )
          : null,
      )
    }

    /**
     * One line of the search panel: identity on the left (clicking it opens the
     * detail view) and the `+` button on the right that adds that symbol to the
     * watchlist. A tracked symbol shows a star instead and cannot be added twice,
     * which is also the feedback that the click landed.
     */
    function SearchRow({ row, active, owned, held, onOpen, onAdd }) {
      const { t } = useT()
      const meta = [row.market, row.exchange, row.currency].filter(Boolean).join(' · ')
      const local = row.nameZh && row.name && row.nameZh !== row.name ? ` · ${row.nameZh}` : ''
      const title = owned ? t('Already in your watchlist') : t('Add to watchlist')
      return h(
        'li',
        {
          className: 'tm-result' + (active ? ' tm-result--active' : '') + (owned ? ' tm-result--owned' : ''),
          role: 'option',
          'aria-selected': active ? 'true' : 'false',
        },
        h(
          'button',
          { className: 'tm-result__main', onClick: () => onOpen(row) },
          h('span', { className: 'tm-result__sym' }, row.symbol),
          // "On the watchlist" and "actually held" are different states: the
          // star already answers the first, and a name bought outside the list
          // (or removed after buying) still deserves the second.
          held ? h('span', { className: 'tm-result__held', title: t('You hold this one') }, t('Held')) : null,
          h('span', { className: 'tm-result__name' }, nameOf(row) + local),
          // Owner rows reach the panel by their tags, so echoing the same pills
          // here makes "核心仓" results self-explanatory.
          Array.isArray(row.tags) && row.tags.length
            ? h('span', { className: 'tm-result__tags' }, row.tags.slice(0, 2).map((tag) => h('span', { key: tag, className: 'tm-row__tag' }, tag)))
            : null,
          h('span', { className: 'tm-result__meta' }, meta),
        ),
        h(
          'button',
          {
            className: 'tm-result__add' + (owned ? ' tm-result__add--on' : ''),
            disabled: owned,
            title,
            'aria-label': title,
            onClick: () => onAdd(row),
          },
          h(Icon, { name: owned ? 'star' : 'plus' }),
        ),
      )
    }

    // --------------------------------------------------------------- watchlist
    function WatchRow({ item, onOpen, onRemove, onFavorite, onMove, index, count, quoteMode, earnings, onTag, alert, stop, cost, onSetCost, onSell, onSetAlert, onSetStop, weight, share, nav }) {
      const { t, lang } = useT()
      const quote = item.quote
      const change = quote ? (isNum(quote.changePct) ? quote.changePct : null) : null
      // 0.8.3 UI: one line per row. The per-row "updated / may be delayed / source"
      // sentence repeated the same three facts on every row, which is what made the
      // list feel crowded; only a stale row now carries a compact badge.
      const stale = Boolean((item.quoteMeta && item.quoteMeta.stale) || (quote && quote.stale))
      // Earnings inside the next week are the one calendar fact that changes a
      // buy decision, so the row carries it as a badge instead of hiding it in
      // the detail view.
      const earn = earnings ? eventIndex(earnings)[String(item.symbol).toUpperCase()] || null : null
      const earnDays = earn ? daysBetween(earn.date, earnings.today || earn.date) : null
      const earnSoon = earnDays !== null && earnDays >= 0 && earnDays <= 7
      // An armed price alert shows as a chip on the row, and turns amber once the
      // last price is on the wrong side of a bound — the list is where a breach
      // has to be visible, not a page the reader has to open to find out.
      const armed = alert || null
      // A plan this symbol has armed is carried as a bound on the same object the
      // chip already reads, so every downstream check (hit, tooltip, banner) sees
      // it without learning about a second store. The merged view also decides
      // whether the row is 'armed' further down: a row whose only watch is a plan
      // must offer the same Clear control as one with bounds, otherwise there are
      // two ways to arm a level and only one way to remove it.
      const watched = armed || stop ? Object.assign({}, armed || {}, stop ? { stop: stop.price } : {}) : null
      const latest = latestPrint(quote)
      const crossed = alertHit(latest && latest.price, armed, stop)
      // A pre/post print only matters while the venue is *in* that session, so
      // the provider stamps the session and this row simply mirrors it — no
      // guessing from the clock, which would disagree with the exchange.
      const ext = quote && quote.extended && isNum(quote.extended.price) ? quote.extended : null
      // A cost basis turns the row into a position: the flag carries the open
      // P&L in percent, the title the cash figure and the market value.
      const position = positionOf(quote, cost)
      // The chip also answers "am I down enough to care", which needs the cost
      // basis and so can only fire on a row that actually is a position.
      const lossCrossed = lossHit(position, armed)
      // A big single-session move is an event on its own, so it flags the row
      // the same way a crossed price bound does.
      const moveCrossed = moveHit(quote, armed)
      // A cost basis is what turns a watched name into a position, and writing one
      // used to mean opening the detail page and typing two fields there. The row can
      // do it here instead: the P&L flag edits the entry it was computed from, a quiet
      // chip offers the same fields when nothing is recorded. Values go to the same
      // local cost store the detail page writes, so the two can never disagree.
      const [costOpen, setCostOpen] = useState(false)
      const [costDraft, setCostDraft] = useState(() => costDraftOf(cost))
      const openCost = (event) => {
        if (event && event.stopPropagation) event.stopPropagation()
        setCostDraft(costDraftOf(cost))
        setSellDraft(sellDraftOf(cost, quote))
        setCostOpen(true)
      }
      const saveCost = (event) => {
        if (event && event.stopPropagation) event.stopPropagation()
        if (!onSetCost) return
        onSetCost(item, { price: costDraft.price, shares: costDraft.shares })
        setCostDraft(costDraftOf({ price: boundOf(costDraft.price), shares: boundOf(costDraft.shares) }))
        setCostOpen(false)
      }
      const clearCost = (event) => {
        if (event && event.stopPropagation) event.stopPropagation()
        if (!onSetCost) return
        onSetCost(item, { price: null, shares: null })
        setCostDraft({ price: '', shares: '' })
        setCostOpen(false)
      }
      const costKeys = (event) => {
        if (event.key === 'Enter') { saveCost(event); return }
        if (event.key !== 'Escape') return
        if (event.stopPropagation) event.stopPropagation()
        setCostOpen(false)
      }
      // Selling is the same two fields with a different question: how many left,
      // and at what price. The preview is computed from the stored average before
      // anything is written, so the number is visible while it can still be changed.
      const [sellDraft, setSellDraft] = useState(() => sellDraftOf(cost, quote))
      const sellPreview = cost ? sellPosition(cost, sellDraft.shares, sellDraft.price) : null
      const commitSell = (event) => {
        if (event && event.stopPropagation) event.stopPropagation()
        if (!onSell || !sellPreview) return
        onSell(item, { shares: sellDraft.shares, price: sellDraft.price })
        setSellDraft(sellDraftOf(null, quote))
        setCostOpen(false)
      }
      // The price watch gets the same shape: the chip edits the bounds it was
      // drawn from, and a quiet chip offers the four fields when nothing is armed.
      // Bounds go to the same local alert store the detail page writes, so arming
      // one here cannot disagree with arming it there. The plan is written to its
      // own store for the same reason: the two pages must not hold two versions
      // of the level a row's chip is already showing.
      const [alertOpen, setAlertOpen] = useState(false)
      const [alertDraft, setAlertDraft] = useState(() => alertDraftOf(watched))
      const alertTarget = { symbol: item.symbol, market: item.market || 'US' }
      const openAlert = (event) => {
        if (event && event.stopPropagation) event.stopPropagation()
        setAlertDraft(alertDraftOf(watched))
        setAlertOpen(true)
      }
      const saveAlert = (event) => {
        if (event && event.stopPropagation) event.stopPropagation()
        if (!onSetAlert) return
        onSetAlert(alertTarget, { above: alertDraft.above, below: alertDraft.below, loss: alertDraft.loss, move: alertDraft.move })
        // The level is a separate store because it is a different kind of promise:
        // the four bounds describe a range someone is watching, this one says where
        // the position would be exited. Clearing the bounds must not silently drop
        // it, and typing it here arms exactly what the card's button would arm.
        if (onSetStop) onSetStop(alertTarget, alertDraft.stop)
        setAlertDraft(
          alertDraftOf({
            above: boundOf(alertDraft.above),
            below: boundOf(alertDraft.below),
            loss: boundOf(alertDraft.loss),
            move: boundOf(alertDraft.move),
            stop: boundOf(alertDraft.stop),
          }),
        )
        setAlertOpen(false)
      }
      const clearAlert = (event) => {
        if (event && event.stopPropagation) event.stopPropagation()
        // The bounds and the plan are cleared directly rather than through
        // `onSetAlert`, whose early return when no alert handler is wired would
        // silently skip the plan too.
        if (onSetAlert) onSetAlert(alertTarget, { above: null, below: null, loss: null, move: null })
        // One control clears the whole watch, including the armed plan — a reader
        // who wants the row quiet should not have to find two different buttons.
        if (onSetStop) onSetStop(alertTarget, null)
        setAlertDraft({ above: '', below: '', loss: '', move: '', stop: '' })
        setAlertOpen(false)
      }
      const alertKeys = (event) => {
        if (event.key === 'Enter') { saveAlert(event); return }
        if (event.key !== 'Escape') return
        if (event.stopPropagation) event.stopPropagation()
        setAlertOpen(false)
      }
      // The preview is arithmetic on the draft, not on the saved entry: the reader
      // sees what the number they are typing would mean before committing it.
      const draftCost = { price: boundOf(costDraft.price), shares: boundOf(costDraft.shares) }
      const draftPosition = draftCost.price !== null && draftCost.shares !== null ? positionOf(quote, draftCost) : null
      return h(
        'li',
        {
          className: 'tm-row' + (nav ? ' tm-row--nav' : ''),
          ref: nav
            ? (node) => { if (node && node.scrollIntoView) node.scrollIntoView({ block: 'nearest' }) }
            : undefined,
        },
        h(
          'div',
          { className: 'tm-row__main', role: 'button', tabIndex: 0, onClick: () => onOpen(item) },
          h('span', { className: 'tm-row__sym' }, item.symbol),
          h('span', { className: 'tm-row__name', title: rowNameTitle(item, lang) }, rowName(item, lang)),
          (item.tags || []).map((tag) =>
            h(
              'button',
              {
                className: 'tm-row__tag' + (onTag ? ' tm-row__tag--go' : ''),
                key: tag,
                title: t('Filter the list by tag {tag}', { tag }),
                onClick: onTag ? (event) => { event.stopPropagation(); onTag(tag) } : undefined,
              },
              tag,
            ),
          ),
          /* The weight is a fact about the book, not a number to read off one row. As a
             pill it took ~60px of the name column on every held row, which is what squeezed
             the names to two letters; drawn as a meter it carries the same percentage, costs
             the row no width, and the track shows the reader what a full one would be. */
          weight
            ? h(
                'span',
                {
                  className: 'tm-row__weight' + (weight.pct >= POSITION_FOCUS_PCT ? ' tm-row__weight--heavy' : ''),
                  title: t('{pct} of your {currency} positions', { pct: weightLabel(weight.pct), currency: weight.currency }),
                },
                h('span', {
                  className: 'tm-row__weight__bar',
                  style: { '--tm-weight-share': `${Math.max(2, Math.min(100, weight.pct))}%` },
                }),
                h('span', { className: 'tm-row__weight__pct' }, weightLabel(weight.pct)),
              )
            : null,
          stale ? h('span', { className: 'tm-row__flag', title: (item.quoteMeta && item.quoteMeta.staleReason) || t('Last available data') }, t('cached')) : null,
          earnSoon
            ? h(
                'span',
                {
                  className: 'tm-row__flag tm-row__flag--earn',
                  title: `${t('Next earnings')} ${earn.date} · ${sessionLabel(earn.session, t)}${earn.epsForecast == null ? '' : ` · ${t('EPS est.')} ${money(earn.epsForecast, 'USD')}`}`,
                },
                t('earnings {n}d', { n: earnDays }),
              )
            : null,
          watched
            ? h(
                onSetAlert ? 'button' : 'span',
                {
                  className: 'tm-row__flag tm-row__flag--alert' + (crossed || lossCrossed || moveCrossed ? ' tm-row__flag--hit' : '') + (onSetAlert ? ' tm-row__flag--edit' : ''),
                  // The chip is drawn from the merged view, so a row that only has
                  // an armed plan still shows its level instead of looking inert.
                  title: `${t('Price alert')} · ${alertBoundsText(watched, t, quote && quote.currency)}${crossed || lossCrossed || moveCrossed ? ` · ${t('triggered')}` : ''}${onSetAlert ? ` · ${t('Click to edit the alert')}` : ''}`,
                  onClick: onSetAlert ? openAlert : undefined,
                },
                // The bounds themselves, not the word for them: a reader scanning
                // rows should not have to hover to learn where a watch sits.
                alertChipText(watched, quote && quote.currency) ? `${t('alert')} ${alertChipText(watched, quote && quote.currency)}` : t('alert'),
              )
            : onSetAlert
              ? h(
                  'button',
                  {
                    className: 'tm-row__flag tm-row__flag--alertset',
                    title: t('A watch on price, drawdown or a one-day move — armed here, without opening the page'),
                    onClick: openAlert,
                  },
                  t('Set an alert'),
                )
              : null,
          ext
            ? h(
                'span',
                {
                  className: 'tm-row__flag tm-row__flag--ext ' + trendClass(ext.changePct),
                  title: `${t('Extended hours')} · ${money(ext.price, quote && quote.currency)}${ext.at ? ` · ${clockOf(ext.at)}` : ''}`,
                },
                `${sessionLabel(ext.session, t)} ${percent(ext.changePct)}`.trim(),
              )
            : null,
          position
            ? h(
                'button',
                {
                  className: 'tm-row__flag tm-row__flag--pnl tm-row__flag--edit ' + trendClass(position.pct),
                  title: `${t('Cost')} ${money(position.cost, position.currency)} × ${position.shares} · ${t('Value')} ${money(position.value, position.currency)} · ${t('Open P&L')} ${signed(position.pnl, 2)}${position.pct === null ? '' : ` (${percent(position.pct)})`} · ${t('Click to edit the position')}`,
                  onClick: openCost,
                },
                position.pct === null ? t('held') : percent(position.pct),
              )
            : onSetCost
              ? h(
                  'button',
                  {
                    className: 'tm-row__flag tm-row__flag--cost',
                    title: t('A cost basis is what turns a watched name into a position: the open P&L, the weight in your book and the account notes all read from it.'),
                    onClick: openCost,
                  },
                  t('Record a position'),
                )
              : null,
          // Open P&L is measured from the cost; this is measured from the last
          // close, and they answer different questions. A sub-dollar move is
          // noise on a list this dense, so it stays off.
          position && isNum(position.today) && Math.abs(position.today) >= 1
            ? h(
                'span',
                {
                  className: 'tm-row__flag tm-row__flag--today ' + trendClass(position.today),
                  title: t('Today, this position: {amount}', { amount: signed(position.today, 2) }),
                },
                signed(position.today, 2),
              )
            : null,
          item.error ? h('span', { className: 'tm-row__err' }, item.error.code || 'error') : null,
        ),
        h(
          'div',
          { className: 'tm-row__quote' },
          h('span', { className: 'tm-row__price' }, quote ? money(quote.price, quote.currency) : '—'),
          h('span', { className: 'tm-row__chg ' + (priced(quote) ? trendClass(change) : '') }, priced(quote) ? signed(quote.change, 2) : '—'),
          h('span', { className: 'tm-row__pct ' + (priced(quote) ? trendClass(change) : '') }, priced(quote) ? percent(change) : ''),
          share && isNum(share.pct) && Math.abs(share.pct) >= 0.01
            ? h('span', { className: 'tm-row__pp', title: t('Share of the portfolio day') }, ` · ${signed(share.pct, 2)}pp`)
            : null,
          h('span', { className: 'tm-row__ts' }, quote ? clockOf(quote.timestamp) : '—'),
        ),
        h(
          'div',
          { className: 'tm-row__tools' },
          h(
            'button',
            { className: 'tm-iconbtn' + (item.isFavorite ? ' tm-iconbtn--on' : ''), title: t('Mark as favourite'), onClick: () => onFavorite(item.symbol, !item.isFavorite) },
            h(Icon, { name: 'star' }),
          ),
          h('button', { className: 'tm-iconbtn' + (onMove && index > 0 ? '' : ' tm-iconbtn--ghost'), title: t('Move up'), tabIndex: onMove && index > 0 ? 0 : -1, onClick: () => onMove && onMove(index, index - 1) }, h(Icon, { name: 'up' })),
          h('button', { className: 'tm-iconbtn' + (onMove && index < count - 1 ? '' : ' tm-iconbtn--ghost'), title: t('Move down'), tabIndex: onMove && index < count - 1 ? 0 : -1, onClick: () => onMove && onMove(index, index + 1) }, h(Icon, { name: 'down' })),
          h('button', { className: 'tm-iconbtn', title: t('Remove from watchlist'), onClick: () => onRemove(item.symbol) }, h(Icon, { name: 'trash' })),
        ),
        costOpen && onSetCost
          ? h(
              'div',
              { className: 'tm-row__cost' },
              h(
                'label',
                { className: 'tm-alertfield' },
                h('span', { className: 'tm-alertfield__k' }, t('cost')),
                h('input', {
                  className: 'tm-alertfield__in',
                  type: 'number',
                  min: '0',
                  step: '0.01',
                  value: costDraft.price,
                  placeholder: t('price paid'),
                  'aria-label': `${item.symbol} ${t('price paid')}`,
                  onClick: (event) => event.stopPropagation(),
                  onChange: (event) => setCostDraft({ price: event.target.value, shares: costDraft.shares }),
                  onKeyDown: costKeys,
                }),
              ),
              h(
                'label',
                { className: 'tm-alertfield' },
                h('span', { className: 'tm-alertfield__k' }, t('shares')),
                h('input', {
                  className: 'tm-alertfield__in',
                  type: 'number',
                  min: '0',
                  step: '1',
                  value: costDraft.shares,
                  placeholder: t('share count'),
                  'aria-label': `${item.symbol} ${t('share count')}`,
                  onClick: (event) => event.stopPropagation(),
                  onChange: (event) => setCostDraft({ price: costDraft.price, shares: event.target.value }),
                  onKeyDown: costKeys,
                }),
              ),
              draftPosition
                ? h(
                    'span',
                    { className: 'tm-row__cost-sum' },
                    `${t('Value')} ${money(draftPosition.value, (quote && quote.currency) || 'USD')} · ${t('Open P&L')} ${signed(draftPosition.pnl, 2)}${draftPosition.pct === null ? '' : ` (${percent(draftPosition.pct)})`}`,
                  )
                : h('span', { className: 'tm-row__cost-sum' }, t('Fill in both fields to see what the position is worth')),
              h('button', { className: 'tm-btn', onClick: saveCost }, t('Save position')),
              cost
                ? h('button', { className: 'tm-btn tm-btn--ghost', onClick: clearCost }, t('Clear'))
                : h('button', { className: 'tm-btn tm-btn--ghost', onClick: () => setCostOpen(false) }, t('Cancel')),
              // A position has a second verb, and it is the one that turns an
              // unrealized number into money: sell. It lives in this panel because
              // both write the same two stores, and a sale that left the position
              // open keeps the average the open P&L is measured from.
              cost && onSell
                ? h(
                    'div',
                    { className: 'tm-row__sell' },
                    h(
                      'label',
                      { className: 'tm-alertfield' },
                      h('span', { className: 'tm-alertfield__k' }, t('Shares sold')),
                      h('input', {
                        className: 'tm-alertfield__in',
                        type: 'number',
                        min: '0',
                        step: 'any',
                        value: sellDraft.shares,
                        placeholder: t('share count'),
                        'aria-label': `${item.symbol} ${t('Shares sold')}`,
                        onClick: (event) => event.stopPropagation(),
                        onChange: (event) => setSellDraft({ shares: event.target.value, price: sellDraft.price }),
                        onKeyDown: costKeys,
                      }),
                    ),
                    h(
                      'label',
                      { className: 'tm-alertfield' },
                      h('span', { className: 'tm-alertfield__k' }, t('Price sold')),
                      h('input', {
                        className: 'tm-alertfield__in',
                        type: 'number',
                        min: '0',
                        step: '0.01',
                        value: sellDraft.price,
                        placeholder: t('exit price'),
                        'aria-label': `${item.symbol} ${t('Price sold')}`,
                        onClick: (event) => event.stopPropagation(),
                        onChange: (event) => setSellDraft({ shares: sellDraft.shares, price: event.target.value }),
                        onKeyDown: costKeys,
                      }),
                    ),
                    sellPreview
                      ? h(
                          'span',
                          { className: 'tm-row__sell-sum ' + trendClass(sellPreview.entry.pnl) },
                          `${t('Realized')} ${signed(sellPreview.entry.pnl, 2)}`,
                        )
                      : h('span', { className: 'tm-row__sell-sum' }, t('Fill in both fields to see what the sale realizes')),
                    h('button', { className: 'tm-btn', disabled: !sellPreview, onClick: commitSell }, t('Record the sale')),
                  )
                : null,
            )
          : null,
        alertOpen && onSetAlert
          ? h(
              'div',
              { className: 'tm-row__alert', onClick: (event) => event.stopPropagation() },
              h(
                'label',
                { className: 'tm-alertfield' },
                h('span', { className: 'tm-alertfield__k' }, t('above')),
                h('input', {
                  className: 'tm-alertfield__in',
                  type: 'number',
                  min: '0',
                  step: '0.01',
                  inputMode: 'decimal',
                  value: alertDraft.above,
                  placeholder: t('no bound'),
                  'aria-label': `${item.symbol} ${t('above')}`,
                  onChange: (event) => setAlertDraft({ ...alertDraft, above: event.target.value }),
                  onKeyDown: alertKeys,
                }),
              ),
              h(
                'label',
                { className: 'tm-alertfield' },
                h('span', { className: 'tm-alertfield__k' }, t('below')),
                h('input', {
                  className: 'tm-alertfield__in',
                  type: 'number',
                  min: '0',
                  step: '0.01',
                  inputMode: 'decimal',
                  value: alertDraft.below,
                  placeholder: t('no bound'),
                  'aria-label': `${item.symbol} ${t('below')}`,
                  onChange: (event) => setAlertDraft({ ...alertDraft, below: event.target.value }),
                  onKeyDown: alertKeys,
                }),
              ),
              h(
                'label',
                { className: 'tm-alertfield' },
                h('span', { className: 'tm-alertfield__k' }, t('max loss')),
                h('input', {
                  className: 'tm-alertfield__in',
                  type: 'number',
                  min: '0',
                  max: '100',
                  step: '1',
                  inputMode: 'decimal',
                  value: alertDraft.loss,
                  placeholder: t('no bound'),
                  'aria-label': `${item.symbol} ${t('max loss')}`,
                  onChange: (event) => setAlertDraft({ ...alertDraft, loss: event.target.value }),
                  onKeyDown: alertKeys,
                }),
              ),
              h(
                'label',
                { className: 'tm-alertfield' },
                h('span', { className: 'tm-alertfield__k' }, t('day move')),
                h('input', {
                  className: 'tm-alertfield__in',
                  type: 'number',
                  min: '0',
                  max: '100',
                  step: '0.5',
                  inputMode: 'decimal',
                  value: alertDraft.move,
                  placeholder: t('no bound'),
                  'aria-label': `${item.symbol} ${t('day move')}`,
                  onChange: (event) => setAlertDraft({ ...alertDraft, move: event.target.value }),
                  onKeyDown: alertKeys,
                }),
              ),
              // The plan is the fifth field here because it is the one the card
              // already armed: without it the chip shows a level and the editor
              // that claims to edit the watch cannot see it. It stays visually
              // apart from the four bounds — this row is not a price bound, it is
              // where the position would be exited.
              onSetStop
                ? h(
                    'label',
                    { className: 'tm-alertfield tm-alertfield--stop' },
                    h('span', { className: 'tm-alertfield__k' }, t('stop (armed)')),
                    h('input', {
                      className: 'tm-alertfield__in',
                      type: 'number',
                      min: '0',
                      step: '0.01',
                      inputMode: 'decimal',
                      value: alertDraft.stop,
                      placeholder: t('No level'),
                      'aria-label': `${item.symbol} ${t('stop (armed)')}`,
                      onChange: (event) => setAlertDraft({ ...alertDraft, stop: event.target.value }),
                      onKeyDown: alertKeys,
                    }),
                  )
                : null,
              h('button', { className: 'tm-btn', onClick: saveAlert }, t('Save alert')),
              // 'Armed' here means the merged view, not only the bounds: a row whose
              // single watch is an armed plan gets Clear for the same reason the card
              // that armed it offers 'Stop watching'.
              watched
                ? h('button', { className: 'tm-btn tm-btn--ghost', onClick: clearAlert }, t('Clear'))
                : h('button', { className: 'tm-btn tm-btn--ghost', onClick: () => setAlertOpen(false) }, t('Cancel')),
            )
          : null,
      )
    }

    /**
     * Read the `Alerts` cell back into a bound set, mirroring alertTextOf.
     * Tokens the cell never produced (unknown words, non-positive numbers)
     * are dropped instead of failing the whole file.
     */
    function alertBoundsFromCell(text) {
      const out = {}
      for (const token of String(text || '').split(';')) {
        const m = /^\s*(above|below|loss|move|stop)\s+([0-9.]+)(%)?\s*$/i.exec(token || '')
        if (!m) continue
        const value = Number(m[2])
        if (!Number.isFinite(value) || value <= 0) continue
        out[m[1].toLowerCase()] = m[3] ? value : value
      }
      return Object.keys(out).length ? out : undefined
    }

    /**
     * 1.1: parse the CSV the watchlist card exports (RFC 4180 quotes) back
     * into import items. Quote/price columns are ignored — the server calls
     * resolveSymbol and the panel re-attaches live data itself.
     */
    function parseWatchlistCsv(text) {
      const rows = []
      let field = ''
      let row = []
      let inQuotes = false
      for (let i = 0; i < text.length; i += 1) {
        const ch = text[i]
        if (inQuotes) {
          if (ch === '"') {
            if (text[i + 1] === '"') { field += '"'; i += 1 } else inQuotes = false
          } else field += ch
        } else if (ch === '"') {
          inQuotes = true
        } else if (ch === ',') {
          row.push(field); field = ''
        } else if (ch === '\n' || ch === '\r') {
          if (ch === '\r' && text[i + 1] === '\n') i += 1
          row.push(field); field = ''
          if (row.some((cell) => cell.trim().length)) rows.push(row)
          row = []
        } else field += ch
      }
      if (field.length || row.length) { row.push(field); if (row.some((cell) => cell.trim().length)) rows.push(row) }
      if (!rows.length) return []
      // 1.1: headers are matched case-insensitively and the favourite column
      // accepts the spellings spreadsheets keep producing (TRUE/yes/1/是),
      // so a hand-edited CSV still round-trips instead of dying on casing.
      const header = rows[0].map((cell) => cell.trim())
      const wanted = ['Symbol', 'Market', 'Name', 'Tags', 'Favorite']
      if (header.slice(0, 5).join('|').toLowerCase() !== wanted.join('|').toLowerCase()) {
        // Not our CSV dialect — return empty so the caller reports the file as
        // unreadable instead of importing garbage.
        return []
      }
      const truthy = (cell) => /^(true|1|yes|y|是)$/i.test((cell || '').trim()) ? true : undefined
      // 1.1: the cost basis rides along in the file, because a backup that
      // restores the list but forgets the holdings silently loses the numbers
      // the P&L column depends on. Columns are found by name, so an export made
      // before they existed still imports.
      const columnOf = (name) => header.findIndex((cell) => cell.toLowerCase() === name)
      const costAt = columnOf('cost')
      const sharesAt = columnOf('shares')
      const alertsAt = columnOf('alerts')
      const numberAt = (cells, at) => {
        if (at < 0) return undefined
        const value = Number((cells[at] || '').trim())
        return Number.isFinite(value) && value > 0 ? value : undefined
      }
      return rows.slice(1).map((cells) => ({
        symbol: (cells[0] || '').trim(),
        market: (cells[1] || '').trim() || undefined,
        name: (cells[2] || '').trim() || undefined,
        tags: (cells[3] || '').trim() ? (cells[3] || '').split('|').map((tag) => tag.trim()).filter(Boolean) : undefined,
        isFavorite: /^y$/i.test((cells[4] || '').trim()) ? true : truthy(cells[4]),
        cost: numberAt(cells, costAt),
        shares: numberAt(cells, sharesAt),
        alerts: alertsAt >= 0 ? alertBoundsFromCell(cells[alertsAt]) : undefined,
      })).filter((item) => item.symbol)
    }

    /**
     * The saved list leaves the plugin as a spreadsheet-ready file. A row with
     * a cost basis also carries what the position is worth today, so the export
     * is a snapshot of the account rather than a bare ticker list; a row
     * without one leaves those three cells empty instead of writing zeros that
     * would read as a flat position.
     */
    /**
     * Today's money for one row, or null when it is not a position. Kept as a
     * helper so the sort and the row chip agree on what "today" means: measured
     * from the previous close on the shares actually held.
     */
    function todayOf(row, costs) {
      const position = positionOf(row && row.quote, costOf(costs, row))
      return position && isNum(position.today) ? position.today : null
    }

    // The alert config rides in the same file as the holdings, so a backup
    // still fires the watches it named. Empty cell when nothing is armed.
    function alertTextOf(alerts, stops, row) {
      const alert = alertOf(alerts, row)
      const armedStop = stopOf(stops, row)
      const parts = []
      if (alert) {
        if (alert.above !== null) parts.push('above ' + plain(alert.above, 2))
        if (alert.below !== null) parts.push('below ' + plain(alert.below, 2))
        if (alert.loss !== null) parts.push('loss ' + plain(alert.loss, 2) + '%')
        if (alert.move !== null) parts.push('move ' + plain(alert.move, 2) + '%')
      }
      // The plan belongs in the same cell: a backup that carried the four bounds
      // but not this level would restore a watchlist whose rows show a stop the
      // file never mentions.
      if (armedStop && armedStop.armed && isNum(armedStop.price)) parts.push('stop ' + plain(armedStop.price, 2))
      return parts.join('; ')
    }

    function watchlistCsv(rows, costs, alerts, stops) {
      const cell = (value) => {
        const text = String(value == null ? '' : value)
        return /[",\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text
      }
      const lines = ['Symbol,Market,Name,Tags,Favorite,Price,Change,Change %,Time,Cost,Shares,Value,Open P&L,Today,Alerts']
      for (const row of rows || []) {
        const quote = row.quote || {}
        const cost = costOf(costs, row)
        const position = positionOf(quote, cost)
        lines.push(
          [
            row.symbol,
            row.market || 'US',
            row.name || row.nameZh || '',
            Array.isArray(row.tags) ? row.tags.join('|') : '',
            row.isFavorite ? 'Y' : 'N',
            isNum(quote.price) ? String(quote.price) : '',
            isNum(quote.change) ? String(quote.change) : '',
            isNum(quote.changePct) ? String(quote.changePct) : '',
            quote.time || '',
            cost ? String(cost.price) : '',
            cost ? String(cost.shares) : '',
            position ? String(Math.round(position.value * 100) / 100) : '',
            position ? String(Math.round(position.pnl * 100) / 100) : '',
            position ? String(Math.round(position.today * 100) / 100) : '',
            alertTextOf(alerts, stops, row),
          ]
            .map(cell)
            .join(','),
        )
      }
      return lines.join('\r\n')
    }

    function WatchlistCard({ rows, onOpen, onRemove, onFavorite, onMove, onRefresh, loading, error, browseMode, onToggleBrowse, identity, alerts, costs, stops, autoRefresh, onToggleAutoRefresh }) {
      const { t, lang } = useT()
      // The import below replays the holdings it finds into this same store.
      const [, setCost] = useCosts()
      // Cash from closed positions is the one number a quote cannot reconstruct,
      // so it lives in its own local ledger and the totals line reads it beside
      // the open P&L. One writer for both stores keeps them from ever disagreeing.
      const [realized, addRealized, clearRealized] = useRealized()
      // One index quote for context, the same trade the detail page makes: 0.6KB
      // instead of the whole band, and only when there is a book to describe.
      const benchmark = useAsync(
        (signal) => (rows.length ? apiGet('/indices?symbols=%5EGSPC', signal) : Promise.resolve(null)),
        [rows.length ? rows.length : 0],
      )
      const spChangePct = (() => {
        const list = benchmark.data && Array.isArray(benchmark.data.items) ? benchmark.data.items : []
        const row = list.find((item) => String(item.symbol || '').toUpperCase() === '^GSPC')
        return row && row.quote && isNum(row.quote.changePct) ? row.quote.changePct : null
      })()
      const [clearArmed, setClearArmed] = useState(false)
      const sellOne = (record, draft) => {
        const opened = costOf(costs, record)
        const result = sellPosition(opened, draft && draft.shares, draft && draft.price)
        if (!result) return
        setCost(record, result.cost || { price: null, shares: null })
        addRealized({
          ...result.entry,
          key: trackKey(record),
          symbol: record.symbol,
          market: record.market || 'US',
          currency: (record.quote && record.quote.currency) || 'USD',
        })
      }
      // The armed price watches come back the same way: a backup that
      // restores the list but not its watches would quietly unarm the board.
      const [, setAlert] = useAlerts()
      // The row editor can arm and clear the plan too, so the list writes to the
      // same store the detail page and the sizing card use. Without this a level
      // armed on the card would look inert in the list that shows it.
      const [, setStop] = useStops()
      // Display-only sorting: the saved watchlist order (up/down tools) is never
      // rewritten. Clicking a quote header cycles desc → asc → back to custom.
      // The pick survives reloads through localStorage: a column someone chose
      // deliberately should not evaporate on the next refresh. Reads are wrapped
      // because WebKit throws when localStorage is disabled on file:// pages.
      const [sort, setSort] = useState(() => {
        // React's lazy initializer: runs exactly once on the first mount.
        let stored = null
        try {
          stored = JSON.parse(window.localStorage.getItem('tm-watchlist-sort') || 'null')
        } catch (error) {
          stored = null
        }
        return stored && typeof stored.key === 'string' && (stored.dir === -1 || stored.dir === 1) ? { key: stored.key, dir: stored.dir } : null
      })
      useEffect(() => {
        try {
          if (sort) window.localStorage.setItem('tm-watchlist-sort', JSON.stringify(sort))
          else window.localStorage.removeItem('tm-watchlist-sort')
        } catch (error) {
          // private mode / disabled storage: sorting still works this session
        }
      }, [sort])
      const toggleSort = (key) =>
        setSort((prev) => (!prev || prev.key !== key ? { key, dir: -1 } : prev.dir === -1 ? { key, dir: 1 } : null))
      // Favourites-first stays display-only as well: the chip narrows the list
      // to starred rows, which shares the sort's "moves disabled while filtered"
      // rule, so the saved order is never rewritten from a narrowed view.
      const [starOnly, setStarOnly] = useState(false)
      // Below 1100px the toolbar's secondary chips move behind this one.
      const [moreOpen, setMoreOpen] = useState(false)
      // 1.1: tags from the store narrow the list too; like favourites this is
      // display-only, so moves stay disabled while a filter is on.
      const [tagFilter, setTagFilter] = useState('')
      // 1.1: group the list by the rows' first tag (ungrouped last). Display-only
      // again: with grouping on, saved ordering no longer matches the visual
      // order, so moves are disabled exactly as in filtered/sorted views.
      const [grouped, setGrouped] = useState(false)

      // One request covers the whole list: the host caches each calendar date for
      // six hours, so a refresh costs nothing upstream. It names the tickers on
      // screen, which is a few rows instead of a few hundred.
      const calendarSymbols = rows.map((row) => String(row.symbol).toUpperCase()).join(',')
      // The list is empty until the first payload lands; asking for the whole
      // market in that gap would download a window the rows can never use.
      const earnings = useAsync(
        (signal) => (rows.length ? apiGet(calendarPath(14, rows), signal) : Promise.resolve(null)),
        [calendarSymbols],
      )
      const tagPool = []
      // 1.1: chips carry their counts so the labels answer "how many" without
      // switching views first.
      const favouritesCount = rows.filter((row) => Boolean(row.isFavorite)).length
      const tagCounts = new Map()
      for (const row of rows) {
        if (!Array.isArray(row.tags)) continue
        for (const tag of row.tags) {
          tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1)
          if (!tagPool.includes(tag)) tagPool.push(tag)
        }
      }
      // A position total is only honest within one currency, so the header keeps
      // one line per currency that actually holds a position instead of
      // inventing an exchange rate between them.
      const totals = portfolioTotals(rows, costs)
      // The brief reads the watchlist; a position missing from the list is
      // missing from every suggestion, however large it is.
      const drivers = dayDrivers(rows, costs)
      const [prevVisit] = useState(() => readVisit())
      const since = useMemo(() => visitChanges(prevVisit, rows), [prevVisit, rows])
      const wroteVisit = useRef(false)
      useEffect(() => {
        if (wroteVisit.current || !rows.length) return
        wroteVisit.current = true
        try {
          writeVisit(rows)
        } catch (_) {
          /* a denied or full store must not take the panel down */
        }
      }, [rows.length])
      const orphans = orphanHoldings(rows, costs)
      const [history, setHistory] = useState(() => readHistory())
      const [openSeries, setOpenSeries] = useState(null)
      // The totals line prints one realized number; the month list is what
      // answers "when was this money made", so it stays folded until asked.
      const [showMonths, setShowMonths] = useState(false)
      // The series only grows while someone is looking at the panel, and the row
      // says so: a quiet gap is missing sampling, not a flat market.
      const historySig = totals.map((bucket) => `${bucket.currency}:${Math.round(bucket.value)}`).join('|')
      useEffect(() => {
        if (!totals.length) return
        const current = readHistory()
        let next = current
        for (const bucket of totals) next = recordHistory(next, bucket.currency, bucket.value)
        if (next === current) return
        writeHistory(next)
        setHistory(next)
      }, [historySig])
      let viewRows = sort
        ? rows
            .slice()
            .sort((a, b) => {
              // Symbol sort reads the row's own ticker, not a quote field: the
              // code column has meaning even for a row without a live quote.
              if (sort.key === 'symbol') return String(a.symbol).localeCompare(String(b.symbol)) * sort.dir
              // 1.1: open P&L is computed from the local cost basis instead of
              // being read off the quote, so it is resolved per row before the
              // comparison. A row without a position sinks exactly like a row
              // without a live quote — sorting must never invent a flat 0%.
              // Nothing scheduled is not "day zero": rows with no event in the
              // loaded window sink, the same way rows without a quote do.
              if (sort.key === 'event') {
                const va = eventDaysOf(a, earnings)
                const vb = eventDaysOf(b, earnings)
                if (va === null && vb === null) return 0
                if (va === null) return 1
                if (vb === null) return -1
                return (va - vb) * sort.dir
              }
              // Today's money sorts by what the session did to the position,
              // which is the question a morning glance asks; P&L answers the
              // other one (where the holding stands against its cost).
              if (sort.key === 'today') {
                const va = todayOf(a, costs)
                const vb = todayOf(b, costs)
                if (va === null && vb === null) return 0
                if (va === null) return 1
                if (vb === null) return -1
                return (va - vb) * sort.dir
              }
              if (sort.key === 'pnl') {
                const pa = positionOf(a.quote, costOf(costs, a))
                const pb = positionOf(b.quote, costOf(costs, b))
                const va = pa && isNum(pa.pct) ? pa.pct : null
                const vb = pb && isNum(pb.pct) ? pb.pct : null
                if (va === null && vb === null) return 0
                if (va === null) return 1
                if (vb === null) return -1
                return (va - vb) * sort.dir
              }
              const qa = a.quote
              const qb = b.quote
              const va = qa && isNum(qa[sort.key]) ? qa[sort.key] : null
              const vb = qb && isNum(qb[sort.key]) ? qb[sort.key] : null
              if (va === null && vb === null) return 0
              if (va === null) return 1 // rows without a live quote sink to the bottom
              if (vb === null) return -1
              return (va - vb) * sort.dir
            })
        : rows
      if (starOnly) viewRows = viewRows.filter((row) => Boolean(row.isFavorite))
      if (tagFilter) viewRows = viewRows.filter((row) => Array.isArray(row.tags) && row.tags.includes(tagFilter))
      const hasEvents = viewRows.some((row) => eventDaysOf(row, earnings) !== null)
      const sortHeader = (key, label) =>
        h(
          'button',
          {
            className: 'tm-row__sort' + (sort && sort.key === key ? ' tm-row__sort--on' : ''),
            onClick: () => toggleSort(key),
            title: t('Sort by this column (click again to reverse, a third click restores your order)'),
          },
          label,
          sort && sort.key === key ? (sort.dir === -1 ? ' ↓' : ' ↑') : '',
        )
      // Keyboard walking follows the order the list is actually drawn in, which
      // means it has to apply the same bucket re-sort; otherwise the highlight
      // and the row under it disagree once grouping is on.
      const groupOn = grouped && !sort && !starOnly && !tagFilter
      const groupLabelOf = (item) =>
        Array.isArray(item.tags) && item.tags.length ? item.tags[0] : t('Ungrouped')
      const [collapsed, setCollapsed] = useState(readCollapsedGroups)
      const foldable = groupOn ? Array.from(new Set(viewRows.map(groupLabelOf))) : []
      const allFolded = foldable.length > 0 && foldable.every((label) => collapsed.includes(label))
      const toggleAllGroups = () => {
        const next = allFolded ? [] : foldable
        writeCollapsedGroups(next)
        setCollapsed(next)
      }
      const toggleGroup = (label) => {
        setCollapsed((current) => {
          const next = toggleInList(current, label)
          writeCollapsedGroups(next)
          return next
        })
      }
      const navRows = groupOn
        ? viewRows.slice().sort((a, b) => {
            const qa = a.quote && isNum(a.quote.changePct) ? a.quote.changePct : null
            const qb = b.quote && isNum(b.quote.changePct) ? b.quote.changePct : null
            if (qa === null && qb === null) return 0
            if (qa === null) return 1
            if (qb === null) return -1
            return qb - qa
          }).filter((item) => !collapsed.includes(groupLabelOf(item)))
        : viewRows
      const [navIndex, setNavIndex] = useState(-1)
      const navRow = navIndex >= 0 && navIndex < navRows.length ? navRows[navIndex] : null
      useEffect(() => {
        function onKey(event) {
          if (!event || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
          const target = event.target
          const tag = target && target.tagName
          // The caret owns the arrow keys while someone is typing a price or a ticker.
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable)) return
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            if (!navRows.length) return
            event.preventDefault()
            setNavIndex((current) => nextNavIndex(current, navRows.length, event.key === 'ArrowDown' ? 1 : -1))
            return
          }
          if (event.key === 'Enter' && navRow) {
            event.preventDefault()
            onOpen(navRow)
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [navRows, navRow, onOpen])
      // 0.8.0: never pretend a watchlist was stored when the deployment has no
      // trustworthy per-user identity (the API refuses those writes with 503).
      const noIdentity = Boolean(identity && identity.storesPerUserData === false)
      // 1.1: a JSON export made elsewhere (or a CSV written by the same file
      // this card exports) can restore the whole list in one click. Parsing is
      // client-side; the server route resolves each row and reports failures.
      const fileRef = useRef(null)
      const [importing, setImporting] = useState(false)
      const [importError, setImportError] = useState(null)
      // Asking for notification permission is only worth doing from a click, so
      // the chip below is the only place that triggers the browser prompt.
      const [notifyState, setNotifyState] = useState(() => (notificationsSupported() ? window.Notification.permission : 'unsupported'))
      const [importReport, setImportReport] = useState(null)
      const onImportFile = (event) => {
        const file = event.target.files && event.target.files[0]
        event.target.value = ''
        if (!file) return
        setImporting(true)
        setImportError(null)
        setImportReport(null)
        ;(async () => {
          let text = await file.text()
          let entries = null
          try {
            const parsed = JSON.parse(text)
            entries = Array.isArray(parsed) ? parsed : Array.isArray(parsed && parsed.items) ? parsed.items : null
          } catch (_) {
            entries = parseWatchlistCsv(text)
          }
          if (!entries || !entries.length) throw new Error(t('The file holds no restorable rows.'))
          // 1.1: the route reports what it managed to resolve, so the panel can
          // say "restored" and name any row the directory could not map.
          // The route only restores rows, so the holding columns are not sent
          // to it — they are replayed into the local store below.
          const rowsForServer = entries.map((entry) => ({ symbol: entry.symbol, market: entry.market, name: entry.name, tags: entry.tags, isFavorite: entry.isFavorite }))
          const report = await apiPost('/watchlist/import', { items: rowsForServer })
          const value = report && typeof report === 'object' ? report : {}
          const restored = value.added != null ? value.added : Math.max(0, entries.length)
          const rejected = Array.isArray(value.failed) ? value.failed : []
          let positions = 0
          let alertsRestored = 0
          let stopsRestored = 0
          for (const entry of entries) {
            if (!entry || !entry.symbol) continue
            const alert = entry.alerts && typeof entry.alerts === 'object' ? entry.alerts : null
            if (alert && (isNum(alert.above) || isNum(alert.below) || isNum(alert.loss) || isNum(alert.move))) {
              setAlert({ symbol: entry.symbol, market: entry.market || 'US' }, alert)
              alertsRestored += 1
            }
            // A backup that restored the list but not its armed plans would
            // silently unarm every row the card had set a level on.
            if (alert && isNum(alert.stop)) {
              setStop({ symbol: entry.symbol, market: entry.market || 'US' }, alert.stop)
              stopsRestored += 1
            }
            const price = boundOf(entry.cost)
            const shares = boundOf(entry.shares)
            if (price === null && shares === null) continue
            setCost({ symbol: entry.symbol, market: entry.market || 'US' }, { price, shares })
            positions += 1
          }
          setImportReport({ restored, rejected, positions, alerts: alertsRestored, stops: stopsRestored })
          if (onRefresh) onRefresh()
        })()
          .catch((err) => setImportError(err))
          .then(() => setImporting(false))
      }
      return h(
        Card,
        {
          title: t('My Watchlist'),
          className: 'tm-card--watchlist',
          id: 'tm-watchlist-card',
          right: h(
            'div',
            { className: 'tm-card__tools' },
            // The toggle says what it does in both directions: on is a promise
            // about the next minute, off is a promise that nothing moves
            // without a click. Neither direction is a silent default.
            onToggleAutoRefresh
              ? h(
                  'button',
                  {
                    className: 'tm-btn tm-btn--ghost tm-auto' + (autoRefresh ? ' tm-auto--on' : ''),
                    onClick: onToggleAutoRefresh,
                    title: t(autoRefresh ? 'Quotes reload every minute while this tab is visible' : 'Quotes only reload when you ask'),
                    'aria-pressed': autoRefresh ? 'true' : 'false',
                  },
                  t('Auto refresh'),
                )
              : null,
            h('button', { className: 'tm-btn tm-btn--ghost', onClick: onRefresh, title: t('Refresh quotes') }, h(Icon, { name: 'refresh' }), t('Refresh')),
            h(
              'button',
              {
                className: 'tm-btn' + (browseMode ? ' tm-btn--active' : ''),
                onClick: onToggleBrowse,
                title: t('Browse every listing on every market'),
              },
              h(Icon, { name: 'list' }),
              t('Browse listings'),
            ),
            h(
              'button',
              {
                className: 'tm-btn tm-btn--ghost' + (starOnly ? ' tm-btn--active' : ''),
                onClick: () => setStarOnly(!starOnly),
                title: t('Show favourites only (click again to see everything)'),
              },
              h(Icon, { name: 'star' }),
              // 1.1: the count answers "how much on this list is pinned" before
              // switching display modes; 0 keeps the plain label (no fake data).
              favouritesCount ? `${t('Favorites')} · ${favouritesCount}` : t('Favorites'),
            ),
            // Eleven chips wrapped at 900px and left 「导入」 alone on a second
            // line, which read as a mistake rather than a toolbar. The four
            // chips you press while looking at the list stay in the open; the
            // rest fold into one 「更多」 chip. Above 1100px both wrappers are
            // display:contents, so the row lays out exactly as it always has.
            h(
              'div',
              { className: 'tm-more' + (moreOpen ? ' tm-more--open' : '') },
              h(
                'button',
                {
                  className: 'tm-btn tm-btn--ghost tm-more__toggle',
                  onClick: () => setMoreOpen((value) => !value),
                  'aria-expanded': moreOpen ? 'true' : 'false',
                  'aria-controls': 'tm-watchlist-more',
                  title: t('More actions'),
                },
                moreOpen ? t('Less') : t('More'),
              ),
              h(
                'div',
                {
                  className: 'tm-more__panel',
                  id: 'tm-watchlist-more',
                  onClickCapture: () => setMoreOpen(false),
                  onKeyDown: (event) => {
                    if (event.key === 'Escape') setMoreOpen(false)
                  },
                },
            h(
              'button',
              {
                className: 'tm-btn tm-btn--ghost' + (grouped ? ' tm-btn--active' : ''),
                onClick: () => setGrouped(!grouped),
                title: t('Group the list by tag (strongest change first; click again to restore your order)'),
              },
              h(Icon, { name: 'grip' }),
              t('By tag'),
            ),
            // Folding one bucket at a time is slow on a long list; the chip
            // flips every bucket at once and reads as whichever is next.
            foldable.length > 1
              ? h(
                  'button',
                  {
                    className: 'tm-btn tm-btn--ghost',
                    onClick: toggleAllGroups,
                    title: allFolded ? t('Unfold every group') : t('Fold every group'),
                  },
                  allFolded ? t('Unfold all') : t('Fold all'),
                )
              : null,
            // An earnings date is not a column, so it sorts from a chip too;
            // the chip only appears when something on the list has one.
            hasEvents
              ? h(
                  'button',
                  {
                    className: 'tm-btn tm-btn--ghost' + (sort && sort.key === 'event' ? ' tm-btn--active' : ''),
                    onClick: () => toggleSort('event'),
                    title: t('Sort by the next earnings date (click again to reverse, a third click restores your order)'),
                  },
                  h(Icon, { name: 'calendar' }),
                  t('By event'),
                )
              : null,
            // 1.1: open P&L comes from the local cost basis rather than from a
            // quote column, so it sorts from a chip instead of a table header;
            // the chip only appears once something on the list is a position.
            totals.length
              ? h(
                  'button',
                  {
                    className: 'tm-btn tm-btn--ghost' + (sort && sort.key === 'pnl' ? ' tm-btn--active' : ''),
                    onClick: () => toggleSort('pnl'),
                    title: t('Sort by open P&L (click again to reverse, a third click restores your order)'),
                  },
                  h(Icon, { name: 'chart' }),
                  t('By P&L'),
                )
              : null,
            totals.length
              ? h(
                  'button',
                  {
                    className: 'tm-btn tm-btn--ghost' + (sort && sort.key === 'today' ? ' tm-btn--active' : ''),
                    onClick: () => toggleSort('today'),
                    title: t('Sort by what today did to the position (click again to reverse, a third click restores your order)'),
                  },
                  h(Icon, { name: 'chart' }),
                  t('By day'),
                )
              : null,
            notifyState === 'default'
              ? h(
                  'button',
                  {
                    className: 'tm-btn tm-btn--ghost',
                    title: t('Send a desktop notification while this tab is in the background'),
                    onClick: () => {
                      const ask = window.Notification.requestPermission()
                      if (ask && typeof ask.then === 'function') ask.then((next) => setNotifyState(next))
                      else setNotifyState(window.Notification.permission)
                    },
                  },
                  h(Icon, { name: 'bell' }),
                  t('Notify me'),
                )
              : null,
            h(
              'button',
              {
                className: 'tm-btn tm-btn--ghost',
                // 1.1: the saved list leaves the plugin as a spreadsheet-ready
                // file — BOM first so Excel opens UTF-8 Chinese names directly.
                onClick: () => {
                  const blob = new Blob(['\ufeff' + watchlistCsv(rows, costs, alerts, stops)], { type: 'text/csv;charset=utf-8' })
                  const url = URL.createObjectURL(blob)
                  const anchor = document.createElement('a')
                  anchor.href = url
                  anchor.download = `watchlist-${new Date().toISOString().slice(0, 10)}.csv`
                  document.body.appendChild(anchor)
                  anchor.click()
                  anchor.remove()
                  URL.revokeObjectURL(url)
                },
                title: t('Download the watchlist as a CSV file (opens directly in Excel)'),
              },
              h(Icon, { name: 'download' }),
              t('Export CSV'),
            ),
            h(
              'button',
              {
                className: 'tm-btn tm-btn--ghost',
                onClick: () => {
                  if (fileRef.current) fileRef.current.click()
                },
                disabled: importing,
                title: t('Restore rows from a previous export (CSV or JSON)'),
              },
              h(Icon, { name: 'download' }),
              t('Import'),
            ),
              ),
            ),
          ),
        },
        error ? h(ErrorNote, { error, onRetry: onRefresh }) : null,
        importError ? h('div', { className: 'tm-note tm-note--warn' }, String(importError.message || importError)) : null,
        importReport
          ? h(
              'div',
              { className: 'tm-note tm-note--ok' },
              t('{n} rows restored.', { n: importReport.restored }),
              importReport.rejected.length
                ? ' ' + t('{n} rows could not be resolved:', { n: importReport.rejected.length }) + ' ' + importReport.rejected.slice(0, 8).map((row) => row.symbol || '?').join(', ')
                : null,
              importReport.positions ? ' ' + t('{n} positions restored from the file.', { n: importReport.positions }) : '',
              importReport.alerts ? ' ' + t('{n} price alerts restored from the file.', { n: importReport.alerts }) : '',
              // The armed plan is a separate store, so it has to be named separately:
              // "alerts restored" would not tell the reader that their stops came back.
              importReport.stops ? ' ' + t('{n} armed stops restored from the file.', { n: importReport.stops }) : '',
            )
          : null,
        importing ? h(Spinner, { label: t('Restoring the list…') }) : null,
        h('input', { ref: fileRef, type: 'file', accept: '.csv,.json,application/json,text/csv', onChange: onImportFile, className: 'tm-file-input', 'aria-hidden': 'true', tabIndex: -1, style: { display: 'none' } }),
        noIdentity
          ? h(
              'div',
              { className: 'tm-note tm-note--warn' },
              t('This DSH profile has no trustworthy per-user identity, so the watchlist and preferences are unavailable. Market data still works.'),
            )
          : null,
        loading && !rows.length ? h(Spinner, { label: t('Loading watchlist…') }) : null,
        since.length
          ? h(
              'div',
              { className: 'tm-since', title: t('Compared with the moment this panel was last open.') },
              h('span', { className: 'tm-since__k' }, t('Since you last looked')),
              since.map((entry) =>
                h(
                  'span',
                  { key: entry.symbol, className: 'tm-since__item ' + trendClass(entry.pct) },
                  `${entry.symbol} ${signed(entry.pct, 1)}%`,
                ),
              ),
            )
          : null,
        drivers
          ? h(
              'div',
              { className: 'tm-day', title: t('What the day did to the book, and which positions did it.') },
              h('span', { className: 'tm-day__k' }, t('Today {amount}', { amount: signed(drivers.today, 2) })),
              drivers.up
                ? h('span', { className: 'tm-day__item' }, t('best {sym} {amount}', { sym: drivers.up.symbol, amount: signed(drivers.up.today, 2) }))
                : null,
              drivers.down
                ? h('span', { className: 'tm-day__item' }, t('worst {sym} {amount}', { sym: drivers.down.symbol, amount: signed(drivers.down.today, 2) }))
                : null,
            )
          : null,
        orphans.length
          ? h(
              'div',
              {
                className: 'tm-orphan',
                title: t('The brief only reads the watchlist, so these positions never appear in it.'),
              },
              h('span', { className: 'tm-orphan__k' }, t('Held but not on the watchlist')),
              orphans.map((entry) =>
                h(
                  'button',
                  {
                    key: entry.key,
                    type: 'button',
                    className: 'tm-orphan__btn',
                    onClick: () => onOpen({ symbol: entry.symbol, market: entry.market }),
                  },
                  entry.symbol,
                ),
              ),
            )
          : null,
        totals.length
          ? h(
              'div',
              { className: 'tm-portfolio' },
              totals.map((bucket) => {
                const trend = historyChange(history[bucket.currency])
                const trendLine = historyPoints(history[bucket.currency])
                return h(
                  'span',
                  { key: bucket.currency, className: 'tm-portfolio__item' + (bucket.pnl === 0 ? '' : ' ' + trendClass(bucket.pnl)) },
                  h('span', { className: 'tm-portfolio__k' }, t('{n} positions', { n: bucket.count })),
                  h('span', { className: 'tm-portfolio__v' }, money(bucket.value, bucket.currency)),
                  h('span', { className: 'tm-portfolio__pnl' }, `${signed(bucket.pnl, 2)}${bucket.basis > 0 ? ` (${percent((bucket.pnl / bucket.basis) * 100)})` : ''}`),
                  bucket.counted
                    ? h(
                        'span',
                        { className: 'tm-portfolio__today' + (bucket.today === 0 ? '' : ' ' + trendClass(bucket.today)), title: t('Change since the previous close, across these positions') },
                        `${t('today')} ${signed(bucket.today, 2)}`,
                      )
                    : null,
                  (() => {
                    // "Up 1.2% today" says little until you know the market did 1.4%.
                    const gap = relativePct(bookTodayPct(bucket), spChangePct)
                    if (!isNum(gap)) return null
                    return h(
                      'span',
                      {
                        className: 'tm-portfolio__vs' + (gap === 0 ? '' : ' ' + trendClass(gap)),
                        title: t('How the day compares with the S&P 500'),
                      },
                      t('vs S&P {gap}', { gap: `${gap > 0 ? '+' : ''}${plain(gap, 2)}pp` }),
                    )
                  })(),
                  (() => {
                    const mover = topMover(rows, costs, bucket.currency)
                    if (!mover) return null
                    return h(
                      'span',
                      {
                        className: 'tm-portfolio__mover' + (mover.today === 0 ? '' : ' ' + trendClass(mover.today)),
                        title: t('The position that moved the book the most today'),
                      },
                      `${t(mover.today > 0 ? 'Top mover' : 'Top drag')} ${mover.symbol} ${signed(mover.today, 2)}`,
                    )
                  })(),
                  realizedTotals(realized, bucket.currency).count
                    ? (() => {
                        const done = realizedTotals(realized, bucket.currency)
                        return h(
                          'span',
                          {
                            className: 'tm-portfolio__realized' + (done.pnl === 0 ? '' : ' ' + trendClass(done.pnl)),
                            title: t('Cash from closed positions — {n} sales recorded in this browser', { n: done.count }),
                          },
                          `${t('realized')} ${signed(done.pnl, 2)}`,
                        )
                      })()
                    : null,
                  realizedTotals(realized, bucket.currency).count
                    ? h(
                        'button',
                        {
                          type: 'button',
                          className: 'tm-portfolio__realized tm-portfolio__realized--more',
                          'aria-expanded': showMonths ? 'true' : 'false',
                          title: t('Realized by month'),
                          onClick: () => setShowMonths((value) => !value),
                        },
                        showMonths ? t('Hide') : t('By month'),
                      )
                    : null,
                  trend
                    ? (() => {
                        const open = openSeries === bucket.currency;
                        const wide = open ? historyPoints(history[bucket.currency], 240, 48) : null;
                        const toggle = () => setOpenSeries(open ? null : bucket.currency);
                        return h(
                          'span',
                          {
                            className: 'tm-portfolio__trend' + (trend.change === 0 ? '' : ' ' + trendClass(trend.change)) + (open ? ' tm-portfolio__trend--open' : ''),
                            title: t('Change over the last {n} days, recorded while this panel was open', { n: trend.days }),
                            role: trendLine ? 'button' : null,
                            tabIndex: trendLine ? 0 : null,
                            'aria-expanded': trendLine ? (open ? 'true' : 'false') : null,
                            onClick: trendLine ? toggle : null,
                            onKeyDown: trendLine
                              ? (event) => {
                                  if (event.key !== 'Enter' && event.key !== ' ') return;
                                  event.preventDefault();
                                  toggle();
                                }
                              : null,
                          },
                          `${t('{n}d', { n: trend.days })} ${percent(trend.pct)}`,
                          trendLine
                            ? h(
                                'svg',
                                {
                                  viewBox: open ? '0 0 240 48' : '0 0 56 14',
                                  width: open ? 240 : 56,
                                  height: open ? 48 : 14,
                                  'aria-hidden': 'true',
                                  focusable: 'false',
                                },
                                h('polyline', { points: (wide || trendLine).points, fill: 'none', stroke: 'currentColor', strokeWidth: 1.2 }),
                              )
                            : null,
                        );
                      })()
                    : !trend && Array.isArray(history[bucket.currency]) && history[bucket.currency].length === 1
                      ? h(
                          'span',
                          {
                            className: 'tm-portfolio__trend tm-portfolio__trend--first',
                            // 「记录中…」 read like a spinner that never finished. The
                            // panel is not busy — it is waiting for tomorrow.
                            title: t('A trend needs two days of records; today is the first'),
                          },
                          t('trend from tomorrow'),
                        )
                      : null,
                )
              }),
              showMonths
                ? h(
                    'div',
                    { className: 'tm-realized-months' },
                    realizedMonths(realized)
                      .slice(0, 6)
                      .map((row) =>
                        h(
                          'div',
                          { key: row.month, className: 'tm-realized-months__row' },
                          h('span', { className: 'tm-realized-months__m' }, monthHeading(row.month, lang)),
                          h('span', { className: 'tm-realized-months__c' }, t('{n} sales', { n: row.count })),
                          h('span', { className: 'tm-realized-months__v ' + trendClass(row.total) }, signed(row.total, 2)),
                        ),
                      ),
                    h(
                      'div',
                      { className: 'tm-realized-months__acts' },
                      h('span', { className: 'tm-realized-months__note' }, t('Kept on this device only') + ' · ' + t('{n} sales', { n: realized.length })),
                      h(
                        'button',
                        {
                          className: 'tm-btn',
                          title: t('Download the ledger as a spreadsheet'),
                          onClick: () => {
                            // The BOM is added here, not by the saver: only the plain-text
                            // path gets one, and a sheet wants it.
                            saveTextFile(`realized-${new Date().toISOString().slice(0, 10)}.csv`, '\ufeff' + realizedCsv(realized), 'text/csv;charset=utf-8')
                          },
                        },
                        t('Download CSV'),
                      ),
                      h(
                        'button',
                        {
                          className: 'tm-btn' + (clearArmed ? ' tm-btn--danger' : ''),
                          title: t('Clear the realized ledger'),
                          onClick: () => {
                            // Two presses, because this deletes a record of money that
                            // nothing else keeps a copy of.
                            if (!clearArmed) {
                              setClearArmed(true)
                              window.setTimeout(() => setClearArmed(false), 4000)
                              return
                            }
                            setClearArmed(false)
                            clearRealized()
                          },
                        },
                        clearArmed ? t('Press again to clear') : t('Clear'),
                      ),
                    ),
                  )
                : null,
            )
          : null,
        rows.length && tagPool.length
          ? h(
              'div',
              { className: 'tm-tagrow' },
              h('button', { className: 'tm-chip' + (tagFilter ? '' : ' tm-chip--active'), onClick: () => setTagFilter('') }, `${t('All')} · ${rows.length}`),
              tagPool.map((tag) =>
                h('button', { key: tag, className: 'tm-chip' + (tagFilter === tag ? ' tm-chip--active' : ''), onClick: () => setTagFilter(tagFilter === tag ? '' : tag) }, `${tag} · ${tagCounts.get(tag)}`),
              ),
            )
          : null,
        rows.length
          ? h(
              'div',
              { className: 'tm-row tm-row--head' },
              // The header reuses the row's own markup and the row's own fixed
              // tracks, because that is the only way a label lands above the
              // numbers it names. Drawn as its own list it held five titles in a
              // four-column grid: 代码 wrapped under itself and every value ended
              // up one column left of its own heading.
              h(
                'div',
                { className: 'tm-row__main' },
                h('span', { className: 'tm-row__sym' }, sortHeader('symbol', t('Symbol'))),
                h('span', { className: 'tm-row__name' }, t('Name')),
              ),
              h(
                'div',
                { className: 'tm-row__quote' },
                sortHeader('price', t('Price')),
                sortHeader('change', t('Change')),
                sortHeader('changePct', t('Change %')),
                h('span', null, t('Time')),
              ),
              h('div', { className: 'tm-row__tools' }),
            )
          : null,
        rows.length
          ? h(
              'ul',
              { className: 'tm-list' },
              (() => {
                const filteredEmpty = rows.length > 0 && viewRows.length === 0
                // Grouping inserts a quiet label before each tag bucket and
                // disables moves (the stored order no longer matches the view).
                // 1.1: inside a bucket the day's movers lead — quotes missing
                // for a row sink within the bucket, stored order unchanged.
                const entries = []
                // 1.1: the bucket header carries its size ("核心仓 · 4") and, since
                // 1.2, folds the bucket away — a long watchlist should be able to
                // hide the half you are not looking at.
                const shares = dayShares(rows, costs)
                const drawRow = (item, index) =>
                  h(WatchRow, {
                    key: item.symbol,
                    earnings: earnings.data,
                    alert: alertOf(alerts, item),
                    stop: stopOf(stops, item),
                    item,
                    index,
                    count: navRows.length,
                    onOpen,
                    onRemove,
                    onFavorite,
                    onTag: setTagFilter,
                    cost: costOf(costs, item),
                    onSetCost: setCost,
                    onSell: sellOne,
                    onSetAlert: setAlert,
                    onSetStop: setStop,
                    weight: positionWeight(positionOf(item.quote, costOf(costs, item)), totals),
                    share: shares.get(String(item.symbol || '').toUpperCase()) || null,
                    nav: navRow === item,
                    onMove: sort || starOnly || tagFilter || groupOn ? null : onMove,
                  })
                if (groupOn) {
                  const labels = []
                  for (const item of viewRows) {
                    const label = groupLabelOf(item)
                    if (!labels.includes(label)) labels.push(label)
                  }
                  for (const label of labels) {
                    const size = viewRows.filter((item) => groupLabelOf(item) === label).length
                    const closed = collapsed.includes(label)
                    entries.push(
                      h(
                        'li',
                        { key: `group:${label}`, className: 'tm-list__group' },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'tm-list__groupbtn' + (closed ? ' tm-list__groupbtn--closed' : ''),
                            onClick: () => toggleGroup(label),
                            title: closed ? t('Show these rows') : t('Hide these rows'),
                            'aria-expanded': closed ? 'false' : 'true',
                          },
                          h('span', { className: 'tm-list__chev', 'aria-hidden': 'true' }, closed ? '\u25b8' : '\u25be'),
                          `${label} · ${size}`,
                        ),
                      ),
                    )
                    if (closed) continue
                    navRows.forEach((item, index) => {
                      if (groupLabelOf(item) === label) entries.push(drawRow(item, index))
                    })
                  }
                } else {
                  navRows.forEach((item, index) => entries.push(drawRow(item, index)))
                }
                return filteredEmpty ? [h(Empty, null, t('Nothing matches the current filters.'))] : entries
              })(),
            )
          : rows.length
            ? h(Empty, null, t('No favourites yet. Tap the star on a row to pin it here.'))
            : h(Empty, null, t('Your watchlist is empty. Use Search Stocks or the starter list below to add a stock.')),
      )
    }

    function StarterPool({ recommendations, onAdd, onOpen }) {
      const { t } = useT()
      if (!recommendations || !recommendations.ALL || !recommendations.ALL.length) return null
      return h(
        Card,
        {
          title: t('Starter list'),
          right: h('span', { className: 'tm-hint tm-hint--tiny' }, t('Tap a symbol to preview it; the plus adds it to your watchlist')),
        },
        h(
          'div',
          { className: 'tm-chips' },
          recommendations.ALL.flatMap((symbol) => [
            // The symbol itself previews the stock; the plus still adds it —
            // but the empty state means the user has nothing to lose by looking.
            h('button', {
              key: symbol,
              className: 'tm-chip',
              title: t('Open {symbol}', { symbol }),
              onClick: () => onOpen && onOpen({ symbol }),
            }, symbol),
            h('button', {
              key: `${symbol}+`,
              className: 'tm-chip tm-chip--add',
              title: t('Add to watchlist'),
              onClick: () => onAdd({ symbol }),
            }, '+'),
          ]),
        ),
      )
    }

    // -------------------------------------------------- browse the whole market
    const UNIVERSE_PAGE_SIZE = 100

    /**
     * Browsing, not searching. The page has exactly one search box (the one at the
     * top); this card is the directory of what is listed on the covered venues,
     * walked board by board, for discovering a stock whose name is not known yet.
     * It therefore carries no filter field of its own.
     */
    function UniverseBrowser({ onAdd, onOpen, owned, initialMarket }) {
      const { t } = useT()
      const [market, setMarket] = useState(MARKET_ORDER.includes(initialMarket) ? initialMarket : 'US')
      const [board, setBoard] = useState(null)
      const [page, setPage] = useState(1)
      const [boards, setBoards] = useState([])
      const [status, setStatus] = useState(null)
      const [result, setResult] = useState(null)
      const [loading, setLoading] = useState(false)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(false)

      useEffect(() => {
        let cancelled = false
        const controller = new AbortController()
        setLoading(true)
        const qs = `?market=${market}${board ? `&board=${encodeURIComponent(board)}` : ''}&page=${page}&size=${UNIVERSE_PAGE_SIZE}`
        apiGet(`/universe${qs}`, controller.signal)
          .then((value) => {
            if (cancelled || !value) return
            setResult(value)
            if (Array.isArray(value.boards) && value.boards.length) setBoards(value.boards)
            if (value.status) setStatus(value.status)
            setError(null)
          })
          .catch((err) => {
            if (!cancelled && err && err.name !== 'AbortError') setError(err)
          })
          .then(() => {
            if (!cancelled) setLoading(false)
          })
        return () => {
          cancelled = true
          controller.abort()
        }
      }, [market, board, page])

      const walkBoard = useCallback(() => {
        setBusy(true)
        setError(null)
        apiPost('/universe', { market, board })
          .then((value) => {
            if (value && value.status) setStatus(value.status)
          })
          .catch((err) => setError(err))
          .then(() => setBusy(false))
      }, [market, board])

      // A background walk reports progress through the status block only.
      const running = Boolean(status && status.refreshing)
      useEffect(() => {
        if (!running) return undefined
        const timer = setInterval(() => {
          apiGet(`/universe?market=${market}&page=1&size=1`)
            .then((value) => {
              if (value && value.status) setStatus(value.status)
            })
            .catch(() => {})
        }, 4000)
        return () => clearInterval(timer)
      }, [running, market])

      const rows = (result && result.rows) || []
      const pages = result && isNum(result.pages) ? result.pages : null
      const shown = pages ? Math.min(page, pages) : page
      // A feed without a published row count (the HK fallback list) pages until a
      // short page arrives, so "next" is offered while the page came back full.
      const pageSize = (result && isNum(result.size) && result.size) || UNIVERSE_PAGE_SIZE
      const canNext = pages ? shown < pages : rows.length >= pageSize
      const boardRows = boards.filter((b) => b.market === market)
      const loaded = status && status.counts ? status.counts[market] || 0 : 0
      const activeBoard = board || (boardRows[0] && boardRows[0].id) || null
      const boardMeta = boardRows.find((b) => b.id === activeBoard) || null

      return h(
        'div',
        { className: 'tm-universe' },
        h(
          'div',
          { className: 'tm-universe__bar' },
          h(
            'div',
            { className: 'tm-chips', role: 'group', 'aria-label': t('Market') },
            MARKET_ORDER.map((m) =>
              h(
                'button',
                {
                  key: m,
                  className: 'tm-chip' + (market === m ? ' tm-chip--active' : ''),
                  onClick: () => {
                    setMarket(m)
                    setBoard(null)
                    setPage(1)
                  },
                },
                t(MARKET_LABEL_KEY[m]),
              ),
            ),
          ),
          boardRows.length
            ? h(
                'div',
                { className: 'tm-chips', role: 'group', 'aria-label': t('Board') },
                boardRows.map((b) =>
                  h(
                    'button',
                    {
                      key: b.id,
                      className: 'tm-chip' + (activeBoard === b.id ? ' tm-chip--active' : ''),
                      title: b.complete ? t('Board fully loaded') : t('Board not fully loaded yet'),
                      onClick: () => {
                        setBoard(b.id)
                        setPage(1)
                      },
                    },
                    b.id + (b.total ? ` · ${b.total}` : ''),
                  ),
                ),
              )
            : null,
        ),
        h(
          'div',
          { className: 'tm-universe__tools' },
          h(
            'span',
            { className: 'tm-hint tm-hint--tiny' },
            t('{loaded} listings loaded · {board} page {page} of {pages} · {total} listed', {
              loaded: String(loaded),
              board: activeBoard || '—',
              page: String(shown),
              pages: String(pages || '—'),
              total: String((boardMeta && boardMeta.total) || (result && result.total) || '—'),
            }),
          ),
          h(
            'div',
            { className: 'tm-card__tools' },
            shown > 1 ? h('button', { className: 'tm-btn tm-btn--ghost', onClick: () => setPage(Math.max(1, shown - 1)) }, h(Icon, { name: 'up' }), t('Prev')) : null,
            canNext ? h('button', { className: 'tm-btn tm-btn--ghost', onClick: () => setPage(shown + 1) }, t('Next'), h(Icon, { name: 'down' })) : null,
            h('button', { className: 'tm-btn', onClick: walkBoard, disabled: busy || running }, h(Icon, { name: 'download' }), running ? t('Loading the whole board…') : t('Load entire board')),
          ),
        ),
        error ? h(ErrorNote, { error, onRetry: walkBoard }) : null,
        error && !rows.length
          ? h('div', { className: 'tm-hint' }, t('The listing feed is temporarily unavailable. Use the search box above — it covers the whole market — or press Load entire board to retry.'))
          : null,
        loading && !rows.length ? h(Spinner, { label: t('Loading listings…') }) : null,
        rows.length
          ? h(
              'ul',
              { className: 'tm-universe__list' },
              // A sticky head keeps the column meaning visible while paging
              // through a 100-row board; aria-hidden mirrors the watchlist head.
              h(
                'li',
                { className: 'tm-universe__row tm-universe__row--head', 'aria-hidden': 'true' },
                h('span', { className: 'tm-universe__sym' }, t('Code')),
                h('span', { className: 'tm-universe__name' }, t('Name')),
                h('span', { className: 'tm-universe__meta' }, t('Exchange')),
              ),
              rows.map((row) => h(UniverseRow, { key: row.symbol, row, onAdd, onOpen, owned })),
            )
          : null,
      )
    }

    function UniverseRow({ row, onAdd, onOpen, owned }) {
      const { t } = useT()
      const has = Boolean(owned && typeof owned.has === 'function' && owned.has(trackKey(row)))
      return h(
        'li',
        { className: 'tm-universe__row' },
        // The symbol doubles as the shortcut into the detail view — add it or
        // look at its chart, both start from the same browse list.
        onOpen
          ? h('button', { className: 'tm-universe__sym', type: 'button', title: t('Open {symbol}', { symbol: row.symbol }), onClick: () => onOpen({ symbol: row.symbol, market: row.market }) }, row.symbol)
          : h('span', { className: 'tm-universe__sym' }, row.symbol),
        h('span', { className: 'tm-universe__name' }, nameOf(row, row.symbol) + (row.nameZh && row.name && row.nameZh !== row.name ? ` · ${row.nameZh}` : '')),
        h('span', { className: 'tm-universe__meta' }, [row.market, row.exchange, row.industry && row.industry !== '-' ? row.industry : null].filter(Boolean).join(' · ')),
        h(
          'button',
          {
            className: 'tm-btn tm-btn--ghost',
            disabled: has,
            title: has ? t('Already in your watchlist') : t('Add to watchlist'),
            onClick: () => onAdd(row),
          },
          h(Icon, { name: has ? 'star' : 'plus' }),
          has ? t('Added') : t('Add'),
        ),
      )
    }

    /** Splits "AAPL 342.37 微跌…" into a bold ticker + the rest, so a wall of
     *  observation lines can be scanned by symbol instead of read as prose. */
    function observationNodes(line, key, onOpen) {
      const m = /^([A-Z][A-Z0-9.\-]{0,6})\b\s*/.exec(line)
      if (!m) return line
      // With an `onOpen` the leading ticker doubles as the shortcut into that
      // symbol's detail view — read the suggestion, click the code, look at
      // the chart. Without one it stays the plain bold chip.
      const ticker = onOpen
        ? h('button', { key: key + '-s', className: 'tm-brief__sym tm-brief__sym--go', type: 'button', onClick: () => onOpen({ symbol: m[1], market: 'US' }) }, m[1])
        : h('span', { key: key + '-s', className: 'tm-brief__sym' }, m[1])
      return [ticker, line.slice(m[0].length)]
    }

    function MoverTile({ label, text, tone }) {
      return h(
        'div',
        { className: 'tm-brief__mover' },
        h('span', { className: 'tm-brief__mover-k' }, label),
        h('span', { className: 'tm-brief__mover-v' + (tone ? ' ' + tone : '') }, text),
      )
    }

    /** `2026-11-06T…` → `20:19` (or `11/09 20:19` on an earlier day), local clock. */
    function briefWhen(iso) {
      const time = Date.parse(String(iso || ''))
      if (!Number.isFinite(time)) return null
      const d = new Date(time)
      const two = (n) => String(n).padStart(2, '0')
      const hm = `${two(d.getHours())}:${two(d.getMinutes())}`
      return d.toDateString() === new Date().toDateString() ? hm : `${two(d.getMonth() + 1)}/${two(d.getDate())} ${hm}`
    }

    /**
     * Save a plain-text result next to the browser's download folder. The brief
     * is the one thing here worth keeping for weeks, and a clipboard entry dies
     * with the next copy. Returns false when the host has no document/URL (the
     * offline tests run in exactly that shape).
     */
    function saveTextFile(name, text, mime = 'text/plain;charset=utf-8') {
      if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false
      if (typeof text !== 'string' || !text) return false
      // Some hosts stub `document` without a real anchor (the offline suite is
      // one), so the whole save is guarded: a failed download must never throw
      // inside a click handler.
      try {
        // An ICS file must not carry a BOM: stricter calendar parsers read it as part of the first token.
        const blob = new Blob([mime === 'text/plain;charset=utf-8' ? '\ufeff' + text : text], { type: mime })
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        if (!link || typeof link.click !== 'function') return false
        link.href = url
        link.download = name || 'export.txt'
        link.click()
        link.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 0)
        return true
      } catch (error) {
        return false
      }
    }
    function BriefCard({ brief, sectors, positions, held, board, editions, onRun, loading, error, aiAvailable, aiReason, onOpen }) {
      const [copied, setCopied] = useState(false)
      const [copiedAll, setCopiedAll] = useState(false)
      const { t, lang } = useT()
      return h(
        Card,
        {
          title: t('AI Watchlist Brief'),
          id: 'tm-brief-card',
          right: h(
            'div',
            { className: 'tm-card__tools' },
            // The full brief is worth pasting somewhere; the per-section copy
            // below only carries the checklist. Silent on failure: copying is a
            // convenience, not something the card depends on.
            brief
              ? h('button', {
                className: 'tm-btn tm-btn--ghost',
                type: 'button',
                title: t('Copy the whole brief as text'),
                onClick: () => {
                  const lines = briefLines(brief, positions, t, lang)
                  if (!lines.length) return
                  navigator.clipboard?.writeText(lines.join('\n')).then(() => {
                    setCopiedAll(true)
                    setTimeout(() => setCopiedAll(false), 1500)
                  }).catch(() => {})
                },
              }, copiedAll ? t('Copied') : t('Copy brief'))
              : null,
            brief
              ? h('button', {
                className: 'tm-btn tm-btn--ghost',
                type: 'button',
                title: t('Save the brief as a text file'),
                onClick: () => {
                  const lines = briefLines(brief, positions, t, lang)
                  if (!lines.length) return
                  saveTextFile(`brief-${new Date().toISOString().slice(0, 10)}.txt`, lines.join('\n'))
                },
              }, t('Save'))
              : null,
            // The ring exists so an earlier emphasis can be recalled without
            // paying for another run; the pager counts every kept edition.
            editions && editions.count > 1
              ? h('div', { className: 'tm-brief__pager' },
                h('button', {
                  className: 'tm-brief__page',
                  type: 'button',
                  disabled: editions.pos >= editions.count - 1,
                  title: t('An earlier edition of this brief'),
                  'aria-label': t('An earlier edition of this brief'),
                  onClick: editions.onOlder,
                }, '‹'),
                h('span', { className: 'tm-brief__pagenum' }, `${editions.count - editions.pos} / ${editions.count}`),
                h('button', {
                  className: 'tm-brief__page',
                  type: 'button',
                  disabled: editions.pos <= 0,
                  title: t('A newer edition of this brief'),
                  'aria-label': t('A newer edition of this brief'),
                  onClick: editions.onNewer,
                }, '›'))
              : null,
            // The rule-written edition needs no model, so the button stays live without
            // one; only an in-flight request blocks it.
            h('button', { className: 'tm-btn', onClick: onRun, disabled: loading }, loading ? t('Analysing…') : t('Generate Brief')),
          ),
        },
        // Only before the first brief: once one is on screen the "Rules only"
        // mark under the headline already says where it came from, and the raw
        // reason ("ctx.get('llm') is not registered") belongs behind the button,
        // not between the title and the numbers the reader came for.
        !aiAvailable && !brief
          ? h(
              'div',
              { className: 'tm-hint' },
              t('DeepSeek is not available in this DSH session, so Generate Brief writes a rule-based edition: the same counts, movers, volume and derived action list, with no model in the loop.'),
              aiReason ? h('div', { className: 'tm-hint__why' }, t('Reason: ') + aiReason) : null,
            )
          : null,
        // Pager state belongs to the reader's hand: an earlier edition is read
        // against the prices of its own moment, and must be labelled as such.
        editions && editions.pos > 0
          ? h('div', { className: 'tm-brief__older' },
            t('An earlier edition: the numbers were read at their own time.'),
            ' ',
            h('button', { className: 'tm-btn tm-btn--ghost', onClick: editions.onNewer }, t('Latest')))
          : null,
        error ? h(ErrorNote, { error, onRetry: onRun }) : null,
        // 1.1: a skeleton mirrors the finished card's shape (headline bar,
        // three stat cells, two list lines), so the panel never jumps when the
        // answer lands. The spinner text stays for assistive tech.
        loading
          ? h(
              'div',
              { className: 'tm-skeleton', role: 'status', 'aria-label': t('DeepSeek is reading your watchlist…') },
              h('div', { className: 'tm-skeleton__bar tm-skeleton__bar--wide' }),
              h('div', { className: 'tm-skeleton__stats' }, h('span'), h('span'), h('span')),
              h('div', { className: 'tm-skeleton__bar' }),
              h('div', { className: 'tm-skeleton__bar tm-skeleton__bar--dim' }),
            )
          : null,
        brief
          ? h(
              'div',
              { className: 'tm-brief' },
              h('p', { className: 'tm-brief__headline' }, brief.headline),
              // A brief the rules wrote must not read like a model's judgement:
              // the mark sits under the headline, before any number is read.
              brief.local
                ? h('p', {
                  className: 'tm-brief__local',
                  title: t('Written by the plugin from the same numbers; no model was involved.'),
                }, t('Rules only'))
                : null,
              // A brief whose numbers are hours old reads differently; the stamp
              // sits right under the headline so the age is never guessed.
              brief.generatedAt && briefWhen(brief.generatedAt)
                ? h('p', { className: 'tm-brief__when' },
                  t('Generated {time}', { time: briefWhen(brief.generatedAt) }),
                  // An old brief is still factual, but the numbers behind it
                  // have moved; the quiet hint points back at the button
                  // instead of silently aging in place.
                  Date.now() - Date.parse(brief.generatedAt) > 30 * 60 * 1000
                    ? h('span', { className: 'tm-brief__age' }, '　·　', t('The brief is over 30 minutes old; regenerate it before relying on the numbers.'))
                    : null,
                )
                : null,
              // 1.1: the board the model read (server-echoed); purely a colour
              // line — no claim is made about any single holding's trend.
              Array.isArray(sectors) && sectors.length
                ? h('p', { className: 'tm-brief__when tm-brief__sectors' },
                  t('Board context'),
                  '：',
                  sectors.slice(0, 6).map((sector, index) => h(
                    'span',
                    { key: sector.symbol || index, className: trendClass(sector.changePct) },
                    `${lang === 'zh' && sector.zh ? sector.zh : sector.symbol} ${(sector.changePct > 0 ? '+' : '')}${Number(sector.changePct).toFixed(1)}%`
                  )).reduce((all, span, index) => (index ? all.concat(' · ', span) : all.concat(span)), []),
                )
                : null,
              h(
                'div',
                { className: 'tm-brief__stats' },
                h(Cell, { label: t('Stocks tracked'), value: String(brief.stocksTracked) }),
                h(Cell, { label: t('Up'), value: String(brief.upCount), tone: 'tm-up' }),
                h(Cell, { label: t('Down'), value: String(brief.downCount), tone: 'tm-down' }),
              ),
              h(
                'div',
                { className: 'tm-brief__movers' },
                brief.strongestMover ? h(MoverTile, { label: t('Strongest mover'), text: brief.strongestMover, tone: 'tm-up' }) : null,
                brief.largestDecline ? h(MoverTile, { label: t('Largest decline'), text: brief.largestDecline, tone: 'tm-down' }) : null,
              ),
              Array.isArray(brief.unusualVolume) && brief.unusualVolume.length
                ? h(
                    'section',
                    { className: 'tm-brief__block' },
                    h('h4', { className: 'tm-brief__label' }, t('Unusual volume')),
                    h('p', { className: 'tm-brief__text' }, brief.unusualVolume.join(' · ')),
                  )
                : null,
              Array.isArray(brief.keyObservations) && brief.keyObservations.length
                ? h(
                    'section',
                    { className: 'tm-brief__block' },
                    h('h4', { className: 'tm-brief__label' }, t('Key observations')),
                    h(
                      'ul',
                      { className: 'tm-brief__list' },
                      brief.keyObservations.map((line, i) => h('li', { key: i }, observationNodes(line, String(i), onOpen))),
                    ),
                  )
                : null,
              (brief.suggestions || []).length
                ? h(
                    'section',
                    { className: 'tm-brief__block tm-brief__block--actions' },
                    h(
                      'h4',
                      { className: 'tm-brief__label' },
                      t('Action ideas'),
                      // One click turns the numbered list into shareable text;
                      // failures stay silent because copying is a convenience,
                      // not an action the list depends on.
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'tm-brief__copy',
                          title: t('Copy the suggestions as text'),
                          onClick: () => {
                            if (!Array.isArray(brief.suggestions)) return
                            if (!brief.suggestions.length) return
                            navigator.clipboard?.writeText(
                              [
                                // Paste keeps a bit of context so a checklist read
                                // without the panel still knows when it was written.
                                `${t('Action ideas')} · ${brief.generatedAt && briefWhen(brief.generatedAt) ? t('Generated {time}', { time: briefWhen(brief.generatedAt) }) : ''}`.trim(),
                                ...brief.suggestions.map((line, i) => `${i + 1}. ${line}`),
                              ].join('\n'),
                            ).then(() => {
                              setCopied(true)
                              setTimeout(() => setCopied(false), 1500)
                            }).catch(() => {})
                          },
                        },
                        copied ? t('Copied') : t('Copy'),
                      ),
                    ),
                    h(
                      'ol',
                      { className: 'tm-brief__actions' },
                      (brief.suggestions || []).map((line, i) => {
                        // A line that opens with a ticker is about that name;
                        // saying whether it is already held turns "watch this"
                        // into "this one touches your account". And every
                        // symbol line gets a hover chip with the facts the
                        // brief was read against, so the "why" is inspectable.
                        const lead = /^([A-Z][A-Z0-9.\-]{0,6})\b/.exec(line)
                        const owned = Boolean(lead && held instanceof Set && held.has(lead[1]))
                        // Only the exception is labelled. A line about a name on
                        // the board needs no tag — that is what the reader expects;
                        // a line about a name they do not track has to say so, or
                        // it reads as an instruction about their own account.
                        const listed = Boolean(lead && board instanceof Set && board.has(lead[1]))
                        const why = suggestionWhy(line, brief.meta && brief.meta.stocks, t)
                        return h(
                          'li',
                          { key: i },
                          h('span', { key: 'n', className: 'tm-brief__n' }, String(i + 1)),
                          owned
                            ? h('span', { key: 'h', className: 'tm-brief__hold', title: t('This idea concerns a position you hold') }, t('Held'))
                            : lead && !listed
                              ? h('span', { key: 'x', className: 'tm-brief__outside', title: t('A name you do not track: this came from the market data, not from your board.') }, t('Not on your watchlist'))
                              : null,
                          h('span', { key: 't', className: 'tm-brief__action-text' }, observationNodes(line, 'a' + i, onOpen)),
                          why
                            ? h('span', { key: 'w', className: 'tm-brief__why', title: why }, 'ⓘ')
                            : null,
                        )
                      }),
                    ),
                  )
                : h(
                    // An empty list is a real answer — silence reads as "the
                    // ladder broke". Saying "no condition" keeps the card
                    // honest about acting vs waiting.
                    'section',
                    { className: 'tm-brief__block tm-brief__block--actions' },
                    h('h4', { className: 'tm-brief__label' }, t('Action ideas')),
                    h('p', { className: 'tm-brief__text tm-brief__quiet' }, t('No condition for an action today — doing nothing is the plan.')),
                  ),
              (positions || []).length
                ? h(
                    'section',
                    { className: 'tm-brief__block tm-brief__block--own' },
                    h(
                      'h4',
                      { className: 'tm-brief__label' },
                      t('Your positions (local)'),
                      h('span', { className: 'tm-brief__own-note' }, t('computed from the cost basis on this device')),
                    ),
                    h(
                      'ul',
                      { className: 'tm-brief__list' },
                      capPositions(positions).shown.map((line, i) => h('li', { key: i }, observationNodes(line, 'own' + i, onOpen))),
                      capPositions(positions).hidden
                        ? h('li', { key: 'more', className: 'tm-brief__more' }, t('{n} more positions', { n: capPositions(positions).hidden }))
                        : null,
                    ),
                  )
                : null,
              h('p', { className: 'tm-disclaimer' }, t('These are watchlist stocks, not portfolio holdings. Not financial advice.')),
            )
          : h('div', { className: 'tm-hint' }, t('Generate a brief: what moved, where each stock stands, and which levels to watch next.')),
      )
    }

    // ------------------------------------------------------------------ status
    // ------------------------------------------------------------ session clock
    /**
     * US session phase from the wall clock in New York. The panel serves a
     * delayed research snapshot, so every card already stamps the print time —
     * the missing context is *which part of the trading day* those prints belong
     * to. Phases follow NYSE regular hours (09:30–16:00 ET) with the pre/post
     * windows some providers still publish into; weekends are closed.
     *
     * `closures` (optional) is the verified NYSE table from `GET /closures`: a
     * full-day row makes the day closed whatever the hour, and a row carrying a
     * `close` time (13:00 ET before Thanksgiving / Christmas) ends the regular
     * session early. Without the table the weekday-only answer stands, so a slow
     * or failed fetch degrades to the old chip instead of inventing a holiday.
     */
    function usSessionInfo(at, closures) {
      if (!(at instanceof Date) || Number.isNaN(at.getTime())) return null
      const parts = {}
      try {
        for (const p of new Intl.DateTimeFormat('en-US', {
          timeZone: 'America/New_York',
          hour12: false,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          weekday: 'short',
        }).formatToParts(at)) parts[p.type] = p.value
      } catch (_) {
        return null
      }
      // Some engines emit "24" for midnight under hour12:false — normalise it.
      const hourText = parts.hour === '24' ? '0' : parts.hour
      const clock = `${hourText.padStart(2, '0')}:${parts.minute}`
      const day = `${parts.year}-${parts.month}-${parts.day}`
      const list = Array.isArray(closures) ? closures : null
      const closure = list ? list.find((row) => row && row.date === day) || null : null
      if (parts.weekday === 'Sat' || parts.weekday === 'Sun') return { phase: 'closed', clock, closure }
      // A published full-day closure: no hour of the day is open or pre-market.
      if (closure && !closure.close) return { phase: 'closed', clock, closure }
      const minutes = Number(hourText) * 60 + Number(parts.minute)
      const earlyText = closure && closure.close ? String(closure.close) : null
      const earlyCut = earlyText ? Number(earlyText.slice(0, 2)) * 60 + Number(earlyText.slice(3, 5) || 0) : null
      const closeAt = Number.isFinite(earlyCut) && earlyCut > 0 ? earlyCut : 16 * 60
      if (minutes < 4 * 60) return { phase: 'closed', clock, closure }
      if (minutes < 9 * 60 + 30) return { phase: 'pre', clock, closure }
      if (minutes < closeAt) return { phase: 'open', clock, closure }
      if (minutes < 20 * 60) return { phase: 'post', clock, closure, earlyClose: closeAt < 16 * 60 }
      return { phase: 'closed', clock, closure }
    }

    /**
     * A small chip in the header: `● US open 14:23`. Recomputed every 30 s;
     * the NYSE closure table (full-day holidays and 13:00 ET early closes) is
     * fetched once per mount, so the chip can read `NYSE closed · 感恩节`
     * instead of claiming a live tape on Thanksgiving. A runtime without Intl
     * timezone support renders nothing rather than guessing a wrong phase.
     */
    function MarketClock() {
      const { t, lang } = useT()
      const [now, setNow] = useState(null)
      const closures = useAsync((signal) => apiGet('/closures?days=400', signal), [])
      useEffect(() => {
        setNow(new Date())
        const id = setInterval(() => setNow(new Date()), 30000)
        return () => clearInterval(id)
      }, [])
      const table = closures.data && Array.isArray(closures.data.closures) ? closures.data.closures : null
      const info = usSessionInfo(now, table)
      if (!info) return null
      const label = info.phase === 'open' ? t('NYSE open') : info.phase === 'pre' ? t('pre-market') : info.phase === 'post' ? t('after close') : t('NYSE closed')
      const named = info.closure ? (lang === 'zh' ? info.closure.nameZh : info.closure.name) : null
      const holiday = Boolean(info.closure && !info.closure.close)
      const early = info.earlyClose && info.closure ? String(info.closure.close) : null
      const hint = holiday
        ? t('New York {time} · NYSE holiday: {name}', { time: info.clock, name: named })
        : early
          ? t('New York {time} · early close at {close} ET: {name}', { time: info.clock, close: early, name: named })
          : t('New York {time} · regular hours 09:30–16:00 ET; NYSE holidays and early closes included', { time: info.clock })
      return h(
        'span',
        {
          className: 'tm-session tm-session--' + info.phase + (holiday ? ' tm-session--holiday' : ''),
          title: hint,
        },
        h('span', { className: 'tm-session__dot' }),
        label,
        holiday && named ? h('span', { className: 'tm-session__note' }, named) : null,
        early ? h('span', { className: 'tm-session__note' }, t('early close {close} ET', { close: early })) : null,
        h('span', { className: 'tm-session__clock' }, info.clock),
      )
    }

    /**
     * The status line answers "where does this panel keep its state". It used to
     * print the raw backend id — `file:<path>/market-cache.json` — which is a
     * machine path the reader cannot act on and which the ellipsis then cut in
     * half. The identifier stays in the tooltip and the popover; the line itself
     * says what kind of place it is.
     */
    function backendLabel(backend, t) {
      const raw = String(backend || '').trim()
      if (!raw) return '—'
      if (raw === 'memory') return t('memory only')
      if (raw === 'domain') return t('host storage')
      if (raw === 'file' || raw.startsWith('file:')) return t('local file')
      if (raw.startsWith('storage')) return t('host storage')
      return raw
    }

    function StatusStrip({ status, ai, watchlistBackend, cacheBackend }) {
      const { t } = useT()
      const [open, setOpen] = useState(false)
      const providers = (status && status.providers) || []
      const healthy = providers.filter((p) => p.healthy).length
      const active = providers.filter((p) => p.healthy).map((p) => p.id)
      const chains = (status && status.chains) || {}
      // Row 2 of the header is a single line: count pill on the left, this
      // summary right-aligned and ellipsised. The full string stays one hover
      // away (title) and is repeated inside the popover, so nothing is lost.
      const aiLabel = (() => {
        // ai.route is {provider, model} (or null) — interpolating it directly
        // printed "[object Object]".
        if (!ai) return '—'
        if (!ai.available) return t('unavailable')
        const route = ai.route
        if (!route) return t('ready')
        if (typeof route === 'string') return route
        const parts = [route.provider, route.model].filter(Boolean)
        return parts.length ? parts.join(' / ') : t('ready')
      })()
      const metaText = t('cache: {cache} · watchlist: {watchlist} · AI: {ai}', {
        cache: backendLabel(cacheBackend, t),
        watchlist: backendLabel(watchlistBackend, t),
        ai: aiLabel,
      })
      // The raw identifiers are what a support question actually needs, so they
      // stay one hover away rather than being dropped.
      const metaTitle = t('cache: {cache} · watchlist: {watchlist} · AI: {ai}', {
        cache: cacheBackend || '—',
        watchlist: watchlistBackend || '—',
        ai: aiLabel,
      })
      return h(
        'div',
        { className: 'tm-status' },
        h(
          'button',
          { className: 'tm-status__pill', onClick: () => setOpen(!open), title: t('Data source status') },
          h('span', { className: 'tm-dot' + (providers.length ? (healthy ? ' tm-dot--ok' : ' tm-dot--bad') : '') }),
          providers.length
            ? t('{ready}/{total} sources ready', { ready: healthy, total: providers.length })
            : t('no source reported'),
        ),
        h('span', { className: 'tm-status__meta', title: metaTitle }, metaText),
        open
          ? h(
              'div',
              { className: 'tm-status__pop' },
              active.length ? h('div', { className: 'tm-status__chain' }, active.join(' → ')) : null,
              providers.map((p) =>
                h(
                  'div',
                  { key: p.id, className: 'tm-status__row' },
                  h('span', { className: 'tm-dot' + (p.healthy ? ' tm-dot--ok' : ' tm-dot--bad') }),
                  h('span', { className: 'tm-status__name' }, `${p.label || p.id} (${p.id})`),
                  h(
                    'span',
                    { className: 'tm-status__stats' },
                    t('ok {ok} / fail {fail}', { ok: p.successes, fail: p.failures }) +
                      (p.cooldownRemainingMs ? t(' · cooling {seconds}s', { seconds: Math.round(p.cooldownRemainingMs / 1000) }) : ''),
                  ),
                  p.lastError ? h('span', { className: 'tm-status__err' }, p.lastError) : null,
                ),
              ),
              h(
                'div',
                { className: 'tm-status__row' },
                h('span', { className: 'tm-status__name' }, t('Chains')),
                h(
                  'span',
                  { className: 'tm-status__stats tm-status__chains' },
                  Object.keys(chains).map((k) => `${k}: ${(chains[k] || {}).primary || '—'}`).join(' · ') || '—',
                ),
              ),
              h('div', { className: 'tm-status__foot' }, metaText),
            )
          : null,
      )
    }

    // ------------------------------------------------------------------ detail
    function AiAnalysisSection({ symbol, analysis, loading, error, onRun, aiAvailable, aiReason, question, setQuestion, dataQuality }) {
      const { t } = useT()
      // 0.8.0: the grades are fresh / delayed / stale / historical / unknown —
      // `fresh` means "recent", it is never presented as a live quote, and any
      // other grade has to be labelled right above the prose.
      const recencyNote = (() => {
        const grade = dataQuality && dataQuality.grade
        if (!grade || grade === 'fresh') return null
        if (grade === 'delayed') return t('This analysis is based on delayed data.')
        if (grade === 'unknown') return t('The age of the data behind this analysis could not be established.')
        return t('This analysis is based on the last available data, not a live quote.')
      })()
      return h(
        Card,
        {
          title: t('AI Analysis'),
          right: h(
            'div',
            { className: 'tm-card__tools' },
            h('button', { className: 'tm-btn', onClick: onRun, disabled: loading || !aiAvailable }, loading ? t('Analysing…') : t('Ask DeepSeek')),
          ),
        },
        !aiAvailable
          ? h(
              'div',
              { className: 'tm-hint' },
              t('DeepSeek is not available in this DSH session.'),
              aiReason ? h('div', { className: 'tm-hint__why' }, t('Reason: ') + aiReason) : null,
            )
          : null,
        h(
          'div',
          { className: 'tm-ask' },
          h('input', {
            className: 'tm-input',
            value: question,
            placeholder: t('Optional question — context (price, candles, indicators, timestamp) is attached automatically'),
            onChange: (event) => setQuestion(event.target.value),
          }),
        ),
        error ? h(ErrorNote, { error, onRetry: onRun }) : null,
        recencyNote ? h('div', { className: 'tm-note tm-note--warn' }, recencyNote) : null,
        loading ? h(Spinner, { label: t('DeepSeek is analysing {symbol}…', { symbol }) }) : null,
        analysis
          ? h(
              'div',
              { className: 'tm-ai' },
              h('p', { className: 'tm-ai__summary' }, analysis.summary),
              h(
                'div',
                { className: 'tm-grid' },
                h(Cell, { label: t('Trend · short term'), value: analysis.trend.shortTerm }),
                h(Cell, { label: t('Trend · medium term'), value: analysis.trend.mediumTerm }),
                h(Cell, { label: t('Trend · long term'), value: analysis.trend.longTerm }),
                h(Cell, { label: t('Momentum'), value: analysis.momentum }),
                h(Cell, { label: t('Volume'), value: analysis.volume }),
              ),
              h('h4', { className: 'tm-ai__h' }, t('Support')),
              analysis.supportLevels.length ? h('div', { className: 'tm-levels' }, analysis.supportLevels.map((v, i) => h('span', { key: i, className: 'tm-level tm-level--sup' }, plain(v)))) : h('p', { className: 'tm-hint' }, t('Unavailable.')),
              h('h4', { className: 'tm-ai__h' }, t('Resistance')),
              analysis.resistanceLevels.length ? h('div', { className: 'tm-levels' }, analysis.resistanceLevels.map((v, i) => h('span', { key: i, className: 'tm-level tm-level--res' }, plain(v)))) : h('p', { className: 'tm-hint' }, t('Unavailable.')),
              h('h4', { className: 'tm-ai__h' }, t('Risk Factors')),
              analysis.riskFactors.length ? h('ul', { className: 'tm-list tm-list--plain' }, analysis.riskFactors.map((line, i) => h('li', { key: i }, line))) : h('p', { className: 'tm-hint' }, t('Unavailable.')),
              h('h4', { className: 'tm-ai__h' }, t('Key Observations')),
              analysis.keyObservations.length ? h('ul', { className: 'tm-list tm-list--plain' }, analysis.keyObservations.map((line, i) => h('li', { key: i }, line))) : h('p', { className: 'tm-hint' }, t('Unavailable.')),
            )
          : h('div', { className: 'tm-hint' }, t('Ask DeepSeek for a structured read of the trend, momentum, volume, support/resistance and risk of this stock. Values are supplied by the system; DeepSeek never fetches market data.')),
      )
    }

    /**
     * §27/§31 technical grid, as label/value pairs. Kept as a pure function so
     * the field mapping can be tested without a browser or a live provider.
     * @param {any} tech the §31 technical block
     * @param {(text: string) => string} [t] translator (defaults to English)
     */
    function technicalCells(tech, t, price) {
      if (!tech) return []
      const tr = typeof t === 'function' ? t : makeT('en')
      // A live price turns the 52-week extremes into actionable distance: how
      // far above/below the current price sits, not just where the band is.
      const tail = (label) => (isNum(price) && isNum(label) && label > 0 ? ` · ${percent(price / label - 1)}` : '')
      return [
        { label: 'MA20', value: plain(tech.ma20), title: tr('20-day simple moving average') },
        { label: 'MA50', value: plain(tech.ma50) },
        { label: 'MA200', value: plain(tech.ma200) },
        { label: 'RSI14', value: plain(tech.rsi14, 2), title: tr('Relative Strength Index, 14 periods') },
        { label: 'MACD', value: plain(tech.macd, 3) },
        { label: tr('MACD Signal'), value: plain(tech.macdSignal, 3) },
        { label: tr('MACD Histogram'), value: plain(tech.macdHistogram, 3) },
        { label: 'ATR14', value: plain(tech.atr14, 3), title: tr('Average True Range, 14 periods') },
        { label: tr('Volume Ratio (20D)'), value: isNum(tech.volumeRatio20d) ? plain(tech.volumeRatio20d, 2) + '×' : '—' },
        { label: tr('Trend alignment'), value: tr(tech.trendAlignment || '—') },
        { label: tr('52W High'), value: isNum(tech.high52w) ? plain(tech.high52w) + tail(tech.high52w) : '—', title: tr('Distance to 52W High') },
        { label: tr('52W Low'), value: isNum(tech.low52w) ? plain(tech.low52w) + tail(tech.low52w) : '—', title: tr('Distance to 52W Low') },
        { label: 'MA5', value: plain(tech.ma5) },
        { label: 'MA10', value: plain(tech.ma10) },
        { label: 'MA60', value: plain(tech.ma60) },
        { label: 'EMA12', value: plain(tech.ema12) },
        { label: 'EMA26', value: plain(tech.ema26) },
        { label: tr('Avg volume 20D'), value: volumeText(tech.volumeAverage20d) },
        { label: tr('Volatility 20D (ann.)'), value: isNum(tech.volatility20dAnnualizedPct) ? plain(tech.volatility20dAnnualizedPct, 2) + '%' : '—' },
      ]
    }

    /**
     * The technical grid as one readable line. Nineteen cells answer "what are
     * the numbers"; this answers "so what do they add up to" without pretending
     * to be a call: trend, stretch, distance from the high, and volume, in the
     * order a reader would check them. Returns '' when the block is empty, so a
     * row of symbols nobody has indicators for stays quiet.
     * @param {any} tech the §31 technical block
     * @param {number} price the last price, for the distance to the high
     * @param {(text: string, vars?: object) => string} [t] translator
     */
    function technicalDigest(tech, price, t) {
      if (!tech) return ''
      const tr = typeof t === 'function' ? t : makeT('en')
      const parts = []
      if (tech.trendAlignment === 'bullish') parts.push(tr('moving averages stacked up'))
      else if (tech.trendAlignment === 'bearish') parts.push(tr('stacked down'))
      else if (tech.trendAlignment) parts.push(tr('averages tangled'))
      if (isNum(tech.rsi14)) {
        const rsi = plain(tech.rsi14, 0)
        if (tech.rsi14 >= 70) parts.push(tr('RSI {v} stretched', { v: rsi }))
        else if (tech.rsi14 <= 30) parts.push(tr('RSI {v} washed out', { v: rsi }))
        else parts.push(tr('RSI {v}', { v: rsi }))
      }
      if (isNum(price) && isNum(tech.high52w) && tech.high52w > 0) {
        const below = (tech.high52w - price) / tech.high52w
        // A distance is not a change: no leading plus, or the line reads like a
        // gain when the number is the amount still missing.
        const gap = plain(Math.max(below, 0) * 100, 1) + '%'
        if (below <= 0.02) parts.push(tr('within {pct} of its 52-week high', { pct: gap }))
        else parts.push(tr('{pct} below its 52-week high', { pct: gap }))
      }
      if (isNum(tech.volumeRatio20d)) {
        const ratio = plain(tech.volumeRatio20d, 1) + '×'
        if (tech.volumeRatio20d >= 1.8) parts.push(tr('{n} normal volume', { n: ratio }))
        else if (tech.volumeRatio20d <= 0.6) parts.push(tr('{n} quiet volume', { n: ratio }))
      }
      return parts.join(' · ')
    }

    /** Whole days from `from` to `date` (`YYYY-MM-DD`); null when unparseable. */
    function daysBetween(date, from) {
      const a = Date.parse(`${String(from).slice(0, 10)}T00:00:00Z`)
      const b = Date.parse(`${String(date).slice(0, 10)}T00:00:00Z`)
      if (!Number.isFinite(a) || !Number.isFinite(b)) return null
      return Math.round((b - a) / 86400000)
    }

    /** `2026-11-09` → `11/09`, the compact form used next to a price. */
    function monthDay(date) {
      const parts = String(date || '').slice(0, 10).split('-')
      return parts.length === 3 ? `${parts[1]}/${parts[2]}` : String(date || '')
    }

    function sessionLabel(session, t) {
      // Feeds spell the session several ways ("pre", "pre-market", "before open"),
      // and a session we do not recognise must read as "not announced" rather than
      // as an invented hour.
      const key = String(session || '').toLowerCase().replace(/[\s_]+/g, '-')
      if (key === 'pre' || key === 'pre-market' || key === 'before-open' || key === 'before-market-open') return t('pre-market')
      if (key === 'post' || key === 'post-market' || key === 'after-hours' || key === 'after-close') return t('after close')
      return t('time not announced')
    }

    /** `2026-11-09` → `Mon` / `周一`, shown next to a compact date. */
    function weekdayLabel(date, lang) {
      const parsed = Date.parse(`${String(date || '').slice(0, 10)}T00:00:00Z`)
      if (!Number.isFinite(parsed)) return ''
      return new Date(parsed).toLocaleDateString(lang === 'zh' ? 'zh-CN' : 'en-US', { weekday: 'short', timeZone: 'UTC' })
    }

    /**
     * "Next earnings" strip for the detail view. The calendar endpoint answers a
     * window of dates, so the symbol is looked up in `bySymbol`; a miss renders
     * nothing rather than an empty card.
     */
    /**
     * The calendar route ships one date-ordered list; every caller here wants it
     * keyed by ticker. A map is one pass over the rows, and a window that still
     * carries its own `bySymbol` is honoured so this reads both builds.
     */
    function eventIndex(windowData) {
      if (!windowData) return {}
      if (windowData.bySymbol && typeof windowData.bySymbol === 'object') return windowData.bySymbol
      const index = {}
      const rows = Array.isArray(windowData.events) ? windowData.events : []
      for (const event of rows) {
        const key = String((event && event.symbol) || '').trim().toUpperCase()
        // The list is date-ordered, so the first row for a ticker is the nearest
        // one: a later row must not displace it.
        if (!key || index[key]) continue
        index[key] = event
      }
      return index
    }

    /** The next earnings event for one ticker, or null when the window has none. */
    function nextEarningsEvent(windowData, symbol) {
      const event = eventIndex(windowData)[String(symbol).toUpperCase()] || null
      if (!event) return null
      return { event, days: daysBetween(event.date, windowData.today || event.date) }
    }

    /**
     * The earnings day as a calendar entry. The calendar feed knows the session
     * ("before open" / "after close") but never a clock time, so this is an
     * all-day event and the session goes in the title — inventing 07:00 would be
     * the one thing worse than a date with no hour.
     */
    function earningsIcs(windowData, symbol, translator) {
      const found = nextEarningsEvent(windowData, symbol)
      if (!found) return null
      const tr = typeof translator === 'function' ? translator : makeT('en')
      const event = found.event
      const iso = String((event && event.date) || '').slice(0, 10)
      if (iso.length !== 10) return null
      const session = event.session ? sessionLabel(event.session, tr) : ''
      const estimate = event.epsForecast == null ? '' : `${tr('EPS est.')} ${money(event.epsForecast, 'USD')}`
      // The caller's symbol may arrive from a URL or a row key in either case.
      const code = String(symbol || 'stock').toUpperCase()
      const name = `earnings-${code.replace(/[^A-Za-z0-9.-]/g, '')}-${iso}.ics`
      const text = eventsIcs([
        {
          date: iso,
          type: 'earnings',
          title: `${code} ${tr('Next earnings')} ${iso}${session ? ` (${session})` : ''}`.trim(),
          impact: estimate || tr('a report lands all at once'),
        },
      ])
      return { name, text }
    }

    function nextEarnings(windowData, symbol, translator) {
      const found = nextEarningsEvent(windowData, symbol)
      if (!found) return null
      const tr = typeof translator === 'function' ? translator : makeT('en')
      const event = found.event
      const days = found.days
      const when = days === null ? '' : days <= 0 ? tr('today') : days === 1 ? tr('tomorrow') : tr('in {n} days', { n: days })
      const soon = days !== null && days >= 0 && days <= 7
      return h(
        'div',
        {
          className: 'tm-earn' + (soon ? ' tm-earn--soon' : ''),
          title: tr('A report lands all at once: the number, the guide and the reaction. The gap is usually decided after the close.'),
        },
        h('span', { className: 'tm-earn__label' }, tr('Next earnings')),
        h('span', { className: 'tm-earn__date' }, `${monthDay(event.date)} ${sessionLabel(event.session, tr)}`),
        when ? h('span', { className: 'tm-earn__when' }, when) : null,
        event.epsForecast == null ? null : h('span', { className: 'tm-earn__eps' }, `${tr('EPS est.')} ${money(event.epsForecast, 'USD')}${event.analysts ? ` · ${tr('{n} analysts', { n: event.analysts })}` : ''}`),
        h(
          'button',
          {
            className: 'tm-earn__ics',
            title: tr('Write the earnings day into your calendar as an all-day event'),
            onClick: () => {
              const built = earningsIcs(windowData, symbol, tr)
              if (built) saveTextFile(built.name, built.text, 'text/calendar;charset=utf-8')
            },
          },
          tr('Add to calendar'),
        ),
      )
    }

    /**
     * Ex-dividend countdown. The Market data cell already carries the date; what
     * a date cannot say is the rule that makes it actionable: shares bought on
     * or after that day do not carry the payment, and the price opens lower by
     * roughly it. Past dates stay silent — the cell still shows the history.
     */
    /**
     * The ex-dividend day as a calendar file. All-day on purpose: the date is the
     * rule, not a clock, and the reader's calendar decides when to remind.
     */
    function exDividendIcs(profile, symbol, translator) {
      const tr = typeof translator === 'function' ? translator : makeT('en')
      const at = profile && profile.exDividendDate
      if (!isNum(at)) return null
      const iso = new Date(at).toISOString().slice(0, 10)
      const name = `ex-dividend-${(symbol || 'stock').replace(/[^A-Za-z0-9.-]/g, '')}-${iso}.ics`
      const text = eventsIcs([
        {
          date: iso,
          type: 'dividend',
          title: `${symbol || ''} ${tr('Ex-dividend')} ${dateOfUtc(at)}`.trim(),
          impact: tr('own it before this day to collect'),
        },
      ])
      return { name, text }
    }

    function nextExDividend(profile, translator, symbol) {
      const tr = typeof translator === 'function' ? translator : makeT('en')
      const at = profile && profile.exDividendDate
      if (!isNum(at)) return null
      const when = relativeDayOf(at, tr)
      if (!when) return null
      return h(
        'div',
        {
          className: 'tm-earn',
          title: tr('Shares bought on or after this date do not carry the dividend, and the price opens lower by roughly the payment.'),
        },
        h('span', { className: 'tm-earn__label' }, tr('Ex-dividend')),
        h('span', { className: 'tm-earn__date' }, dateOfUtc(at)),
        h('span', { className: 'tm-earn__when' }, when),
        h('span', { className: 'tm-earn__eps' }, tr('own it before this day to collect')),
        h(
          'button',
          {
            className: 'tm-earn__ics',
            title: tr('Write the ex-dividend day into your calendar as an all-day event'),
            onClick: () => {
              // Shares bought on the day itself miss the payment and the price drops,
              // so this belongs on a calendar, not only in a countdown.
              const built = exDividendIcs(profile, symbol, tr)
              if (built) saveTextFile(built.name, built.text, 'text/calendar;charset=utf-8')
            },
          },
          tr('Add to calendar'),
        ),
      )
    }

    /**
     * The detail page answers "what happens to this name next", so the dated
     * events it knows are shown in the order they arrive — an ex-dividend
     * tomorrow outranks a report three weeks out — instead of the order the
     * code happens to call them in.
     */
    /**
     * The profile's sector, as the SPDR ETF that tracks it. A stock's day is
     * read against its group before it is read on its own: -1.2% is strength
     * when the group is down 2%, and weakness when the group is up 0.5%. The
     * label doubles as the i18n key (the dict already carries the sector
     * names used by the fund exposure table).
     */
    const SECTOR_ETF = {
      Technology: ['XLK', 'Technology'],
      'Communication Services': ['XLC', 'Communication services'],
      'Consumer Cyclical': ['XLY', 'Consumer cyclical'],
      'Consumer Defensive': ['XLP', 'Consumer defensive'],
      Energy: ['XLE', 'Energy'],
      'Financial Services': ['XLF', 'Financial services'],
      Healthcare: ['XLV', 'Healthcare'],
      Industrials: ['XLI', 'Industrials'],
      Utilities: ['XLU', 'Utilities'],
      'Basic Materials': ['XLB', 'Basic materials'],
      'Real Estate': ['XLRE', 'Real estate'],
    }

    /**
     * The detail page is reached from search as often as from the list, so it
     * has to answer "do I own this and at what price" without a trip back to
     * the watchlist. Zero shares is a placeholder, not a position.
     */
    function holdingBadge(cost) {
      if (!cost || !isNum(cost.shares) || cost.shares <= 0) return null
      if (!isNum(cost.price) || cost.price <= 0) return null
      return { shares: cost.shares, price: cost.price }
    }

    function sectorTileOf(profile) {
      const raw = profile && typeof profile.sector === 'string' ? profile.sector.trim() : ''
      if (!raw) return null
      const direct = SECTOR_ETF[raw]
      if (direct) return { symbol: direct[0], label: direct[1] }
      // The provider is not strict about case or spacing ("Financial services").
      const norm = raw.toLowerCase().replace(/[^a-z]/g, '')
      for (const [key, value] of Object.entries(SECTOR_ETF)) {
        if (key.toLowerCase().replace(/[^a-z]/g, '') === norm) return { symbol: value[0], label: value[1] }
      }
      return null
    }

    /**
     * Twenty sessions of a name against its sector. One day answers "what
     * happened"; the same window answers "is this name being bought inside a
     * moving group, or sold inside a falling one" — the difference between a
     * dip and a breakdown. Returns null unless BOTH series cover the window, so
     * a short chart never prints a comparison it cannot back.
     */
    function relativeStrength(stockBars, sectorBars, window = 20) {
      const closesOf = (bars) =>
        (Array.isArray(bars) ? bars : [])
          .map((bar) => (bar && isNum(bar.close) ? bar.close : null))
          .filter((close) => close !== null)
      const stock = closesOf(stockBars)
      const sector = closesOf(sectorBars)
      if (stock.length <= window || sector.length <= window) return null
      const pctOf = (series) => {
        const first = series[series.length - 1 - window]
        if (!(first > 0)) return null
        return ((series[series.length - 1] - first) / first) * 100
      }
      const stockPct = pctOf(stock)
      const sectorPct = pctOf(sector)
      if (!isNum(stockPct) || !isNum(sectorPct)) return null
      return { window, stockPct, sectorPct, gap: stockPct - sectorPct }
    }

    /**
     * The same comparison the header states as one number, drawn across the whole
     * window. A sector ETF at $80 beside a name at $400 is a picture of two
     * magnitudes, not of who led — so both closes are divided by each other per
     * date and the result is rebased to 100 at the first date the two series
     * actually share. Alignment is by calendar date, never by position in an
     * array: a holiday on one side must not slide the other one sideways.
     * Returns null when fewer than `minPoints` dates are shared, so a short chart
     * or a dead feed never prints a trend it cannot back.
     */
    function relativeAgainstBenchmark(stockBars, benchBars, minPoints = 15) {
      const dayOf = (bar) => {
        if (!bar) return null
        if (typeof bar.date === 'string' && bar.date.length >= 10) return bar.date.slice(0, 10)
        if (!isNum(bar.timestamp)) return null
        // Bars arrive in milliseconds; a shared day key is the only thing two
        // feeds with different session rules can agree on.
        const iso = new Date(bar.timestamp).toISOString()
        return typeof iso === 'string' && iso.length >= 10 ? iso.slice(0, 10) : null
      }
      const bench = new Map()
      for (const bar of Array.isArray(benchBars) ? benchBars : []) {
        const day = dayOf(bar)
        if (day && isNum(bar.close) && bar.close > 0) bench.set(day, bar.close)
      }
      if (!bench.size) return null
      // Keyed by day, last print wins: a feed that answers out of order, or a
      // daily request that carries an intraday tail, must still read as one
      // point per session with that session's close.
      const ratios = new Map()
      for (const bar of Array.isArray(stockBars) ? stockBars : []) {
        const day = dayOf(bar)
        if (!day || !isNum(bar.close) || bar.close <= 0) continue
        const other = bench.get(day)
        if (!(other > 0)) continue
        ratios.set(day, bar.close / other)
      }
      const days = [...ratios.keys()].sort()
      if (days.length < minPoints) return null
      const points = days.map((day) => ({ day, ratio: ratios.get(day) }))
      const base = points[0].ratio
      if (!(base > 0)) return null
      const index = points.map((point) => ({ day: point.day, value: (point.ratio / base) * 100 }))
      const last = index[index.length - 1]
      let high = -Infinity
      let low = Infinity
      for (const point of index) {
        if (point.value > high) high = point.value
        if (point.value < low) low = point.value
      }
      if (!Number.isFinite(high) || !Number.isFinite(low)) return null
      return { points: index, from: index[0].day, to: last.day, gap: last.value - 100, high, low }
    }


    /**
     * Drawn on a scale of its own, on purpose: 100 is where the two moved the
     * same, and the dashed line makes that visible instead of asking the reader
     * to subtract two axes. The window is printed in sessions and dates because a
     * benchmark feed that covers less than the chart above should say how far it
     * reaches rather than quietly shorten itself.
     */
    function BenchmarkRelative({ rel, tile }) {
      const { t } = useT()
      if (!rel || !Array.isArray(rel.points) || rel.points.length < 2 || !tile) return null
      const bench = `${t(tile.label)} · ${tile.symbol}`
      const width = 1000
      const height = 120
      const padTop = 10
      const padBottom = 10
      const low = Math.min(rel.low, 100)
      const high = Math.max(rel.high, 100)
      const span = high - low || 1
      const yOf = (value) => padTop + (1 - (value - low) / span) * (height - padTop - padBottom)
      const step = width / (rel.points.length - 1)
      const path = rel.points.map((point, i) => `${(i * step).toFixed(2)},${yOf(point.value).toFixed(2)}`).join(' ')
      // The verb already says which side led, so the number is the distance from
      // parity and carries no sign: "Lagged by -13.8%" reads as a double negative.
      const gapText = `${plain(Math.abs(rel.gap), 1)}%`
      const sessions = t('{n} sessions', { n: rel.points.length })
      const verdict =
        Math.abs(rel.gap) < 0.5
          ? t('Level with its sector over {n}', { n: sessions })
          : rel.gap > 0
            ? t('Led its sector by {gap} over {n}', { gap: gapText, n: sessions })
            : t('Lagged its sector by {gap} over {n}', { gap: gapText, n: sessions })
      return h(
        'div',
        { className: 'tm-relchart' },
        h(
          'div',
          { className: 'tm-relchart__head' },
          h('span', { className: 'tm-relchart__k' }, t('Against {bench}', { bench })),
          h('span', { className: 'tm-relchart__v ' + trendClass(rel.gap) }, verdict),
          h('span', { className: 'tm-relchart__w' }, `${monthDay(rel.from)} → ${monthDay(rel.to)}`),
        ),
        h(
          'svg',
          {
            className: 'tm-relchart__svg',
            viewBox: `0 0 ${width} ${height}`,
            preserveAspectRatio: 'none',
            role: 'img',
            'aria-label': t('{bench} relative line, {n} sessions, start 100, end {end}', {
              bench,
              n: rel.points.length,
              end: plain(rel.points[rel.points.length - 1].value, 1),
            }),
          },
          h('line', { className: 'tm-relchart__zero', x1: 0, x2: width, y1: yOf(100), y2: yOf(100) }),
          // The one number the reader needs to read this axis, printed on the
          // line itself rather than left to be inferred from the shape.
          h(
            'text',
            { className: 'tm-relchart__zero-tag', x: 994, y: Math.min(height - padBottom, yOf(100) + 13), textAnchor: 'end' },
            '100',
          ),
          h('polyline', { className: 'tm-relchart__line', points: path, fill: 'none' }),
        ),
        h(
          'p',
          {
            className: 'tm-relchart__note',
            title: t(
              'Both sides are rebased to 100 at the first date their closes share. The gap is a difference in closes over those dates — not a valuation, and not a recommendation.',
            ),
          },
          t('Both sides start at 100 · the dashed line is where the two moved the same'),
        ),
      )
    }

    function upcomingStrips(windowData, profile, symbol, translator) {
      const rows = []
      const found = nextEarningsEvent(windowData, symbol)
      if (found) rows.push({ days: found.days == null ? 9999 : found.days, node: nextEarnings(windowData, symbol, translator) })
      const exDiv = nextExDividend(profile, translator, symbol)
      if (exDiv) {
        const ms = epochOf(profile.exDividendDate)
        const days = ms ? Math.round((Math.floor(ms / 86_400_000) - Math.floor(Date.now() / 86_400_000))) : 9999
        rows.push({ days, node: exDiv })
      }
      rows.sort((a, b) => a.days - b.days)
      return rows.map((row) => row.node)
    }

    /**
     * Rating mix as proportional segments. Zero buckets are dropped rather than
     * drawn at zero width: an empty "sell" slice reads as "nobody sells", which
     * is a different claim from "nobody covers".
     */
    function ratingMix(ratings) {
      const trend = ratings && ratings.trend
      if (!trend || !isNum(trend.total) || trend.total <= 0) return null
      const buckets = [
        ['strongBuy', 'Strong buy'],
        ['buy', 'Buy'],
        ['hold', 'Hold'],
        ['sell', 'Sell'],
        ['strongSell', 'Strong sell'],
      ]
      const segments = buckets
        .map(([key, label]) => ({ key, label, count: isNum(trend[key]) ? trend[key] : 0 }))
        .filter((row) => row.count > 0)
        .map((row) => ({ ...row, pct: (row.count / trend.total) * 100 }))
      return segments.length ? { total: trend.total, segments } : null
    }

    /**
     * Grade changes worth reading. A "maintain" that kept the same grade is a
     * restatement — the firm re-signed its own number — so it stays out unless
     * the wording itself moved ("Buy" → "Strong Buy" is a real change even when
     * the action field says maintain). Old records age out after six months.
     */
    function ratingChanges(ratings, now) {
      const list = ratings && Array.isArray(ratings.changes) ? ratings.changes : []
      const at = isNum(now) ? now : Date.now()
      return list
        .filter((row) => row && row.firm && isNum(row.at))
        .filter((row) => row.action !== 'main' || (row.from && row.to && row.from !== row.to))
        .filter((row) => at - row.at <= 180 * 86_400_000)
        .sort((left, right) => right.at - left.at)
        .slice(0, 4)
        .map((row) => ({ ...row, days: Math.max(0, Math.round((at - row.at) / 86_400_000)) }))
    }

    /**
     * "Macro print" strip for the detail view. Only the releases inside the
     * next three days are worth a position-timing warning (the home card owns
     * the wider window); otherwise nothing renders, exactly like nextEarnings.
     */
    /**
     * The three-day strip and the seven-day note read the same local file: cutting
     * the shorter window out of the longer answer saves one request per detail page.
     */
    function macroWindow(payload, days) {
      if (!payload || typeof payload !== 'object' || !Array.isArray(payload.events)) return payload || null
      const events = payload.events.filter((event) => event && isNum(event.days) && event.days <= days)
      return Object.assign({}, payload, { events, count: events.length })
    }

    function nextMacro(windowData, translate) {
      const events = (windowData && windowData.events) || []
      const release = events.find((event) => event.days != null && event.days >= 0 && event.days <= 3 && !eventPassedOf(event))
      if (!release) return null
      const when = release.days === 0 ? translate('today') : release.days === 1 ? translate('tomorrow') : translate('in {n} days', { n: release.days })
      return h(
        'div',
        { className: 'tm-earn tm-earn--soon' },
        h('span', { className: 'tm-earn__label' }, translate('Macro print')),
        h('span', { className: 'tm-earn__date' }, `${translate(MACRO_KINDS[release.kind] || release.kind)} · ${monthDay(release.date)} · ${release.time} ET`),
        when ? h('span', { className: 'tm-earn__when' }, when) : null,
        release.ref ? h('span', { className: 'tm-earn__eps' }, release.ref) : null,
      )
    }

    function DetailView({ symbol, market, onBack, onOpen, aiAvailable, aiReason }) {
      const { ui, lang, t } = useT()
      const range = ui.range || '6mo'
      // Weekly bars only where they are legible; every other range keeps the
      // interval its range implies.
      const barSize = ui.barSize === 'week' && WEEKLY_RANGES[range] ? '1wk' : RANGE_INTERVAL[range] || '1d'
      const [tv, setTv] = useState(ui.tv)
      const [analysis, setAnalysis] = useState(null)
      const [analysisError, setAnalysisError] = useState(null)
      const [analysisMeta, setAnalysisMeta] = useState(null)
      const [analysing, setAnalysing] = useState(false)
      const [question, setQuestion] = useState('')

      // Index symbols leave the equity quote path: they carry a catalogue entry
      // with a localised name and, for rates, a unit ("4.86%" is a yield, not a
      // price). One filtered catalogue call answers that from any entry point --
      // a tile, a watchlist row, a search hit or a cross-link.
      const indexish = /^\^/.test(symbol) || /^DX-Y\.NYB$/i.test(symbol)
      const indexMeta = useAsync(
        (signal) => (indexish ? apiGet(`/indices?symbols=${encodeURIComponent(symbol)}`, signal) : Promise.resolve(null)),
        [symbol],
      )
      const indexRow = (() => {
        const list = indexMeta.data && Array.isArray(indexMeta.data.items) ? indexMeta.data.items : []
        return list.find((row) => String(row.symbol).toUpperCase() === symbol.toUpperCase()) || null
      })()
      const unit = indexRow && indexRow.unit ? String(indexRow.unit) : ''
      const indexName = indexRow ? (lang === 'zh' ? indexRow.nameZh || indexRow.name : indexRow.name) : null
      // One index quote for context: "up 1.2%" means little until you know the
      // market did 1.4% that day. Equities only — an index is its own benchmark.
      const benchmark = useAsync(
        (signal) => (indexish ? Promise.resolve(null) : apiGet('/indices?symbols=%5EGSPC', signal)),
        [symbol, indexish],
      )
      const benchmarkRow = (() => {
        const list = benchmark.data && Array.isArray(benchmark.data.items) ? benchmark.data.items : []
        return list.find((row) => String(row.symbol).toUpperCase() === '^GSPC') || null
      })()
      const benchmarkPct = benchmarkRow && benchmarkRow.quote && isNum(benchmarkRow.quote.changePct) ? benchmarkRow.quote.changePct : null
      const proxyFund = PROXY_ETF[String(symbol).toUpperCase()] || null

      // Search → detail is the fastest way to reach a new symbol, so the detail
      // head carries its own add/remove toggle. State reads from the same list
      // endpoint the home cards use — the button mirrors what is stored, and a
      // flip reloads it, so two open windows agree.
      const tracked = useAsync((signal) => apiGet('/watchlist', signal), [])
      const trackedRows = (tracked.data && tracked.data.items) || []
      const owned = trackedRows.some((row) => row.symbol === symbol)
      const [watchBusy, setWatchBusy] = useState(false)
      const toggleWatch = () => {
        if (watchBusy) return
        setWatchBusy(true)
        const call = owned
          ? request(`${'/watchlist/'}${encodeURIComponent(symbol)}`, { method: 'DELETE' })
          : apiPost('/watchlist', { symbol, market: hint })
        call
          .then(() => tracked.reload())
          .catch(() => {}) // a failed add leaves the toggle unchanged; bands keep their own error notes
          .finally(() => setWatchBusy(false))
      }

      // 1.1: tags label the saved row ("核心仓"/"观察"). Editing mirrors the
      // add/remove flow: one PATCH replaces the whole set, then the list is
      // reloaded so an open card and the detail editor agree.
      const trackedRow = trackedRows.find((row) => row.symbol === symbol) || null
      const [tagDraft, setTagDraft] = useState('')
      const [tagsBusy, setTagsBusy] = useState(false)
      const currentTags = trackedRow && Array.isArray(trackedRow.tags) ? trackedRow.tags : []
      // 1.1: typing matches the vocabulary the owner already uses on other rows
      // (native datalist — no extra request, no positioning code). The row being
      // edited never suggests its own current labels.
      const knownTags = useMemo(() => {
        const used = new Set(currentTags)
        const seen = []
        for (const row of trackedRows) {
          for (const tag of Array.isArray(row.tags) ? row.tags : []) {
            if (typeof tag === 'string' && tag.trim() && !used.has(tag) && !seen.includes(tag)) seen.push(tag)
          }
        }
        return seen.slice(0, 12)
      }, [trackedRows, currentTags.join('|')])
      const commitTags = (next) => {
        if (tagsBusy) return
        setTagsBusy(true)
        setTagDraft('')
        request(`${'/watchlist/'}${encodeURIComponent(symbol)}`, { method: 'PATCH', body: { tags: next } })
          .then(() => tracked.reload())
          .catch(() => {})
          .finally(() => setTagsBusy(false))
      }

      // The market is a *resolution hint*: a bare `BTC` is also a plausible US
      // ticker, so the server must be told which book the symbol came from.
      const hint = market || marketOfSymbol(symbol)
      // 1.2: the alert editor keeps both bounds as text drafts — a half-typed
      // number must not be coerced into a live bound on every keystroke. The
      // drafts follow the symbol and the stored alert, so ←/→ navigation lands
      // on the next name's own bounds instead of carrying the previous one over.
      const [alerts, setAlert] = useAlerts()
      const myAlert = alertOf(alerts, { symbol, market: hint })
      const [stops, setStop] = useStops()
      const myStop = stopOf(stops, { symbol, market: hint })
      // The armed plan is part of the same watch, so its draft follows it too:
      // navigating with arrow keys must not carry one symbol's stop onto the next.
      const storedKey = `${myAlert && myAlert.above != null ? myAlert.above : ''}|${myAlert && myAlert.below != null ? myAlert.below : ''}|${myAlert && myAlert.loss != null ? myAlert.loss : ''}|${myAlert && myAlert.move != null ? myAlert.move : ''}|${myStop && myStop.price != null ? myStop.price : ''}`
      const [alertAbove, setAlertAbove] = useState(() => (myAlert && myAlert.above != null ? String(myAlert.above) : ''))
      const [alertBelow, setAlertBelow] = useState(() => (myAlert && myAlert.below != null ? String(myAlert.below) : ''))
      const [alertLoss, setAlertLoss] = useState(() => (myAlert && myAlert.loss != null ? String(myAlert.loss) : ''))
      const [alertMove, setAlertMove] = useState(() => (myAlert && myAlert.move != null ? String(myAlert.move) : ''))
      const [alertStop, setAlertStop] = useState(() => (myStop && myStop.price != null ? String(myStop.price) : ''))
      useEffect(() => {
        setAlertAbove(myAlert && myAlert.above != null ? String(myAlert.above) : '')
        setAlertBelow(myAlert && myAlert.below != null ? String(myAlert.below) : '')
        setAlertLoss(myAlert && myAlert.loss != null ? String(myAlert.loss) : '')
        setAlertMove(myAlert && myAlert.move != null ? String(myAlert.move) : '')
        setAlertStop(myStop && myStop.price != null ? String(myStop.price) : '')
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [symbol, storedKey])
      // 1.2: the cost basis is the same kind of local note-to-self. Its drafts
      // follow the symbol too, so ←/→ never carries one position onto the next.
      const [costs, setCost] = useCosts()
      const myCost = costOf(costs, { symbol, market: hint })
      const costKey = `${myCost ? myCost.price : ''}|${myCost ? myCost.shares : ''}`
      const [costPrice, setCostPrice] = useState(() => (myCost ? String(myCost.price) : ''))
      // Selling belongs on the page you open to think about a name, not only on
      // the row back home: same pure function, same ledger, same preview.
      const [sellShares, setSellShares] = useState('')
      const [sellPrice, setSellPrice] = useState('')
      const [, addRealized] = useRealized()
      const [costShares, setCostShares] = useState(() => (myCost ? String(myCost.shares) : ''))
      useEffect(() => {
        setCostPrice(myCost ? String(myCost.price) : '')
        setCostShares(myCost ? String(myCost.shares) : '')
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [symbol, costKey])
      // 1.3: the plan this symbol has armed is read here too — a typed stop is
      // not an alarm until it is armed, and both the alert editor and the sizing
      // card must show the same state rather than guess it from the draft.
      const qs = `?market=${encodeURIComponent(hint)}`
      const quote = useAsync((signal) => apiGet(`/quote/${encodeURIComponent(symbol)}${qs}`, signal), [symbol, hint])
      const profile = useAsync((signal) => apiGet(`/profile/${encodeURIComponent(symbol)}${qs}`, signal), [symbol, hint])
      // SEC EDGAR (US only, keyless). The route answers with an empty metric list
      // for tickers that file no XBRL company facts, so a failure here is only
      // ever a transport problem.
      const fundamentals = useAsync((signal) => apiGet(`/fundamentals/${encodeURIComponent(symbol)}`, signal), [symbol])
      const earnings = useAsync((signal) => apiGet(`/earnings?days=21&symbol=${encodeURIComponent(symbol)}`, signal), [symbol])
      // Market-wide prints: the strip answers from the same seven-day window the
      // note uses, cut to three days locally — one request instead of two.
      // Headlines are context, not a number: an empty list just hides the card.
      const [newsToday, setNewsToday] = useState(() => {
        try {
          return window.localStorage.getItem('tm-news-today') === '1'
        } catch (err) {
          return false
        }
      })
      const toggleNewsToday = () =>
        setNewsToday((on) => {
          const next = !on
          try {
            window.localStorage.setItem('tm-news-today', next ? '1' : '0')
          } catch (err) {
            // Private mode: the filter still works, it just forgets.
          }
          return next
        })
      // A retry asks upstream again with `force`: the empty answer is usually
      // already cached, so a plain refetch would return the same nothing.
      const [newsTry, setNewsTry] = useState(0)
      const news = useAsync(
        (signal) => apiGet(`/news/${encodeURIComponent(symbol)}${qs}&limit=6${newsTry ? '&force=1' : ''}`, signal),
        [symbol, hint, newsTry],
      )
      const newsPayload = envelope(news.data)
      const newsRows = newsToday && Array.isArray(newsPayload) ? recentNews(newsPayload) : (Array.isArray(newsPayload) ? newsPayload : [])
      const newsReason = newsEmptyReason(newsPayload, newsRows, news.error)
      const chart = useAsync(
        (signal) =>
          apiGet(
            `/candles/${encodeURIComponent(symbol)}?range=${range}&interval=${barSize}&market=${encodeURIComponent(hint)}`,
            signal,
          ),
        [symbol, range, hint],
      )

      useEffect(() => {
        setTv(ui.tv)
      }, [ui.tv])
      useEffect(() => {
        setAnalysis(null)
        setAnalysisError(null)
      }, [symbol, lang])
      // Escape is the keyboard exit from the detail view. It must ignore
      // keystrokes that a control already claimed (a text field, a composition
      // session) and never fire while the AI panel is busy being typed into.
      useEffect(() => {
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          const node = event.target
          const tag = (node && node.tagName) || ''
          if (event.defaultPrevented || (node && node.isContentEditable)) return
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
          if (typeof onBack === 'function') {
            event.preventDefault()
            onBack()
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [onBack])

      // ←/→ walks the watchlist in stored order (wrapping both ends), so the
      // detail view doubles as a tile-by-tile scan of the holdings. Same guard
      // as Escape: fields, editable nodes and claimed events stay untouched.
      const detailedRows = trackedRows.map((row) => row.symbol)
      useEffect(() => {
        if (detailedRows.length < 2) return undefined
        const onWalk = (event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          const node = event.target
          const tag = (node && node.tagName) || ''
          if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (node && node.isContentEditable)) return
          const index = detailedRows.indexOf(symbol)
          if (index < 0 || typeof onOpen !== 'function') return
          event.preventDefault()
          const next = detailedRows[(index + (event.key === 'ArrowRight' ? 1 : -1) + detailedRows.length) % detailedRows.length]
          const row = trackedRows.find((entry) => entry.symbol === next) || null
          onOpen({ symbol: next, market: (row && row.market) || market || null })
        }
        window.addEventListener('keydown', onWalk)
        return () => window.removeEventListener('keydown', onWalk)
      }, [detailedRows.join('|'), symbol, onOpen, market])

      const data = envelope(quote.data)
      // Same rule as the watchlist row: mirror the provider's session stamp
      // rather than infer one from the wall clock.
      const ext = data && data.extended && isNum(data.extended.price) ? data.extended : null

      const company = envelope(profile.data) || {}
      // One sector ETF stands in for the group. Fetched only when the profile
      // names a sector we can map, so a fund or an unmapped industry costs
      // nothing and the line simply does not appear.
      const sectorTile = sectorTileOf(company)
      const sectorRow = useAsync(
        (signal) => (sectorTile ? apiGet(`/quotes?symbols=${sectorTile.symbol}`, signal) : Promise.resolve(null)),
        [symbol, sectorTile ? sectorTile.symbol : ''],
      )
      // The day line compares today; this series answers the same question over
      // a month, so the two can disagree and the reader sees both.
      const sectorSeries = useAsync(
        (signal) => (sectorTile ? apiGet(`/candles/${encodeURIComponent(sectorTile.symbol)}?range=6mo&interval=1d&market=US`, signal) : Promise.resolve(null)),
        [symbol, sectorTile ? sectorTile.symbol : ''],
      )
      const sectorQuote = Array.isArray(sectorRow.data) ? envelope(sectorRow.data[0]) : null
      const sectorPct = sectorQuote && isNum(sectorQuote.changePct) ? sectorQuote.changePct : null
      const sectorGap = sectorPct !== null && isNum(data && data.changePct) ? data.changePct - sectorPct : null
      // The macro table is a local file served by the host: this call costs no
      // upstream request, so the note can be available on every detail page.
      const macro = useAsync((signal) => apiGet('/macro?days=7', signal), [])
      const macroNote = macroWatchNote(macro.data, t)
      const macroSoon = { data: macroWindow(macro.data, 3), error: macro.error, loading: macro.loading }
      const [aboutOpen, setAboutOpen] = useState(false)
      const [digestCopied, setDigestCopied] = useState(false)
      // Whether the summary actually overflows is a question only the laid-out
      // box can answer: the same paragraph fits in three lines on a wide window
      // and needs ten on a narrow one. Measure it instead of guessing from the
      // character count, so the toggle never appears without something to open.
      const [aboutClamped, setAboutClamped] = useState(false)
      const aboutRef = useRef(null)
      useEffect(() => {
        setAboutOpen(false)
      }, [symbol, hint])
      useEffect(() => {
        if (aboutOpen) return
        const node = aboutRef.current
        if (!node) {
          setAboutClamped(false)
          return
        }
        setAboutClamped(node.scrollHeight - node.clientHeight > 1)
      }, [aboutOpen, symbol, hint, profile.data])

      // Sell-side consensus is a range, not a point: the card draws where the
      // mean and the current price sit inside the analysts' low–high band.
      const analysts = company.analysts || null
      const ratingLabel = (key) => {
        const label = { strong_buy: 'Strong buy', buy: 'Buy', hold: 'Hold', underperform: 'Underperform', sell: 'Sell' }[key]
        return label ? t(label) : key ? t(key) : t('No rating')
      }
      const signedPct = (value, digits = 1) => `${value > 0 ? '+' : ''}${plain(value, digits)}%`
      const title =
        quote.loading && !data
          ? symbol
          : indexName || nameOf(Object.assign({}, company, data, { symbol }), symbol)
      const technical = chart.data && chart.data.technical
      const tech = technical && technical.technical
      const levels = (technical && technical.levels) || null
      const bars = (chart.data && chart.data.data && chart.data.data.candles) || []
      // Same window, two series: the name's own bars are already loaded and the
      // sector ETF's came with the day line, so this comparison is free.
      const relStrength = relativeStrength(bars, sectorSeries.data && sectorSeries.data.data && sectorSeries.data.data.candles)
      // The benchmark bars came with the day line, so drawing the same comparison
      // across the window costs no request. It is drawn only on a daily chart: a
      // weekly bar and a daily close are two different sampling windows, and a
      // comparison between them would be an artefact of the sampling.
      const benchmarkBars = (sectorSeries.data && sectorSeries.data.data && sectorSeries.data.data.candles) || []
      const benchmarkRel = barSize === '1d' ? relativeAgainstBenchmark(bars, benchmarkBars) : null
      const spark = sparkPoints(bars)
      // Sizing is arithmetic on numbers already on screen: the price, the stop,
      // and the two figures the user types. Nothing here leaves the device.
      const SIZING_RISK = '1'
      const [sizing, setSizing] = useState(() => {
        try {
          const raw = window.localStorage.getItem('tm-sizing')
          const parsed = raw ? JSON.parse(raw) : null
          if (parsed && typeof parsed === 'object') {
            // The risk share is a habit of the account; the stop belongs to the
            // name. A draft saved for another symbol keeps the budget and drops
            // the stop rather than carrying a level from an unrelated price.
            const carried = parsed.symbol == null || String(parsed.symbol) === String(symbol)
            return {
              account: String(parsed.account == null ? '' : parsed.account),
              risk: String(parsed.risk == null ? SIZING_RISK : parsed.risk),
              stop: carried ? String(parsed.stop == null ? '' : parsed.stop) : '',
              carried,
            }
          }
        } catch (error) {}
        return { account: '', risk: SIZING_RISK, stop: '', carried: true }
      })
      useEffect(() => {
        try {
          window.localStorage.setItem('tm-sizing', JSON.stringify({ ...sizing, symbol }))
        } catch (error) {}
      }, [sizing.account, sizing.risk, sizing.stop, symbol])
      const sizingPrice = quote.data && isNum(quote.data.price) ? quote.data.price : null
      const sizingTech = tech || null
      const sizingSuggested = suggestStop(sizingPrice, sizingTech)
      const sizingTyped = Number(sizing.stop)
      const sizingStop = isNum(sizingTyped) && sizingTyped > 0 ? sizingTyped : sizingSuggested
      const sizingPlan = sizeFor(sizingPrice, sizingStop, Number(sizing.account), Number(sizing.risk))
      const sizingCurrency = (quote.data && quote.data.currency) || 'USD'
      // The share the money at risk is a fraction of is the same ratio sizeFor
      // already used to pick the share count, so recompute it from the plan's
      // own inputs instead of reading the typed field here.
      const sizingRiskShare = sizingPlan && Number(sizing.account) > 0 ? (sizingPlan.riskMoney / Number(sizing.account)) * 100 : null
      // The account field is the only number in this card the user has to make
      // up. They already keep positions here, and their size is known: it is
      // the same arithmetic the watchlist header prints, for this quote's own
      // currency only. No rate is invented — a second currency would be a
      // different account, not a bigger one.
      const sizingBook = (portfolioTotals(trackedRows, costs) || [])
        .find((bucket) => bucket.currency === sizingCurrency && bucket.count > 0 && bucket.value > 0) || null
      // The suggested stop is the one number on this card that comes from a
      // calculation the reader cannot do by hand, so show what it implies: how
      // many shares that distance would allow before the position exceeds their
      // own book. Only for an empty account field — once a size is typed the
      // four figures above already answer it, and two answers invite a dispute.
      const sizingBookShares = !sizing.account && isNum(sizingPrice) && isNum(sizingSuggested) && sizingSuggested > 0 && sizingSuggested < sizingPrice && sizingBook && sizingBook.value > 0
        ? Math.floor((sizingBook.value * Number(sizing.risk || 0) / 100) / (sizingPrice - sizingSuggested))
        : null
      // Which level the watch below offers: the number actually in the field, so
      // arming never watches a different price than the one the plan used. With
      // nothing typed that is still the suggestion — the card cannot arm a level
      // it has not calculated.
      const sizingArming = isNum(sizingTyped) && sizingTyped > 0 ? sizingTyped : sizingSuggested
      // A stop is a level on one name's price. The account and the risk share are
      // habits of the account and travel; a distance does not. So a draft that
      // was saved for a different symbol keeps its budget and loses its stop —
      // and says so, because an empty field with no explanation reads like a bug.
      const sizingCrossNote = sizing.carried === false && Boolean(sizing.account)
      // Only offered when the three inputs are known and the typed risk is
      // actually over that ceiling — a suggestion that agrees with the field is
      // noise, and the point here is the disagreement. The cap mirrors the
      // field's own `max`, so what the card offers is always something the input
      // will accept.
      const RISK_CAP_PCT = 100
      const sizingRiskCeiling = suggestRiskWithinPosition(sizingPrice, sizingStop, Number(sizing.account))
      const sizingRiskOver = isNum(sizingRiskCeiling) && Number(sizing.risk) > sizingRiskCeiling
      const epsRows = Array.isArray(company.earningsSurprises) ? company.earningsSurprises : []
      const epsScale = epsRows.reduce((max, row) => (isNum(row.surprisePct) ? Math.max(max, Math.abs(row.surprisePct)) : max), 0) || 1
      const epsBarWidth = (value, scale) => {
        if (!isNum(value) || !(scale > 0)) return '0%'
        const share = Math.max(4, Math.min(100, (Math.abs(value) / scale) * 100))
        return `${Math.round(share)}%`
      }
      const chartMeta = chart.data && chart.data.meta
      // 0.7.0: how much history the indicator block rests on.
      const quality = (chart.data && chart.data.technicalMeta && chart.data.technicalMeta.quality) || (technical && technical.quality) || null

      const runAnalysis = useCallback(() => {
        setAnalysing(true)
        setAnalysisError(null)
        apiPost(`/analyze/${encodeURIComponent(symbol)}`, { lang, market: hint, question: question.trim() || undefined })
          .then((value) => {
            // The route answers { symbol, analysis, meta }; tolerate a flattened
            // payload too so a future server change cannot blank the section.
            const result = value && value.analysis ? value.analysis : value && value.summary !== undefined ? value : null
            // 0.7.0: keep the recency verdict so the panel can label the answer.
            setAnalysisMeta(value && value.meta ? value.meta : null)
            setAnalysis(
              result || {
                summary: t('No summary was returned.'),
                trend: { shortTerm: t('Unavailable.'), mediumTerm: t('Unavailable.'), longTerm: t('Unavailable.') },
                momentum: t('Unavailable.'),
                volume: t('Unavailable.'),
                supportLevels: [],
                resistanceLevels: [],
                riskFactors: [],
                keyObservations: [],
              },
            )
          })
          .catch((error) => setAnalysisError(error))
          .then(() => setAnalysing(false))
      }, [symbol, question, lang, t])

      return h(
        'div',
        { className: 'tm-detail' },
        h(
          'div',
          { className: 'tm-detail__head' },
          h('button', { className: 'tm-btn tm-btn--ghost', onClick: onBack }, h(Icon, { name: 'back' }), t('Back')),
          // Keyboard-only affordance hint. Touch devices get none of these
          // shortcuts, so the hint hides itself on them (hover:none in CSS).
          detailedRows.length >= 2
            ? h(
                'span',
                { className: 'tm-detail__keys', title: t('Walk the watchlist with ←/→ · Esc goes back') },
                h('span', { className: 'tm-detail__kbd' }, '←'),
                h('span', { className: 'tm-detail__kbd' }, '→'),
                h('span', { className: 'tm-detail__kbd' }, 'Esc'),
              )
            : null,
          h(
            'div',
            { className: 'tm-detail__id' },
            h('h2', { className: 'tm-detail__title' }, title),
            h(
              'div',
              { className: 'tm-detail__sub' },
              h('span', { className: 'tm-badge' }, symbol),
              company.exchange || (data && data.exchange) ? h('span', null, company.exchange || data.exchange) : null,
              h('span', null, (data && data.currency) || company.currency || ''),
              company.industry ? h('span', null, company.industry) : null,
              holdingBadge(myCost)
                ? h(
                    'span',
                    {
                      className: 'tm-badge tm-badge--held',
                      title: t('A position: {shares} shares at a cost of {cost}'),
                    },
                    t('Holding {shares} @ {cost}', {
                      shares: plain(holdingBadge(myCost).shares, 0),
                      cost: money(holdingBadge(myCost).price, (data && data.currency) || company.currency || 'USD'),
                    }),
                  )
                : null,
            ),
            sectorTile && sectorPct !== null
              ? h(
                  'div',
                  {
                    className: 'tm-rel',
                    title: t('One sector ETF stands in for the group: the day move side by side, not a valuation call.'),
                  },
                  h('span', { className: 'tm-rel__k' }, t('Sector')),
                  h('span', { className: 'tm-rel__name' }, `${t(sectorTile.label)} · ${sectorTile.symbol}`),
                  h('span', { className: 'tm-rel__v ' + trendClass(sectorPct) }, percent(sectorPct)),
                  sectorGap === null
                    ? null
                    : Math.abs(sectorGap) < 0.05
                      ? h('span', { className: 'tm-rel__gap' }, t('In line with its sector'))
                      : h(
                          'span',
                          { className: 'tm-rel__gap ' + trendClass(sectorGap) },
                          sectorGap > 0
                            ? t('Ahead of its sector by {gap}', { gap: `${plain(Math.abs(sectorGap), 2)}pp` })
                            : t('Behind its sector by {gap}', { gap: `${plain(Math.abs(sectorGap), 2)}pp` }),
                        ),
                  // One day is a print; twenty sessions is a trend. Both sit on
                  // the same line so a name that fell today but led its group
                  // for a month reads as what it is.
                  relativePct(data && data.changePct, benchmarkPct) === null
                    ? null
                    : h(
                        'span',
                        {
                          className: 'tm-rel__rs ' + trendClass(relativePct(data.changePct, benchmarkPct)),
                          title: t("Today's move against the S&P 500 over the same session."),
                        },
                        t('today vs S&P {gap}', {
                          gap: `${relativePct(data.changePct, benchmarkPct) > 0 ? '+' : ''}${plain(relativePct(data.changePct, benchmarkPct), 2)}pp`,
                        }),
                      ),
                  relStrength === null
                    ? null
                    : h(
                        'span',
                        {
                          className: 'tm-rel__rs ' + trendClass(relStrength.gap),
                          title: t('Price change over {n} sessions against the sector ETF over the same window.', { n: relStrength.window }),
                        },
                        t('{n}d vs sector {gap}', {
                          n: relStrength.window,
                          gap: `${relStrength.gap > 0 ? '+' : ''}${plain(relStrength.gap, 1)}pp`,
                        }),
                      ),
                )
              : null,
            macroNote
              ? h(
                  'div',
                  {
                    className: 'tm-macro',
                    title: t('Macro releases land on the index first and on single names second.'),
                  },
                  h('span', { className: 'tm-macro__k' }, t('Macro day')),
                  h('span', { className: 'tm-macro__name' }, `${macroNote.title} · ${macroNote.when}`),
                  macroNote.detail ? h('span', { className: 'tm-macro__when' }, macroNote.detail) : null,
                  h('span', { className: 'tm-macro__impact' }, macroNote.impact),
                )
              : null,
          ),
          h(
            'div',
            { className: 'tm-detail__price' },
            h(
              'span',
              { className: 'tm-detail__last ' + toneOf(data && data.price, data && data.previousClose) },
              data && isNum(data.price) ? (unit ? plain(data.price, 2) + unit : money(data.price, data.currency)) : '—',
            ),
            h('span', { className: 'tm-detail__chg ' + (priced(data) ? trendClass(data.changePct) : '') }, priced(data) ? `${signed(data.change, 2)}  ${percent(data.changePct)}` : t('Data unavailable')),
            ext
              ? h(
                  'span',
                  { className: 'tm-detail__ext ' + trendClass(ext.changePct), title: t('Extended hours') },
                  `${sessionLabel(ext.session, t)} ${money(ext.price, data && data.currency)} · ${percent(ext.changePct)}${ext.at ? ` · ${clockOf(ext.at)}` : ''}`,
                )
              : null,
            spark
              ? h(
                  'span',
                  { className: 'tm-spark ' + (spark.up ? 'tm-up' : 'tm-down'), title: t('Last 20 sessions') },
                  h(
                    'svg',
                    { viewBox: '0 0 88 26', width: 88, height: 26, 'aria-hidden': 'true', focusable: 'false' },
                    h('polyline', {
                      points: spark.points,
                      fill: 'none',
                      stroke: 'currentColor',
                      'stroke-width': 1.5,
                      'stroke-linejoin': 'round',
                      'stroke-linecap': 'round',
                    }),
                  ),
                )
              : null,
            h(Freshness, { data }),
          ),
          h(
            'div',
            { className: 'tm-detail__actions' },
          proxyFund
            ? h(
                'button',
                {
                  className: 'tm-btn tm-btn--ghost',
                  title: t('Index levels are not tradable; open the closest ETF'),
                  onClick: () => onOpen({ symbol: proxyFund, market: 'US' }),
                },
                h(Icon, { name: 'chart' }),
                t('ETF {symbol}', { symbol: proxyFund }),
              )
            : null,
          h(
            'button',
            {
              className: 'tm-btn tm-btn--ghost',
              title: t('Copy this page as plain text'),
              onClick: () => {
                const lines = digestLines(
                  {
                    symbol,
                    name: company.name,
                    price: data && data.price,
                    unit,

                    change: data && data.change,
                    changePct: data && data.changePct,
                    currency: (data && data.currency) || company.currency,
                    ext,
                    position: positionOf(data, myCost),
                    exDividendDate: company.exDividendDate,
                  },
                  t,
                )
                if (!lines.length) return
                // Copying is a convenience: a blocked clipboard stays silent.
                navigator.clipboard?.writeText(lines.join('\n')).then(() => {
                  setDigestCopied(true)
                  setTimeout(() => setDigestCopied(false), 1500)
                }).catch(() => {})
              },
            },
            digestCopied ? t('Copied') : t('Copy summary'),
          ),
          h('button', { className: 'tm-btn tm-btn--ghost', onClick: () => { quote.reload(); profile.reload(); chart.reload() } }, h(Icon, { name: 'refresh' }), t('Refresh')),
          h(
            'button',
            {
              className: 'tm-btn' + (owned ? '' : ' tm-btn--active'),
              title: owned ? t('Remove from watchlist') : t('Add to watchlist'),
              disabled: watchBusy || !tracked.data,
              onClick: toggleWatch,
            },
            h(Icon, { name: 'star' }),
            owned ? t('Remove from watchlist') : t('Add to watchlist'),
          ),
          h('button', { className: 'tm-btn' + (tv ? ' tm-btn--active' : ''), onClick: () => { const next = !tv; setTv(next); setStore({ tv: next }) } }, 'TradingView'),          ),
        ),
        h(SourcesRow, {
          record: Object.assign({}, company, data || {}, {
            symbol,
            market: (data && data.market) || company.market,
            exchange: company.exchange || (data && data.exchange),
          }),
        }),
        quote.error ? h(ErrorNote, { error: quote.error, onRetry: quote.reload }) : null,
        owned
          ? h(
              'div',
              { className: 'tm-detail__tags' },
              h('span', { className: 'tm-detail__tags-k' }, t('Tags')),
              currentTags.map((tag) =>
                h(
                  'span',
                  { className: 'tm-detail__tag', key: tag },
                  tag,
                  h(
                    'button',
                    { className: 'tm-detail__tag-x', title: t('Remove this tag'), tabIndex: tagsBusy ? -1 : 0, disabled: tagsBusy, onClick: () => commitTags(currentTags.filter((entry) => entry !== tag)) },
                    '×',
                  ),
                ),
              ),
              h('input', {
                className: 'tm-detail__tag-add',
                list: 'tm-tag-suggestions',
                value: tagDraft,
                placeholder: t('Add a tag (press Enter)'),
                disabled: tagsBusy || currentTags.length >= 8,
                onChange: (event) => setTagDraft(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' && tagDraft.trim()) commitTags([...currentTags, tagDraft.trim()])
                },
              }),
              h(
                'datalist',
                { id: 'tm-tag-suggestions' },
                knownTags.map((tag) => h('option', { key: tag, value: tag })),
              ),
            )
          : null,

        h(
          'div',
          { className: 'tm-detail__alerts' },
          h('span', { className: 'tm-detail__tags-k' }, t('Price alert')),
          h(
            'label',
            { className: 'tm-alertfield' },
            h('span', { className: 'tm-alertfield__k' }, t('above')),
            h('input', {
              className: 'tm-alertfield__in',
              type: 'number',
              min: '0',
              step: '0.01',
              inputMode: 'decimal',
              value: alertAbove,
              placeholder: t('no bound'),
              onChange: (event) => setAlertAbove(event.target.value),
            }),
          ),
          h(
            'label',
            { className: 'tm-alertfield' },
            h('span', { className: 'tm-alertfield__k' }, t('below')),
            h('input', {
              className: 'tm-alertfield__in',
              type: 'number',
              min: '0',
              step: '0.01',
              inputMode: 'decimal',
              value: alertBelow,
              placeholder: t('no bound'),
              onChange: (event) => setAlertBelow(event.target.value),
            }),
          ),
          h(
            'label',
            { className: 'tm-alertfield' },
            h('span', { className: 'tm-alertfield__k' }, t('max loss')),
            h('input', {
              className: 'tm-alertfield__in',
              type: 'number',
              min: '0',
              max: '100',
              step: '1',
              inputMode: 'decimal',
              value: alertLoss,
              placeholder: t('no bound'),
              onChange: (event) => setAlertLoss(event.target.value),
            }),
          ),
          h(
            'label',
            { className: 'tm-alertfield' },
            h('span', { className: 'tm-alertfield__k' }, t('day move')),
            h('input', {
              className: 'tm-alertfield__in',
              type: 'number',
              min: '0',
              max: '100',
              step: '0.5',
              inputMode: 'decimal',
              value: alertMove,
              placeholder: t('no bound'),
              onChange: (event) => setAlertMove(event.target.value),
            }),
          ),
          // The fifth field is the plan this page armed from the sizing card. It
          // was the one thing on this page that could be seen but not edited: the
          // line above reports it, and saving here would silently leave it out —
          // a Save button next to a stated watch that does not write it. Same
          // store, same noun, same field shape as the row editor.
          h(
            'label',
            { className: 'tm-alertfield tm-alertfield--stop' },
            h('span', { className: 'tm-alertfield__k' }, t('stop (armed)')),
            h('input', {
              className: 'tm-alertfield__in',
              type: 'number',
              min: '0',
              step: '0.01',
              inputMode: 'decimal',
              value: alertStop,
              placeholder: t('No level'),
              'aria-label': `${symbol} ${t('stop (armed)')}`,
              onChange: (event) => setAlertStop(event.target.value),
            }),
          ),
          h(
            'button',
            {
              className: 'tm-btn tm-btn--ghost',
              onClick: () => {
                setAlert({ symbol, market: hint }, { above: alertAbove, below: alertBelow, loss: alertLoss, move: alertMove })
                setStop({ symbol, market: hint }, alertStop)
              },
            },
            t('Save alert'),
          ),
          myAlert || myStop
            ? h(
                'button',
                {
                  className: 'tm-btn tm-btn--ghost',
                  onClick: () => {
                    setAlert({ symbol, market: hint }, { above: null, below: null, loss: null, move: null })
                    setStop({ symbol, market: hint }, null)
                    setAlertAbove('')
                    setAlertBelow('')
                    setAlertLoss('')
                    setAlertMove('')
                    setAlertStop('')
                  },
                },
                t('Clear'),
              )
            : null,
          myAlert || myStop
            ? (() => {
                // The plan's watch is reported in the same line as a typed bound:
                // both are "this page will tell you when the price gets there",
                // and showing only one of them would make an armed stop look inert
                // on the very page where it was armed. Same merge the row uses.
                const watchedForDetail = myAlert || myStop
                  ? Object.assign({}, myAlert || {}, myStop ? { stop: myStop.price } : {})
                  : null
                const print = latestPrint(data) && latestPrint(data).price
                const hit = alertHit(print, myAlert, myStop) || lossHit(positionOf(data, myCost), myAlert) || moveHit(data, myAlert)
                // The bare word said a rule fired; this says which one, so the
                // reader does not have to open the editor to find out.
                const reason = hit ? firedRuleText(myAlert, myStop, print, positionOf(data, myCost), data, (data && data.currency) || company.currency, t) : ''
                return h(
                  'span',
                  { className: 'tm-alertstate' + (hit ? ' tm-alertstate--hit' : '') },
                  hit ? t('triggered') + (reason ? ` · ${reason}` : '') : alertBoundsText(watchedForDetail, t, (data && data.currency) || company.currency),
                )
              })()
            : h('span', { className: 'tm-alertstate' }, t('Local only — the quote you already load is what fires it.')),
        ),

        h(
          'div',
          { className: 'tm-detail__alerts' },
          h('span', { className: 'tm-detail__tags-k' }, t('Position')),
          h(
            'label',
            { className: 'tm-alertfield' },
            h('span', { className: 'tm-alertfield__k' }, t('cost')),
            h('input', {
              className: 'tm-alertfield__in',
              type: 'number',
              min: '0',
              step: '0.01',
              inputMode: 'decimal',
              value: costPrice,
              placeholder: t('price paid'),
              onChange: (event) => setCostPrice(event.target.value),
            }),
          ),
          h(
            'label',
            { className: 'tm-alertfield' },
            h('span', { className: 'tm-alertfield__k' }, t('shares')),
            h('input', {
              className: 'tm-alertfield__in',
              type: 'number',
              min: '0',
              step: 'any',
              inputMode: 'decimal',
              value: costShares,
              placeholder: t('share count'),
              onChange: (event) => setCostShares(event.target.value),
            }),
          ),
          h(
            'button',
            {
              className: 'tm-btn tm-btn--ghost',
              onClick: () => setCost({ symbol, market: hint }, { price: costPrice, shares: costShares }),
            },
            t('Save position'),
          ),
          myCost
            ? h(
                'button',
                {
                  className: 'tm-btn tm-btn--ghost',
                  onClick: () => {
                    setCost({ symbol, market: hint }, { price: null, shares: null })
                    setCostPrice('')
                    setCostShares('')
                  },
                },
                t('Clear'),
              )
            : null,
          myCost && isNum(myCost.shares)
            ? (() => {
                const preview = sellPosition(myCost, sellShares, sellPrice)
                const currency = (data && data.currency) || company.currency || 'USD'
                const fill = latestPrint(data) && latestPrint(data).price
                return h(
                  'span',
                  { className: 'tm-detail__sell' },
                  h(
                    'label',
                    { className: 'tm-alertfield' },
                    h('span', { className: 'tm-alertfield__k' }, t('Shares sold')),
                    h('input', {
                      className: 'tm-alertfield__in',
                      type: 'number',
                      min: '0',
                      step: 'any',
                      inputMode: 'decimal',
                      value: sellShares,
                      placeholder: String(myCost.shares),
                      'aria-label': `${symbol} ${t('Shares sold')}`,
                      onChange: (event) => setSellShares(event.target.value),
                    }),
                  ),
                  h(
                    'label',
                    { className: 'tm-alertfield' },
                    h('span', { className: 'tm-alertfield__k' }, t('Price sold')),
                    h('input', {
                      className: 'tm-alertfield__in',
                      type: 'number',
                      min: '0',
                      step: '0.01',
                      inputMode: 'decimal',
                      value: sellPrice,
                      placeholder: isNum(fill) ? fill.toFixed(2) : '',
                      'aria-label': `${symbol} ${t('Price sold')}`,
                      onChange: (event) => setSellPrice(event.target.value),
                    }),
                  ),
                  h(
                    'button',
                    {
                      className: 'tm-btn tm-btn--ghost',
                      disabled: !preview,
                      title: preview ? `${t('Realized')} ${signed(preview.entry.pnl, 2)} ${currency}` : t('Fill in both fields to see what the sale realizes'),
                      onClick: () => {
                        const result = sellPosition(myCost, sellShares, sellPrice)
                        if (!result) return
                        setCost({ symbol, market: hint }, result.cost || { price: null, shares: null })
                        addRealized(Object.assign({}, result.entry, { key: trackKey({ symbol, market: hint }), symbol, market: hint, currency }))
                        setCostPrice(result.cost ? String(result.cost.price) : '')
                        setCostShares(result.cost ? String(result.cost.shares) : '')
                        setSellShares('')
                        setSellPrice('')
                      },
                    },
                    t('Record the sale'),
                  ),
                  preview
                    ? h('span', { className: 'tm-row__sell-sum ' + trendClass(preview.entry.pnl) }, `${t('Realized')} ${signed(preview.entry.pnl, 2)}`)
                    : null,
                )
              })()
            : null,
          (() => {
            const held = positionOf(data, myCost)
            if (!held) return h('span', { className: 'tm-alertstate' }, t('Local only — value and open P&L use the quote loaded above.'))
            return h(
              'span',
              { className: 'tm-alertstate' + (held.pnl === 0 ? '' : ' ' + trendClass(held.pnl)) },
              `${t('Value')} ${money(held.value, held.currency)} · ${t('Open P&L')} ${signed(held.pnl, 2)}${held.pct === null ? '' : ` (${percent(held.pct)})`}${isNum(held.today) ? ` · ${t('today')} ${signed(held.today, 2)}` : ''} · ${t('Cost')} ${money(held.basis, held.currency)}${(() => {
                const income = dividendIncome(company, held)
                if (!income) return ''
                return ` · ${t('Annual dividends')} ${money(income.annual, income.currency)}${income.onCost === null ? '' : ` (${t('{pct} on cost', { pct: percent(income.onCost) })})`}`
              })()}`,
            )
          })(),
        ),

        h(
          'div',
          { className: 'tm-ranges' },
          RANGES.map((key) =>
            h(
              'button',
              { key, className: 'tm-range' + (key === range ? ' tm-range--active' : ''), onClick: () => setStore(saveViewPref({ range: key })) },
              RANGE_LABEL[key],
            ),
          ),
          WEEKLY_RANGES[range]
            ? h(
                'span',
                { className: 'tm-range__split' },
                ['day', 'week'].map((size) =>
                  h(
                    'button',
                    {
                      key: size,
                      className:
                        'tm-range tm-range--size' +
                        ((ui.barSize === 'week' ? 'week' : 'day') === size ? ' tm-range--active' : ''),
                      title: size === 'week' ? t('One bar per week') : t('One bar per day'),
                      onClick: () => setStore(saveViewPref({ barSize: size })),
                    },
                    size === 'week' ? 'W' : 'D',
                  ),
                ),
              )
            : null,
          chart.loading ? h('span', { className: 'tm-search__hint' }, t('loading bars…')) : null,
        ),
        indexRow && !proxyFund
          ? h('p', { className: 'tm-indexnote' }, t('Index levels are points on a scale, not a security — there is nothing to buy or sell here.'))
          : null,
        h(Card, { title: t('Chart') }, chart.error ? h(ErrorNote, { error: chart.error, onRetry: chart.reload }) : null, h(CandleChart, { candles: bars, series: technical && technical.series, interval: chart.data && chart.data.data && chart.data.data.interval, degraded: Boolean(chartMeta && chartMeta.degraded), read: technicalDigest(tech, data && data.price, t), cost: myCost && isNum(myCost.price) ? myCost.price : null }),
          benchmarkRel && sectorTile ? h(BenchmarkRelative, { rel: benchmarkRel, tile: sectorTile }) : null,
          chartMeta ? h(Freshness, { meta: chartMeta, compact: true }) : null),
        h(
          Card,
          { title: t('Position & risk'), right: h('span', { className: 'tm-card__meta' }, t('local only')) },
          h(
            'div',
            { className: 'tm-sizing' },
            h(
              'label',
              { className: 'tm-sizing__field' },
              h('span', { className: 'tm-sizing__k' }, t('account size')),
              h('input', { className: 'tm-sizing__in', type: 'number', min: 0, step: 100, value: sizing.account, placeholder: '10000', onChange: (event) => setSizing({ ...sizing, account: event.target.value }) }),
              // Offered only while the field is empty, and only in the currency
              // the quote itself trades in. The figure comes from the positions
              // already stored here, so it is a number the user can check
              // against their own book — not an estimate of one.
              !sizing.account && sizingBook
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'tm-btn tm-btn--ghost tm-sizing__fill',
                      onClick: () => setSizing({ ...sizing, account: String(Math.round(sizingBook.value)) }),
                    },
                    t('Use my positions ({amount})', { amount: money(sizingBook.value, sizingCurrency) }),
                  )
                : null,
            ),
            h(
              'label',
              { className: 'tm-sizing__field' },
              h('span', { className: 'tm-sizing__k' }, t('risk per trade (%)')),
              h('input', { className: 'tm-sizing__in', type: 'number', min: 0, max: RISK_CAP_PCT, step: 0.25, value: sizing.risk, placeholder: '1', onChange: (event) => setSizing({ ...sizing, risk: event.target.value }) }),
              // The one field on this card where a plausible number can be wrong
              // without anything refusing it. Offered only when the typed value
              // is above the ceiling, and naming both figures so the reader can
              // see why their number was too big.
              sizingRiskOver
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'tm-btn tm-btn--ghost tm-sizing__risk',
                      onClick: () => setSizing({ ...sizing, risk: String(sizingRiskCeiling) }),
                    },
                    t('The most this position can risk is {pct}%', { pct: String(sizingRiskCeiling) }),
                  )
                : null,
            ),
            h(
              'label',
              { className: 'tm-sizing__field' },
              h('span', { className: 'tm-sizing__k' }, t('stop price')),
              h('input', { className: 'tm-sizing__in', type: 'number', min: 0, step: 0.01, value: sizing.stop, placeholder: sizingSuggested ? String(sizingSuggested) : '—', onChange: (event) => setSizing({ ...sizing, stop: event.target.value }) }),
            ),
          ),
          sizingPlan
            ? h(
                'div',
                { className: 'tm-sizing__out' },
                h('div', { className: 'tm-sizing__cell' }, h('span', { className: 'tm-sizing__k' }, t('shares to buy')), h('span', { className: 'tm-sizing__v' }, String(sizingPlan.shares))),
                h('div', { className: 'tm-sizing__cell' }, h('span', { className: 'tm-sizing__k' }, t('position value')), h('span', { className: 'tm-sizing__v' }, money(sizingPlan.value, sizingCurrency))),
                h('div', { className: 'tm-sizing__cell' }, h('span', { className: 'tm-sizing__k' }, t('share of account')), h('span', { className: 'tm-sizing__v' }, percent(sizingPlan.sharePct))),
                h('div', { className: 'tm-sizing__cell' }, h('span', { className: 'tm-sizing__k' }, t('stop distance')), h('span', { className: 'tm-sizing__v' }, percent(sizingPlan.stopPct))),
              )
            : h('div', { className: 'tm-hint' }, t('Type an account size and a stop below the price to size the trade.')),
          // The plan answers how much you might lose, but never states it as a
          // number of money: "1% risk" is a rate, and rates are not what an
          // account is sized against. This says the cost in the reader's own
          // currency, from the same plan object the four figures above came from.
          sizingPlan && isNum(sizingPlan.riskMoney) && sizingPlan.riskMoney > 0
            ? h(
                'div',
                { className: 'tm-sizing__note' },
                t('If the plan is stopped out, this is what it costs: {amount} — {pct} of the account.', {
                  amount: money(sizingPlan.riskMoney, sizingCurrency),
                  pct: percent(sizingRiskShare),
                }),
              )
            : null,
          // A zero here reads like "buy nothing" when it actually means the
          // budget cannot reach one share at this stop distance. Say which of
          // the two inputs has to move.
          sizingPlan && sizingPlan.shares === 0
            ? h('div', { className: 'tm-sizing__note' }, t('The budget does not reach one share at this stop distance. Either risk more per trade, or take a tighter stop.'))
            : null,
          // The draft is per name: the budget carries over, the level does not.
          // Stated once, next to the field it explains, and only when something
          // was actually dropped — a note about nothing is noise.
          sizingCrossNote
            ? h('div', { className: 'tm-sizing__note' }, t('The account size carries over from your last plan; the stop price does not, because it belongs to another symbol.'))
            : null,
          sizingSuggested && !sizing.stop
            ? h(
                'div',
                { className: 'tm-sizing__note' },
                t('Suggested stop: {price} — two average ranges below the last print.', { price: money(sizingSuggested, sizingCurrency) }),
                // The distance is meaningless on its own; the share count is what
                // makes it a plan. Derived from the stored positions rather than a
                // typed account, which is why it appears only while that field is
                // empty.
                isNum(sizingBookShares) && sizingBookShares > 0
                  ? h(
                      'span',
                      { className: 'tm-sizing__hint' },
                      ` ${t('At that distance your positions would carry {shares}.', { shares: String(sizingBookShares) })}`,
                    )
                  : null,
                ' ',
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tm-btn tm-btn--ghost tm-sizing__use',
                    onClick: () => setSizing({ ...sizing, stop: String(sizingSuggested) }),
                  },
                  t('Use the suggested stop'),
                ),
                // A plan you never act on is arithmetic. The watch is armed for
                // this symbol alone and fires from the quote the page already
                // loads, so one click here turns the level into something that
                // will be reported — and it leaves the typed bounds untouched.
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tm-btn tm-btn--ghost tm-sizing__arm',
                    onClick: () => setStop({ symbol, market: hint }, sizingArming),
                  },
                  t('Watch this stop'),
                ),
              )
            : null,
          // The watch follows whatever level is actually in the field, so it has
          // to be offered when a stop was typed too — not only on the suggestion
          // line. It sits beside the cost figure because that is the number the
          // watch exists to protect. `!myStop` alone would read as false when the
          // store simply has no entry, so the absence is tested explicitly.
          !myStop && sizingPlan && isNum(sizingTyped) && sizingTyped > 0
            ? h(
                'div',
                { className: 'tm-sizing__note' },
                t('Arm this stop as a watch: {price}.', { price: money(sizingStop, sizingCurrency) }),
                ' ',
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tm-btn tm-btn--ghost tm-sizing__watch',
                    onClick: () => setStop({ symbol, market: hint }, sizingStop),
                  },
                  t('Watch this stop'),
                ),
              )
            : null,
          // The armed plan is stated as its own fact, and separately from the
          // suggestion: the field may hold a level the reader chose, and the
          // watch follows the field, not the calculation.
          myStop
            ? h(
                'div',
                { className: 'tm-sizing__note tm-sizing__note--armed' },
                t('Watching this stop: {price}. This panel, the list and the banner will say when the price reaches it.', { price: money(myStop.price, sizingCurrency) }),
                ' ',
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tm-btn tm-btn--ghost tm-sizing__unarm',
                    onClick: () => setStop({ symbol, market: hint }, null),
                  },
                  t('Stop watching'),
                ),
              )
            : null,
          // An old release wrote the suggested stop into the typed lower bound, so
          // a saved panel can hold that number without ever having been armed. It
          // is reported in the same words as any other level — one fact, one
          // sentence — instead of a second confirmation that describes the same
          // price as an alert and this card's watch differently.
          !myStop && myAlert && isNum(myAlert.below) && sizingPrice && myAlert.below < sizingPrice
            ? h(
                'div',
                { className: 'tm-sizing__note' },
                t('Arm this stop as a watch: {price}.', { price: money(myAlert.below, sizingCurrency) }),
                ' ',
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'tm-btn tm-btn--ghost tm-sizing__watch',
                    onClick: () => setStop({ symbol, market: hint }, myAlert.below),
                  },
                  t('Watch this stop'),
                ),
              )
            : null,
          h('div', { className: 'tm-fund__note' }, t('One entry, no adds: the number answers how many shares keep a stop-out inside the amount you set.')),
        ),
        ...upcomingStrips(earnings.data, company, symbol, t),
        nextMacro(macroSoon.data, t),

        fundamentals.data && fundamentals.data.metrics.length
          ? h(
              Card,
              {
                title: t('Fundamentals (SEC EDGAR)'),
                right: fundamentals.data.filed
                  ? h('span', { className: 'tm-card__meta' }, `${t('as filed')} ${fundamentals.data.filed}${fundamentals.data.form ? ` · ${fundamentals.data.form}` : ''}`)
                  : null,
              },
              h(
                'div',
                { className: 'tm-fund' },
                fundamentals.data.metrics.map((metric) =>
                  h(
                    'div',
                    {
                      key: metric.key,
                      className: 'tm-fund__row',
                      title: `${metric.concept} · ${metric.period.end}${metric.period.form ? ` · ${metric.period.form}` : ''}${metric.annual ? ` · ${t('annual')}` : ` · ${t('quarter')}`}`,
                    },
                    h('span', { className: 'tm-fund__label' }, t(metric.label)),
                    h('span', { className: 'tm-fund__value' }, metric.unit === 'shares' ? volumeText(metric.value) : compactMoney(metric.value, 'USD')),
                    metric.yoy == null ? h('span', { className: 'tm-fund__yoy' }, '') : h('span', { className: 'tm-fund__yoy ' + trendClass(metric.yoy * 100) }, percent(metric.yoy * 100)),
                  ),
                ),
              ),
              h('div', { className: 'tm-fund__note' }, t('Source: SEC EDGAR company facts. Each row is the latest period of one kind — annual or quarterly — and the percentage is that same period a year earlier.')),
            )
          : fundamentals.error
            ? h(Card, { title: t('Fundamentals (SEC EDGAR)') }, h(ErrorNote, { error: fundamentals.error, onRetry: fundamentals.reload }))
            : null,

        tv
          ? h(
              Card,
              { title: t('TradingView (external embed)') },
              h('div', { className: 'tm-hint' }, t("Embedded third-party chart. Values shown here are TradingView's own and are not used by Trading Mode analytics.")),
              h('iframe', {
                className: 'tm-frame',
                src: `https://s.tradingview.com/widgetembed/?symbol=${encodeURIComponent(tradingViewSymbol(Object.assign({ symbol }, data, company)))}&interval=60&theme=light&style=1&hidesidetoolbar=0&locale=${lang}`,
                title: 'TradingView',
                allowFullScreen: true,
              }),
            )
          : null,

        h(
          'div',
          { className: 'tm-columns' },
          h(
            Card,
            { title: t('Market Data') },
            h(
              'div',
              { className: 'tm-grid' },
              h(Cell, { label: t('Open'), value: money(data && data.open, data && data.currency) }),
              h(Cell, { label: t('High'), value: money(data && data.high, data && data.currency) }),
              h(Cell, { label: t('Low'), value: money(data && data.low, data && data.currency) }),
              h(Cell, { label: t('Previous Close'), value: money(data && data.previousClose, data && data.currency) }),
              h(Cell, { label: t('Volume'), value: volumeText(data && data.volume) }),
              h(Cell, { label: t('Timestamp'), value: data ? dateTimeOf(data.timestamp) : '—' }),
              h(Cell, { label: t('Data source'), value: (data && data.source) || '—' }),
              h(Cell, { label: t('Freshness'), value: data ? ((quote.data && quote.data.stale) ? t('Last available data') : t('Data may be delayed')) : '—' }),
              company.marketCap ? h(Cell, { label: t('Market cap'), value: volumeText(company.marketCap), title: String(company.marketCap) }) : null,
              isNum(company.peRatio) ? h(Cell, { label: t('P/E'), value: plain(company.peRatio, 2) }) : null,
              isNum(company.dividendYield) ? h(Cell, { label: t('Dividend yield'), value: `${plain(company.dividendYield, 2)}%` }) : null,
              isNum(company.dividendRate) ? h(Cell, { label: t('Annual dividend'), value: money(company.dividendRate, company.currency || 'USD') }) : null,
              isNum(company.exDividendDate)
                ? h(Cell, {
                    label: t('Ex-dividend'),
                    value: (() => {
                      const day = dateOfUtc(company.exDividendDate)
                      const when = relativeDayOf(company.exDividendDate, t)
                      return when ? `${day} · ${when}` : day
                    })(),
                  })
                : null,
              isNum(company.expenseRatio) ? h(Cell, { label: t('Expense ratio'), value: `${plain(company.expenseRatio, 2)}%` }) : null,
              company.fundFamily ? h(Cell, { label: t('Fund family'), value: company.fundFamily }) : null,
            ),
            (() => {
              const about = String(company.description || '').trim()
              const facts = [
                company.sector ? [t('Sector'), company.sector] : null,
                company.industry ? [t('Industry'), company.industry] : null,
                company.country ? [t('Country'), company.country] : null,
              ].filter(Boolean)
              const site = siteOf(company.website)
              if (!facts.length && !site && !about) return null
              return h(
                'div',
                { className: 'tm-about' },
                facts.length || site
                  ? h(
                      'div',
                      { className: 'tm-about__facts' },
                      facts.map((pair) =>
                        h(
                          'span',
                          { className: 'tm-about__fact', key: pair[0] },
                          h('span', { className: 'tm-about__k' }, pair[0]),
                          pair[1],
                        ),
                      ),
                      site
                        ? h(
                            'span',
                            { className: 'tm-about__fact' },
                            h('span', { className: 'tm-about__k' }, t('Website')),
                            h(
                              'a',
                              {
                                className: 'tm-about__link',
                                href: company.website,
                                target: '_blank',
                                rel: 'noopener noreferrer',
                              },
                              site,
                            ),
                          )
                        : null,
                    )
                  : null,
                about
                  ? h(
                      'p',
                      {
                        ref: aboutRef,
                        className: 'tm-desc' + (aboutOpen ? ' tm-desc--open' : ' tm-desc--clamp'),
                      },
                      about,
                    )
                  : null,
                aboutClamped || aboutOpen
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'tm-about__more',
                        onClick: () => setAboutOpen(!aboutOpen),
                      },
                      t(aboutOpen ? 'Show less' : 'Show more'),
                    )
                  : null,
              )
            })(),
          ),
          company.holdings && company.holdings.length
            ? h(
                Card,
                {
                  title: t('Top holdings'),
                  right: h('span', { className: 'tm-card__meta' }, t('weights in percent of the fund')),
                },
                h(
                  'div',
                  { className: 'tm-holdings' },
                  (() => {
                    const max = Math.max(...company.holdings.map((item) => item.weight || 0), 0.0001)
                    return company.holdings.map((item) => {
                      const bar = `${Math.max(3, Math.round(100 * (item.weight || 0) / max))}%`
                      const meta = `${item.name}${item.symbol ? ` · ${item.symbol}` : ''} · ${plain(item.weight || 0, 2)}%`
                      return h(
                        item.symbol && onOpen ? 'button' : 'div',
                        {
                          key: item.symbol || item.name,
                          ...(item.symbol && onOpen
                            ? { type: 'button', className: 'tm-hold tm-hold--link', title: meta, onClick: () => onOpen({ symbol: item.symbol, market: 'US' }) }
                            : { className: 'tm-hold' }),
                        },
                        item.symbol ? h('span', { className: 'tm-hold__sym' }, item.symbol) : null,
                        h('span', { className: 'tm-hold__name' }, item.name),
                        h('span', { className: 'tm-hold__bar', 'aria-hidden': 'true' }, h('span', { className: 'tm-hold__fill', style: { width: bar } })),
                        h('span', { className: 'tm-hold__w' }, item.weight == null ? '—' : `${plain(item.weight, 2)}%`),
                      )
                    })
                  })(),
                ),
              )
            : null,
          company.sectors && company.sectors.length
            ? h(
                Card,
                {
                  title: t('Sector exposure'),
                  right: h('span', { className: 'tm-card__meta' }, t("share of the fund's assets by sector")),
                },
                h(
                  'div',
                  { className: 'tm-sectors' },
                  company.sectors.map((item) =>
                    h(
                      'div',
                      { key: item.key || item.name, className: 'tm-sector', title: `${t(item.name)} · ${plain(item.weight, 2)}%` },
                      h('span', { className: 'tm-sector__name' }, t(item.name)),
                      // Sectors are shares of one whole, so the bar is drawn to
                      // scale rather than rescaled to the largest slice — a 40%
                      // tech weight should look like 40% of the fund.
                      h('span', { className: 'tm-sector__bar', 'aria-hidden': 'true' }, h('span', { className: 'tm-sector__fill', style: { width: `${Math.max(1.5, Math.min(100, isNum(item.weight) ? item.weight : 0))}%` } })),
                      h('span', { className: 'tm-sector__w' }, `${plain(item.weight, 2)}%`),
                    ),
                  ),
                ),
              )
            : null,
          news.error || Array.isArray(newsPayload)
            ? h(
                Card,
                {
                  // An empty feed is one sentence, not a column: without this the
                  // grid stretched it to the height of the market-data card and
                  // left half a screen of bordered nothing.
                  className: 'tm-card--news' + (newsRows.length ? '' : ' tm-card--news--empty'),
                  title: t('In the news'),
                  right: h(
                    'span',
                    { className: 'tm-news__filter' },
                    h(
                      'button',
                      {
                        className: 'tm-news__chip' + (newsToday ? ' tm-news__chip--on' : ''),
                        onClick: () => toggleNewsToday(),
                        title: t('Show only the last 24 hours'),
                        'aria-pressed': newsToday ? 'true' : 'false',
                      },
                      t('Today'),
                    ),
                    Array.isArray(newsPayload)
                      ? t(newsToday ? '{n} today' : '{n} headlines').replace('{n}', String(newsRows.length))
                      : null,
                    newsReason || news.error
                      ? h(
                          'button',
                          {
                            className: 'tm-news__retry',
                            onClick: () => setNewsTry((value) => value + 1),
                            disabled: news.loading,
                            title: t('Ask the feed again'),
                          },
                          news.loading ? t('Asking…') : t('Try again'),
                        )
                      : null,
                  ),
                },
                h(
                  'div',
                  { className: 'tm-news' },
                  newsReason
                    ? h('p', { className: 'tm-news__empty' }, t(newsReason))
                    : null,
                  newsRows.map((item) =>
                    h(
                      'a',
                      {
                        key: item.id || item.link,
                        className: 'tm-news__row',
                        href: item.link,
                        target: '_blank',
                        rel: 'noopener noreferrer',
                        title: item.publisher ? `${item.publisher} · ${new Date(item.at || Date.now()).toISOString().slice(0, 16).replace('T', ' ')} UTC` : undefined,
                      },
                      h('span', { className: 'tm-news__title' }, item.title),
                      h(
                        'span',
                        { className: 'tm-news__meta' },
                        item.publisher ? h('span', { className: 'tm-news__pub' }, item.publisher) : null,
                        h('span', { className: 'tm-news__age' }, agoOf(item.at)),
                      ),
                    ),
                  ),
                ),
              )
            : null,
          epsRows.length
            ? h(
                Card,
                { title: t('Earnings surprises'), right: h('span', { className: 'tm-card__meta' }, `${epsRows.length} ${t('quarters')}`) },
                h(
                  'div',
                  { className: 'tm-eps' },
                  epsRows.map((row) =>
                    h(
                      'div',
                      { key: row.quarter, className: 'tm-eps__row', title: `${row.quarter} · ${t('estimate')} ${plain(row.estimate)} · ${t('actual')} ${plain(row.actual)}` },
                      h('span', { className: 'tm-eps__q' }, quarterLabel(row.quarter)),
                      h('span', { className: 'tm-eps__nums' }, `${plain(row.actual)} ${t('vs')} ${plain(row.estimate)}`),
                      h('span', { className: 'tm-eps__bar' }, h('span', { className: 'tm-eps__fill ' + trendClass(row.surprisePct), style: { width: epsBarWidth(row.surprisePct, epsScale) } })),
                      h('span', { className: 'tm-eps__pct ' + trendClass(row.surprisePct) }, isNum(row.surprisePct) ? `${row.surprisePct > 0 ? '+' : ''}${plain(row.surprisePct, 2)}%` : '—'),
                    ),
                  ),
                ),
                h('div', { className: 'tm-fund__note' }, t('Surprise is the reported figure against the consensus for that quarter; a miss carries as much information as a beat.')),
              )
            : null,
          analysts && (analysts.count || isNum(analysts.targetMean))
            ? h(
                Card,
                {
                  title: t('Analyst view'),
                  right: h(
                    'span',
                    { className: 'tm-card__meta' },
                    analysts.count ? `${analysts.count} ${t('analysts')}${analysts.ratingMean ? ` · ${plain(analysts.ratingMean, 2)}/5` : ''}` : t('no coverage'),
                  ),
                },
                h(
                  'div',
                  { className: 'tm-arb' },
                  h('span', { className: 'tm-arb__cap' }, ratingLabel(analysts.rating)),
                  (() => {
                    const lo = analysts.targetLow
                    const hi = analysts.targetHigh
                    if (!isNum(lo) || !isNum(hi) || hi <= lo) return h('span', { className: 'tm-arb__track tm-arb__track--flat' })
                    const at = (value) => Math.min(100, Math.max(0, ((value - lo) / (hi - lo)) * 100))
                    const price = isNum(data && data.price) ? data.price : null
                    return h(
                      'span',
                      { className: 'tm-arb__track', 'aria-hidden': 'true' },
                      isNum(analysts.targetMean) ? h('span', { className: 'tm-arb__mean', style: { left: `${at(analysts.targetMean)}%` }, title: `${t('Mean target')} ${money(analysts.targetMean, company.currency || 'USD')}` }) : null,
                      price == null
                        ? null
                        : h('span', {
                            className: 'tm-arb__pin' + (price > hi || price < lo ? ' tm-arb__pin--out' : ''),
                            style: { left: `${at(price)}%` },
                            title: `${t('Price')} ${money(price, company.currency || 'USD')}`,
                          }),
                    )
                  })(),
                  h('span', { className: 'tm-arb__ends' }, isNum(analysts.targetLow) && isNum(analysts.targetHigh) ? `${money(analysts.targetLow, company.currency || 'USD')} – ${money(analysts.targetHigh, company.currency || 'USD')}` : ''),
                ),
                h(
                  'div',
                  { className: 'tm-grid' },
                  isNum(analysts.targetMean) ? h(Cell, { label: t('Mean target'), value: money(analysts.targetMean, company.currency || 'USD') }) : null,
                  isNum(analysts.targetMean) && isNum(data && data.price) && data.price > 0
                    ? h(Cell, {
                        label: t('Upside'),
                        value: h('span', { className: analysts.targetMean >= data.price ? 'tm-up' : 'tm-down' }, signedPct((analysts.targetMean / data.price - 1) * 100)),
                      })
                    : null,
                  isNum(analysts.ratingMean) ? h(Cell, { label: t('Mean rating'), value: `${plain(analysts.ratingMean, 2)} / 5` }) : null,
                  analysts.count ? h(Cell, { label: t('Analysts'), value: String(analysts.count) }) : null,
                ),
                (() => {
                  const mix = ratingMix(company.ratings)
                  const changes = ratingChanges(company.ratings, Date.now())
                  if (!mix && !changes.length) return null
                  const ACTION_LABEL = { up: 'Raised', down: 'Cut', init: 'Started', reit: 'Reiterated', main: 'Restated' }
                  return h(
                    'div',
                    { className: 'tm-rate' },
                    mix
                      ? h(
                          'div',
                          { className: 'tm-rate__mix' },
                          h(
                            'div',
                            {
                              className: 'tm-rate__bar',
                              role: 'img',
                              'aria-label': `${t('Ratings mix')}: ${mix.segments.map((seg) => `${t(seg.label)} ${seg.count}`).join(', ')}`,
                            },
                            mix.segments.map((seg) =>
                              h('span', { key: seg.key, className: `tm-rate__seg tm-rate__seg--${seg.key}`, style: { width: `${seg.pct}%` }, title: `${t(seg.label)} ${seg.count}` }),
                            ),
                          ),
                          h(
                            'div',
                            { className: 'tm-rate__legend' },
                            mix.segments.map((seg) => h('span', { key: seg.key, className: 'tm-rate__key' }, `${t(seg.label)} ${seg.count}`)),
                          ),
                        )
                      : null,
                    changes.length
                      ? h(
                          'div',
                          { className: 'tm-rate__list' },
                          h('div', { className: 'tm-rate__head' }, t('Rating changes')),
                          changes.map((row) =>
                            h(
                              'div',
                              { key: `${row.firm}:${row.at}`, className: 'tm-rate__row', title: `${row.firm} · ${row.days === 0 ? t('today') : t('{n} days ago', { n: row.days })}` },
                              h('span', { className: 'tm-rate__when' }, monthDay(new Date(row.at).toISOString())),
                              h('span', { className: 'tm-rate__firm' }, row.firm),
                              h('span', { className: `tm-rate__action tm-rate__action--${row.action === 'main' ? 'reit' : row.action}` }, t(ACTION_LABEL[row.action] || 'Restated')),
                              h('span', { className: 'tm-rate__grade' }, row.from && row.to ? `${row.from} → ${row.to}` : row.to || ''),
                            ),
                          ),
                        )
                      : h('div', { className: 'tm-fund__note' }, t('No rating changes in the last six months.')),
                  )
                })(),
              )
            : null,
          company.stats
            ? h(
                Card,
                { title: t('Fundamentals') },
                h(
                  'div',
                  { className: 'tm-grid' },
                  isNum(company.stats.forwardPe) ? h(Cell, { label: t('Forward P/E'), value: plain(company.stats.forwardPe, 2) }) : null,
                  isNum(company.stats.priceToBook) ? h(Cell, { label: t('Price/Book'), value: plain(company.stats.priceToBook, 2) }) : null,
                  isNum(company.stats.beta) ? h(Cell, { label: t('Beta'), value: plain(company.stats.beta, 2) }) : null,
                  isNum(company.stats.revenueGrowth) ? h(Cell, { label: t('Revenue growth'), value: signedPct(company.stats.revenueGrowth) }) : null,
                  isNum(company.stats.earningsGrowth) ? h(Cell, { label: t('Earnings growth'), value: signedPct(company.stats.earningsGrowth) }) : null,
                  isNum(company.stats.grossMargin) ? h(Cell, { label: t('Gross margin'), value: `${plain(company.stats.grossMargin, 2)}%` }) : null,
                  isNum(company.stats.netMargin) ? h(Cell, { label: t('Net margin'), value: `${plain(company.stats.netMargin, 2)}%` }) : null,
                  isNum(company.stats.returnOnEquity) ? h(Cell, { label: t('Return on equity'), value: `${plain(company.stats.returnOnEquity, 2)}%` }) : null,
                ),
              )
            : null,
          company.ownership
            ? h(
                Card,
                { title: t('Ownership & shorts') },
                h(
                  'div',
                  { className: 'tm-grid' },
                  isNum(company.ownership.institutions) ? h(Cell, { label: t('Institutions'), value: `${plain(company.ownership.institutions, 2)}%` }) : null,
                  isNum(company.ownership.insiders) ? h(Cell, { label: t('Insiders'), value: `${plain(company.ownership.insiders, 2)}%` }) : null,
                  isNum(company.ownership.shortFloat) ? h(Cell, { label: t('Short float'), value: `${plain(company.ownership.shortFloat, 2)}%` }) : null,
                  isNum(company.ownership.shortDays) ? h(Cell, { label: t('Days to cover'), value: plain(company.ownership.shortDays, 2) }) : null,
                  isNum(company.ownership.shortShares)
                    ? h(Cell, {
                        label: t('Shares short'),
                        value: volumeText(company.ownership.shortShares) + (isNum(company.ownership.shortChangePct) ? ` (${signedPct(company.ownership.shortChangePct)} ${t('vs prior month')})` : ''),
                      })
                    : null,
                  company.ownership.shortAsOf ? h(Cell, { label: t('Short interest as of'), value: company.ownership.shortAsOf }) : null,
                ),
              )
            : null,
          h(
            Card,
            { title: t('Technical Indicators') },
            quality && !quality.sufficient
              ? h(
                  'div',
                  { className: 'tm-note tm-note--warn' },
                  // `required` is computed server-side (indicators.js:305); a payload
                  // without it used to print "need undefined", so the count is only
                  // quoted when it is actually a number.
                  Number.isFinite(Number(quality.required))
                    ? t('Not enough history for reliable indicators: only {n} daily bars are available (need {m}).').replace('{n}', String(quality.bars)).replace('{m}', String(quality.required))
                    : t('Not enough history for reliable indicators: only {n} daily bars are available.').replace('{n}', String(quality.bars)),
                )
              : quality && quality.grade && quality.grade !== 'full'
                ? h(
                    'div',
                    { className: 'tm-note' },
                    t('Limited history: {n} daily bars — long-term indicators (MA200, 52-week levels, 1-year change) are not reported.').replace('{n}', String(quality.bars)),
                  )
                : null,
            tech
              ? h(
                  'div',
                  { className: 'tm-grid' + (quality && !quality.sufficient ? ' tm-grid--muted' : '') },
                  technicalCells(tech, t, data.price).map((cell) => h(Cell, { key: cell.label, label: cell.label, value: cell.value, title: cell.title })),
                  // 1.1: a 4px position rail under the level numbers. Percent
                  // math stays presentation-only (the 52w cells keep the raw
                  // values), the bar simply shows where today's price sits
                  // inside the low…high band.
                  isNum(data.price) && isNum(tech.low52w) && isNum(tech.high52w) && tech.high52w > tech.low52w
                    ? (() => {
                        const span = tech.high52w - tech.low52w
                        const at = Math.max(0, Math.min(100, 100 * (data.price - tech.low52w) / span))
                        // 1.2: the reader's own cost sits on the same rail when
                        // it falls inside the band, so the gap between what you
                        // paid and where the price trades is one glance.
                        const cost = myCost && isNum(myCost.price) && myCost.price >= tech.low52w && myCost.price <= tech.high52w
                          ? Math.max(0, Math.min(100, 100 * (myCost.price - tech.low52w) / span))
                          : null
                        return h(
                          'div',
                          {
                            className: 'tm-range',
                            title: cost === null
                              ? `${t('Where the price sits inside the 52-week range')}: ${Math.round(at)}%`
                              : `${t('Where the price sits inside the 52-week range')}: ${Math.round(at)}% · ${t('Your cost')} ${plain(myCost.price)} ${Math.round(cost)}%`,
                          },
                          h('span', { className: 'tm-range__track' },
                            h('span', { className: 'tm-range__fill' + (at >= 95 ? ' tm-range__fill--hot' : at <= 5 ? ' tm-range__fill--cold' : ''), style: { left: `${at}%` } }),
                            cost === null ? null : h('span', { className: 'tm-range__cost', style: { left: `${cost}%` }, title: `${t('Your cost')} ${plain(myCost.price)}` }),
                          ),
                          h('span', { className: 'tm-range__lo' }, plain(tech.low52w)),
                          h('span', { className: 'tm-range__hi' }, plain(tech.high52w)),
                        )
                      })()
                    : null,
                )
              : chart.loading
                ? h(Spinner, { label: t('Computing indicators…') })
                : h(Empty, null, t('Data unavailable')),
            levels && (levels.support || levels.resistance)
              ? h(
                  'div',
                  { className: 'tm-levels-block' },
                  h('span', { className: 'tm-levels-block__k' }, t('Reference levels (system-computed)')),
                  h(
                    'div',
                    { className: 'tm-levels' },
                    (levels.support || []).slice(0, 3).map((v, i) => h('span', { key: 's' + i, className: 'tm-level tm-level--sup' }, plain(v))),
                    (levels.resistance || []).slice(0, 3).map((v, i) => h('span', { key: 'r' + i, className: 'tm-level tm-level--res' }, plain(v))),
                  ),
                )
              : null,
          ),
        ),

        h(AiAnalysisSection, {
          symbol,
          analysis,
          loading: analysing,
          error: analysisError,
          onRun: runAnalysis,
          aiAvailable,
          aiReason,
          question,
          setQuestion,
          dataQuality: (analysisMeta && analysisMeta.dataQuality) || null,
        }),
        h('p', { className: 'tm-disclaimer' }, DISCLAIMER_FALLBACK),
      )
    }

    /** `600519.SH` → `SSE`/`SZSE`/`BSE`; falls back to the record's exchange. */
    function cnVenue(record) {
      const symbol = String((record && record.symbol) || '').toUpperCase()
      const suffix = symbol.includes('.') ? symbol.split('.').pop() : ''
      if (suffix === 'SH') return 'SSE'
      if (suffix === 'SZ') return 'SZSE'
      if (suffix === 'BJ') return 'BSE'
      const exchange = String((record && record.exchange) || '').toUpperCase()
      if (exchange.includes('SSE') || exchange.includes('SHANGHAI')) return 'SSE'
      if (exchange.includes('SZSE') || exchange.includes('SHENZHEN')) return 'SZSE'
      if (exchange.includes('BSE') || exchange.includes('BEIJING')) return 'BSE'
      return 'SSE'
    }

    /** Eastmoney/Tencent/Sina dialect prefix of a mainland listing. */
    function cnPrefix(record) {
      const venue = cnVenue(record)
      return venue === 'SZSE' ? 'sz' : venue === 'BSE' ? 'bj' : 'sh'
    }

    function tradingViewSymbol(record) {
      const symbol = String((record && record.symbol) || '')
      const links = (record && record.links) || {}
      // Indices (and anything else the server already resolved) arrive with an
      // explicit chart dialect such as `TVC:VIX`, `NASDAQ:IXIC`, `HKEX:700`.
      if (links.tradingView) return String(links.tradingView)
      const exchange = String((record && record.exchange) || '').toUpperCase()
      const venue = exchange.includes('NASDAQ') ? 'NASDAQ' : exchange.includes('NYSE') ? 'NYSE' : exchange.includes('AMEX') ? 'AMEX' : 'NASDAQ'
      return venue + ':' + symbol
    }

    /** Zero-padded digit code of a symbol (`0700.HK` → `00700`). */
    function digitsOf(symbol, width) {
      const raw = String(symbol == null ? '' : symbol)
        .replace(/\.HK$/i, '')
        .replace(/\D/g, '')
      const value = parseInt(raw, 10)
      return isFinite(value) ? String(value).padStart(width, '0') : raw
    }

    /**
     * External "data source" pages (user request m01395).
     *
     * These are ordinary public web pages the user opens in a browser tab. Nothing
     * here is scraped: §8 forbids TradingView scraping, reverse-engineered
     * sockets and front-end calls to the market-data providers — it does not
     * forbid linking to a public quote page. We deliberately never embed these
     * pages as a data feed.
     *
     * Both pages answer 200 in a browser for US tickers and indices; they are
     * linked, never fetched.
     */
    /** The spelling Yahoo's quote page expects (identical for US tickers). */
    function yahooSymbol(record) {
      return String((record && record.symbol) || '')
    }

    function SOURCE_LINKS(record) {
      const symbol = String((record && record.symbol) || '').trim()
      if (!symbol) return []
      const links = (record && record.links) || {}
      // This build lists US equities and ETFs only, so the two pages that always
      // have a US listing — TradingView and Yahoo Finance — are the whole set.
      // They are ordinary public pages the user opens in a tab; nothing here is
      // scraped (§8 forbids embedding them as a feed, not linking to them).
      const out = [
        {
          id: 'tradingview',
          label: 'TradingView',
          href: 'https://www.tradingview.com/chart/?symbol=' + encodeURIComponent(links.tradingView || tradingViewSymbol(record)),
        },
      ]
      const yahoo = links.yahoo || yahooSymbol(record)
      if (yahoo) {
        out.push({
          id: 'yahoo',
          label: 'Yahoo Finance',
          href: 'https://finance.yahoo.com/quote/' + encodeURIComponent(yahoo),
        })
      }
      return out
    }

    /** A row of "open the source page" links (§8-safe: links only, never scraping). */
    function SourcesRow({ record, label, compact }) {
      const { t } = useT()
      const links = SOURCE_LINKS(record)
      if (!links.length) return null
      return h(
        'div',
        { className: compact ? 'tm-sources tm-sources--compact' : 'tm-sources' },
        h('span', { className: 'tm-sources__label' }, label === undefined ? t('Data source pages') : label),
        links.map((link) =>
          h(
            'a',
            {
              key: link.id,
              className: 'tm-source',
              href: link.href,
              target: '_blank',
              rel: 'noopener noreferrer',
              title: t('Open {name} in a new tab', { name: link.label }),
            },
            link.label,
            h(Icon, { name: 'external', size: 12 }),
          ),
        ),
      )
    }

    /**
     * Market Overview strip (user request m01395, extended in 0.5.0 by m02818):
     * headline indices per market — VIX, Nasdaq Composite/100, S&P 500, Dow,
     * Hang Seng, HSCEI, Hang Seng TECH, plus the mainland and Tokyo benchmarks —
     * and, on its own tab, the crypto spotlight ranked by market cap.
     * Index levels are points, never presented as a tradable price (§21/§26);
     * crypto levels are spot prices and are labelled as such.
     */
    function MarketOverview({ onOpen, onAdd, owned, onBrowse, rows, held }) {
      const { t, lang } = useT()
      const [market, setMarket] = useState('US')
      const state = useAsync((signal) => apiGet(`/indices?market=${market}`, signal), [market])
      const data = state.data || {}
      const items = data.items || []
      // The comparison belongs to the US tab only: the index behind the gap is
      // the S&P, and a crypto board has no comparable benchmark here.
      const vs = market === 'US' ? boardVsIndex(rows, items, '^GSPC', held) : null
      const unavailable = data.unavailable || []
      // Indices are a map, gauges are levels; one grid cannot hold both (see GAUGE_SYMBOLS).
      const band = splitIndexBand(items)
      const crypto = market === 'CRYPTO'

      // The tile grid knows its own column count only after layout, so the last
      // row is filled from the rendered widths rather than from a guess: with a
      // nine-tile board at six columns the three trailing tiles take two columns
      // each and the row closes instead of ending in a hole.
      const gridRef = useRef(null)
      useEffect(() => {
        const node = gridRef.current
        if (!node) return undefined
        let width = -1
        const run = () => {
          if (!node.clientWidth || node.clientWidth === width) return
          width = node.clientWidth
          fillLastRow(node)
        }
        run()
        if (typeof window === 'undefined' || typeof window.ResizeObserver !== 'function') return undefined
        const observer = new window.ResizeObserver(run)
        observer.observe(node)
        return () => observer.disconnect()
      }, [items.length])

      return h(
        'section',
        { className: 'tm-card tm-card--overview' },
        h(
          'div',
          { className: 'tm-card__head' },
          h('h3', { className: 'tm-card__title' }, h(Icon, { name: 'globe', size: 14 }), crypto ? t('Crypto') : t('Market Overview')),
          h('span', { className: 'tm-card__meta' }, crypto ? t('Spot prices, 24/7 market') : t('Index levels, not tradable prices')),
          // The tiles are only the largest coins; the directory behind them holds
          // every coin CoinLore ranks, so the crypto tab offers the full list.
          crypto && onBrowse
            ? h(
                'button',
                { className: 'tm-btn tm-btn--ghost', onClick: () => onBrowse('CRYPTO') },
                h(Icon, { name: 'list', size: 13 }),
                t('All coins'),
              )
            : null,
          h('button', { className: 'tm-btn tm-btn--ghost', onClick: () => state.reload() }, h(Icon, { name: 'refresh' }), t('Refresh')),
        ),
        // A chip row holding one market is not a control, it is a blank band:
        // the switch only earns its row when there is a second market to pick.
        MARKET_ORDER.length > 1
          ? h(
              'div',
              { className: 'tm-chips', role: 'group', 'aria-label': t('Market') },
              MARKET_ORDER.map((m) =>
                h(
                  'button',
                  {
                    key: m,
                    className: 'tm-chip' + (market === m ? ' tm-chip--active' : ''),
                    onClick: () => setMarket(m),
                  },
                  t(MARKET_LABEL_KEY[m]),
                ),
              ),
            )
          : null,
        state.loading && !items.length ? h(Spinner, { label: crypto ? t('Loading crypto prices…') : t('Loading indices…') }) : null,
        state.error ? h(ErrorNote, { error: state.error, onRetry: state.reload }) : null,
        band.rows.length
          ? h(
              'div',
              { className: 'tm-indices', ref: gridRef },
              // The line is drawn inside the index band it reads its number from,
              // spanning the tiles as their caption (see .tm-vs). Loose above the
              // grid it looked like a leftover; here it labels the tiles below it.
              vs
                ? h(
                    'div',
                    {
                      className: 'tm-vs',
                      title: t('Equal-weighted watchlist next to a 500-name index: a reference, not a like-for-like comparison.'),
                    },
                    h(
                      'span',
                      null,
                      t('Watchlist equal-weight'),
                      ' ',
                      h('b', { className: trendClass(vs.board) }, percent(vs.board)),
                      ' ',
                      h('span', { className: 'tm-vs__meta' }, t('{n} names', { n: vs.n })),
                    ),
                    h('span', { className: 'tm-vs__sep' }, '·'),
                    h('span', null, vs.indexName, ' ', h('b', { className: trendClass(vs.indexPct) }, percent(vs.indexPct))),
                    h('span', { className: 'tm-vs__sep' }, '·'),
                    h('span', null, t('Gap'), ' ', h('b', { className: trendClass(vs.gap) }, `${signed(vs.gap, 2)}pp`)),
                    vs.heldN ? h('span', { className: 'tm-vs__sep' }, '·') : null,
                    vs.heldN
                      ? h(
                          'span',
                          {
                            className: 'tm-vs__held',
                            title: t('The positions you hold, averaged the same way against the same index.'),
                          },
                          t('Held equal-weight'),
                          ' ',
                          h('b', { className: trendClass(vs.heldBoard) }, percent(vs.heldBoard)),
                          ' ',
                          h('span', { className: 'tm-vs__meta' }, t('{n} names', { n: vs.heldN })),
                          ' ',
                          t('gap'),
                          ' ',
                          h('b', { className: trendClass(vs.heldGap) }, `${signed(vs.heldGap, 2)}pp`),
                        )
                      : null,
                  )
                : null,
              band.rows.map((item) =>
                h(IndexCell, { key: trackKey(Object.assign({}, item, { market: item.market || market })), item, onOpen, market, onAdd, owned }),
              ),
            )
          : null,
        h(GaugeRow, { items: band.gauges, onOpen, market }),
        unavailable.length
          ? h(
              'p',
              { className: 'tm-hint tm-hint--tiny' },
              t('Data unavailable for {symbols}', { symbols: unavailable.map((row) => row.symbol).join(', ') }),
            )
          : null,
      )
    }

    /** Index levels are not tradable; each one names the listed fund that tracks it, offered inside the page. */
    const PROXY_ETF = {
      '^IXIC': 'QQQ',
      '^NDX': 'QQQ',
      '^GSPC': 'SPY',
      '^DJI': 'DIA',
      '^SOX': 'SMH',
      '^RUT': 'IWM',
      // Rates and the dollar trade through funds, not as spot product lines.
      '^TNX': 'TLT',
      'DX-Y.NYB': 'UUP',
      // ^VIX deliberately absent: no sensible spot proxy.
    }

    /**
     * The overview band mixes two different things. Six equity indices are a map
     * you read left to right; volatility, the ten-year yield and the dollar are
     * gauges: single levels, not breadth. In one grid the gauges were stretched
     * across the last row — 365px tiles beside 178px ones — so their numbers sat
     * twice as far from their own labels as every other tile's, and the eye had
     * no column to follow. Indices keep the tile grid; gauges get one line.
     */
    const GAUGE_SYMBOLS = ['^VIX', '^TNX', 'DX-Y.NYB']

    /** Splits the band into tile rows and the gauge line, keeping the server's order. */
    function splitIndexBand(items) {
      const rows = []
      const gauges = []
      for (const item of Array.isArray(items) ? items : []) {
        if (!item || typeof item !== 'object') continue
        // A row without a symbol is not a row: it would paint an empty tile.
        const symbol = String(item.symbol || '').trim().toUpperCase()
        if (!symbol) continue
        if (GAUGE_SYMBOLS.includes(symbol)) gauges.push(item)
        else rows.push(item)
      }
      return { rows, gauges }
    }

    /**
     * The gauge line: name, level, day change, clock — one row, no tile. Each
     * one still opens its own page, because a level without a chart is a
     * number with nowhere to go.
     */
    function GaugeRow({ items, onOpen, market }) {
      const { lang, t } = useT()
      if (!items.length) return null
      return h(
        'div',
        { className: 'tm-gauges', role: 'group', 'aria-label': t('Risk gauges') },
        items.map((item) => {
          const quote = item.quote || {}
          const meta = item.meta || {}
          const stale = Boolean(meta.stale || quote.stale)
          const detail = Object.assign({}, item, { market: item.market || market })
          const when = clockOf(quote.timestamp)
          return h(
            'button',
            {
              key: trackKey(detail),
              className: 'tm-gauge',
              onClick: () => onOpen(detail),
              title: t('Open {name}: the level as of {when}', { name: indexFullName(item, lang), when: when || '—' }),
            },
            h('span', { className: 'tm-gauge__name' }, indexTileName(item, lang)),
            h('span', { className: 'tm-gauge__value' }, plain(quote.price, 2) + (item.unit || '')),
            h(
              'span',
              { className: 'tm-gauge__chg ' + trendClass(quote.changePct) },
              quote.changePct === undefined || quote.changePct === null ? '—' : percent(quote.changePct),
            ),
            h('span', { className: 'tm-gauge__when' }, stale ? t('Last available data') : when),
          )
        }),
      )
    }

    function IndexCell({ item, onOpen, market, onAdd, owned }) {
      const { lang, t } = useT()
      const quote = item.quote || {}
      const meta = item.meta || {}
      const fullName = indexFullName(item, lang)
      const name = indexTileName(item, lang)
      const stale = Boolean(meta.stale || quote.stale)
      const crypto = market === 'CRYPTO'
      const record = Object.assign({}, item, { market: item.market || market })
      const tracked = Boolean(owned && typeof owned.has === 'function' && owned.has(trackKey(record)))
      // Every tile opens its own page: an index has a chart and a catalogue
      // entry, and VIX needs no proxy to be worth reading. The closest fund is
      // offered inside that page for the symbols that have one.
      const proxied = PROXY_ETF[String(item.symbol).toUpperCase()] || null
      const detail = Object.assign({}, item, { market: item.market || market })
      return h(
        'div',
        { className: 'tm-index' },
        h(
          'button',
          {
            className: 'tm-index__main',
            onClick: () => onOpen(detail),
            title: proxied
              ? t('Open {name}; its closest fund is {symbol}', { name: fullName, symbol: proxied })
              : t('Open {name}', { name: fullName }),
          },
          h('span', { className: 'tm-index__name' }, name),
          h('span', { className: 'tm-index__symbol' }, item.symbol),
          h(
            'span',
            { className: 'tm-index__value' },
            // A yield is not a price: ^TNX prints 4.86, and without the unit the
            // tile reads as if the index had a dollar level.
            crypto ? money(quote.price, quote.currency) : plain(quote.price, 2) + (item.unit || ''),
          ),
          // The amount sits over the percentage, always. As one text node the
          // pair fitted on one line in a stretched last-row tile and stacked in
          // a 178px one, so the same card carried two number layouts and its two
          // rows came out 124px and 109px tall.
          h(
            'span',
            { className: 'tm-index__chg ' + trendClass(quote.changePct) },
            h(
              'span',
              { className: 'tm-index__amount' },
              quote.changePct === undefined || quote.changePct === null ? '—' : signed(quote.change, 2),
            ),
            quote.changePct === undefined || quote.changePct === null
              ? null
              : h('span', { className: 'tm-index__pct' }, percent(quote.changePct)),
          ),
          h(
            'span',
            { className: 'tm-index__when' + (stale ? ' tm-index__stale' : '') },
            stale ? t('Last available data') : clockOf(quote.timestamp),
          ),
        ),
        h(
          'div',
          { className: 'tm-index__meta' },
          h(SourcesRow, {
            record: Object.assign({}, item, { market: quote.market || item.market || market }),
            compact: true,
            label: '',
          }),
          // A coin is only useful once it is on the watchlist, so the crypto tab
          // adds from the tile itself instead of sending the user back to search.
          crypto && onAdd
            ? h(
                'button',
                {
                  className: 'tm-index__add' + (tracked ? ' tm-index__add--on' : ''),
                  disabled: tracked,
                  title: tracked ? t('Already in your watchlist') : t('Add to watchlist'),
                  'aria-label': tracked ? t('Already in your watchlist') : t('Add to watchlist'),
                  onClick: () => (tracked ? undefined : onAdd(record)),
                },
                h(Icon, { name: tracked ? 'star' : 'plus', size: 12 }),
                tracked ? t('Added') : t('Add'),
              )
            : null,
        ),
      )
    }

    // -------------------------------------------------------------- home / app
    /**
     * 1.0.x event strip (goal: 大事件预警提醒). One row per date: which watchlist
     * symbol reports, when, in which session and with which EPS forecast — the
     * facts that change a hold/buy decision, lifted from the same host dataset
     * the rows already use (no new provider, no new secrets). Errors stay
     * silent: the watchlist card reports host problems already.
     */
    /**
     * 1.1: one glance line — every tracked symbol as a pill sorted from the
     * biggest gain to the biggest loss. Pure presentational reshuffle of rows
     * the card list already carries, so it costs no request and stays in sync
     * with the same quotes. Hidden when nothing quotable (fresh empty list).
     */
    /** Sector thermometer: eleven SPDR industry ETFs, one day change. */
    const SECTOR_TILES = [
      ['XLK', '科技'],
      ['XLC', '通信'],
      ['XLY', '可选消费'],
      ['XLP', '必需消费'],
      ['XLE', '能源'],
      ['XLF', '金融'],
      ['XLV', '医疗健康'],
      ['XLI', '工业'],
      ['XLU', '公用事业'],
      ['XLB', '原材料'],
      ['XLRE', '房地产'],
    ]

    /**
     * The eleven sector tiles, matched against whatever the quote route answered.
     * Symbols are normalised on both sides: the answer may carry the envelope
     * (`{data, meta}`) or a bare quote, and a lower-case `symbol` must still find
     * its tile instead of silently dropping the sector from the card.
     */
    function sectorRows(quotes, tiles) {
      const list = Array.isArray(quotes) ? quotes : []
      const bySymbol = new Map()
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue
        const body = envelope(entry) || entry
        const symbol = String(body.symbol || entry.symbol || '').toUpperCase()
        if (!symbol) continue
        bySymbol.set(symbol, body)
      }
      return (tiles || SECTOR_TILES).map(([symbol, label]) => ({ symbol, label, quote: bySymbol.get(symbol) || null }))
        .filter((row) => row.quote && isNum(row.quote.changePct))
        .sort((a, b) => b.quote.changePct - a.quote.changePct)
    }

    function SectorHeatCard({ onOpen }) {
      const { t } = useT()
      const sectors = useAsync((signal) => apiGet('/quotes?symbols=' + SECTOR_TILES.map((tile) => tile[0]).join(','), signal), [])
      if (!sectors.data && sectors.loading) return null
      const rows = sectorRows(sectors.data, SECTOR_TILES)
      if (!rows.length && sectors.error) return null
      return h(
        Card,
        { title: t('Sector thermometer'), right: h('span', { className: 'tm-card__meta' }, t('Eleven SPDR sector ETFs, one day change')) },
        h(
          'div',
          { className: 'tm-card__body' },
          h(
            'div',
            { className: 'tm-sect' },
            rows.map((row) =>
              h(
                'button',
                {
                  key: row.symbol,
                  className: 'tm-sect__tile ' + trendClass(row.quote.changePct),
                  title: `${row.label} ${row.symbol} · ${percent(row.quote.changePct)}`,
                  onClick: () => onOpen({ symbol: row.symbol, market: 'US' }),
                },
                h('span', { className: 'tm-sect__name' }, row.label),
                h('span', { className: 'tm-sect__sym' }, row.symbol),
                h('span', { className: 'tm-sect__pct' }, percent(row.quote.changePct)),
              ),
            ),
          ),
          rows.length ? null : h('div', { className: 'tm-hint' }, t('Sector quotes unavailable')),
        ),
      )
    }

    function HeatStrip({ rows, onOpen }) {
      const { t } = useT()
      const heat = rows
        .filter((row) => row.quote && isNum(row.quote.changePct) && row.quote.changePct !== 0)
        .sort((a, b) => b.quote.changePct - a.quote.changePct)
      if (heat.length < 3) return null
      return h(
        'div',
        { className: 'tm-heat' },
        h('span', { className: 'tm-heat__k' }, t('Watchlist heat')),
        heat.map((row) =>
          h(
            'button',
            {
              key: row.symbol,
              className: 'tm-heat__chip ' + trendClass(row.quote.changePct),
              title: `${nameOf(row, row.symbol)} · ${percent(row.quote.changePct)}`,
              onClick: () => onOpen(row),
            },
            row.symbol,
            ' ',
            h('span', { className: 'tm-heat__pct' }, percent(row.quote.changePct)),
          ),
        ),
      )
    }

    /**
     * 1.2: the one place a price alert surfaces without opening a row. It lists
     * only rows whose last price is on the wrong side of an armed bound and that
     * have not already been acknowledged at this level — a warning that cannot be
     * cleared is a warning people learn to ignore, and one that clears forever is
     * a warning that misses the second leg. Dismissal is remembered per bound, and
     * the alert returns once the price moves a full point further.
     */
    function PulseStrip({ rows, onOpen }) {
      const { t } = useT()
      const pulse = marketPulse(rows)
      if (!pulse.total) return null
      return h(
        'div',
        { className: 'tm-pulse' },
        h('span', { className: 'tm-pulse__item' }, t('{n} rows', { n: pulse.total })),
        pulse.counted
          ? h('span', { className: 'tm-pulse__item' }, t('{up} up {down} down', { up: pulse.up, down: pulse.down }))
          : null,
        pulse.counted && pulse.flat
          ? h('span', { className: 'tm-pulse__item' }, t('{n} unchanged', { n: pulse.flat }))
          : null,
        pulse.lead
          ? h(
              'button',
              {
                className: 'tm-pulse__lead',
                onClick: () => onOpen && onOpen({ symbol: pulse.lead.symbol, market: pulse.lead.market }),
                title: t('Largest move on the board'),
              },
              t('Largest move: {sym}', { sym: pulse.lead.symbol }),
              h('span', { className: `tm-pulse__pct ${trendClass(pulse.lead.changePct)}` }, percent(pulse.lead.changePct)),
            )
          : null,
      )
    }

    function AfterHoursCard({ rows, onOpen }) {
      const { t } = useT()
      const movers = afterHoursMovers(rows)
      if (!movers.length) return null
      const top = movers.slice(0, 5)
      return h(
        Card,
        { title: t('After-hours moves'), right: t('{n} outside the session', { n: movers.length }) },
        h(
          'div',
          { className: 'tm-ah' },
          ...top.map((move) =>
            h(
              'button',
              {
                key: `${move.row.symbol}:${move.session}`,
                className: 'tm-ah__row',
                onClick: () => onOpen && onOpen(move.row),
                title: t('Change since the previous regular close'),
              },
              h('span', { className: 'tm-ah__sym' }, move.row.symbol),
              h('span', { className: 'tm-ah__sess' }, sessionLabel(move.session, t)),
              h('span', { className: 'tm-ah__last' }, money(move.price, (move.row.quote && move.row.quote.currency) || 'USD')),
              h('span', { className: `tm-ah__pct ${trendClass(move.changePct)}` }, percent(move.changePct)),
            ),
          ),
        ),
        h('p', { className: 'tm-ah__note' }, t('These prints are outside regular hours; the next open can gap to them.')),
      )
    }

    // A desktop notification only has one line, so the reason has to survive
    // without the row around it: symbol first, then the fact that fired.
    function alertReasonLine(crossed, armed, latest, position, t, currency) {
      if (crossed === 'loss') return t('down {pct} from your cost', { pct: percent(position && position.pct) })
      if (crossed === 'up' || crossed === 'down') return t('{pct} today', { pct: percent(latest && latest.changePct) })
      // The currency comes from the row: a bound printed without its sign reads
      // as a different number on a non-dollar venue.
      if (crossed === 'above' && armed && isNum(armed.above)) return `${t('above')} ${money(armed.above, currency)}`
      if (crossed === 'below' && armed && isNum(armed.below)) return `${t('below')} ${money(armed.below, currency)}`
      // A plan reads as what it is: the position's own level was reached.
      if (crossed === 'stop' && armed && isNum(armed.stop)) return `${t('reached the armed stop')} ${money(armed.stop, currency)}`
      return ''
    }

    // Returns what the browser notification would say, or null when there is
    // nothing to announce. Kept pure so the wording is testable without a
    // browser: three rows at most, because a notification is glanced at, not read.
    function notificationText(fired, t) {
      if (!Array.isArray(fired) || !fired.length) return null
      const lines = fired.slice(0, 3).map((item) => {
        const currency = item.row.quote && item.row.quote.currency
        const reason = alertReasonLine(item.crossed, item.armed, item.latest, item.position, t, currency)
        return reason ? `${item.row.symbol} ${reason}` : String(item.row.symbol)
      })
      if (fired.length > 3) lines.push('+' + String(fired.length - 3))
      return { title: t('{n} alerts triggered', { n: fired.length }), body: lines.join(' · ') }
    }

    // Remounting the banner (a filter change, say) must not re-announce a hit
    // that was already delivered: one signature, one notification.
    let notifiedSignature = ''

    function notificationsSupported() {
      return typeof window !== 'undefined' && typeof window.Notification === 'function'
    }

    /**
     * The history is already a list of facts with a timestamp; a spreadsheet is
     * how someone keeps a record across weeks, and the copy button cannot do
     * that. Reasons are written in the reader's language, same as the copy.
     */
    function alertLogCsv(entries, t) {
      const list = Array.isArray(entries) ? entries : []
      const cell = (value) => {
        const text = value === null || value === undefined ? '' : String(value)
        return /[" ,\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text
      }
      const lines = ['Time,Symbol,Kind,Detail,Key']
      for (const entry of list) {
        if (!entry) continue
        const kind = entry.hit === 'event' ? 'event' : entry.hit === 'loss' ? 'loss' : entry.hit || ''
        lines.push([clockOf(entry.at), entry.symbol || '', kind, alertLogReason(entry, t), entry.key || ''].map(cell).join(','))
      }
      return lines.join('\r\n')
    }

    function AlertLogCard({ entries, onOpen, onClear }) {
      const [copied, setCopied] = useState(false);
      const { t } = useT()
      const [todayOnly, setTodayOnly] = useState(false)
      if (!entries || !entries.length) return null
      const pool = todayOnly ? alertLogToday(entries) : entries
      const shown = pool.slice(0, 6)
      const count = todayOnly ? t('{n} today', { n: pool.length }) : t('{n} entries', { n: entries.length })
      return h(
        Card,
        {
          title: [h('span', { key: 'icon' }, h(Icon, { name: 'bell', size: 14 })), h('span', { key: 'name' }, t('Alert history'))],
          right: h(
            'div',
            { className: 'tm-alog__filter' },
            h(
              'button',
              {
                className: 'tm-alog__chip' + (todayOnly ? ' tm-alog__chip--on' : ''),
                'aria-pressed': todayOnly ? 'true' : 'false',
                title: t('Show only what fired today'),
                onClick: () => setTodayOnly((on) => !on),
              },
              t('Today'),
            ),
            h('span', null, count),
          ),
        },
        h(
          'div',
          { className: 'tm-alog' },
          shown.length
            ? shown.map((entry) => {
              // Only an earnings reminder has a page to open; a macro print or
              // a holiday has a symbol column but no ticker behind it.
              const openable = !(entry.hit === 'event' && entry.type !== 'earnings')
              const box = {
                key: `${entry.key}:${entry.at}`,
                className: 'tm-alog__row' + (entry.hit === 'event' ? ' tm-alog__row--event' : ''),
                title: `${clockOf(entry.at)} \u00b7 ${alertLogReason(entry, t)}`,
              }
              if (openable) {
                box.onClick = () => {
                  const cut = entry.key.indexOf(':')
                  onOpen({ symbol: entry.symbol, market: cut > 0 ? entry.key.slice(0, cut) : null })
                }
              }
              return h(
                openable ? 'button' : 'div',
                box,
                h('span', { className: 'tm-alog__sym' }, entry.symbol),
                h('span', { className: 'tm-alog__what' }, alertLogReason(entry, t)),
                h('span', { className: 'tm-alog__when' }, clockOf(entry.at)),
              )
            })
            : h('p', { className: 'tm-alog__empty' }, t('Nothing has fired today.')),
        ),
        h(
          'div',
          { className: 'tm-alog__foot' },
          h('span', null, t('Kept on this device only, newest first.')),
          h(
            'span',
            { className: 'tm-alog__acts' },
            h(
              'button',
              {
                className: 'tm-btn tm-btn--ghost',
                title: t('Copy the alert history as plain text'),
                onClick: () => {
                  const text = alertLogText(entries, t).join('\n');
                  Promise.resolve(navigator.clipboard && navigator.clipboard.writeText(text))
                    .then(() => {
                      setCopied(true);
                      window.setTimeout(() => setCopied(false), 1500);
                    })
                    .catch(() => {});
                },
              },
              copied ? t('Copied') : t('Copy history'),
            ),
            h(
              'button',
              {
                className: 'tm-btn tm-btn--ghost',
                title: t('Download the history as a spreadsheet'),
                onClick: () => {
                  const blob = new Blob(['\ufeff' + alertLogCsv(entries, t)], { type: 'text/csv;charset=utf-8' })
                  const url = URL.createObjectURL(blob)
                  const link = document.createElement('a')
                  link.href = url
                  link.download = `alerts-${new Date().toISOString().slice(0, 10)}.csv`
                  document.body.appendChild(link)
                  link.click()
                  link.remove()
                  window.setTimeout(() => URL.revokeObjectURL(url), 0)
                },
              },
              t('Download CSV'),
            ),
            h('button', { className: 'tm-btn tm-btn--ghost', onClick: onClear }, t('Clear history')),
          ),
        ),
      )
    }

    function AlertsBanner({ rows, alerts, costs, stops, onOpen }) {
      const { t } = useT()
      const [acks, ack, ackAll] = useAcks()
      const [, recordLog] = useAlertLog()
      const fired = []
      for (const row of rows) {
        const armed = alertOf(alerts, row)
        const armedStop = stopOf(stops, row)
        // The banner shows one line per name, so the plan is folded into the same
        // object the reason text already reads rather than becoming a second row.
        const watched = armed || armedStop ? Object.assign({}, armed || {}, armedStop ? { stop: armedStop.price } : {}) : null
        const latest = latestPrint(row.quote)
        const position = positionOf(row.quote, costOf(costs, row))
        const crossed = alertHit(latest && latest.price, armed, armedStop) || lossHit(position, armed) || moveHit(row.quote, armed)
        if (!crossed) continue
        const level = alertLevel(crossed, latest, position, row.quote)
        if (alertSnoozed(crossed, level, ackOf(acks, row))) continue
        fired.push({ row, armed: watched, crossed, latest, position, level })
      }
      // A browser notification closes the loop the panel cannot: the alert is
      // only useful if it reaches someone who is not looking at the tab. Sent
      // once per distinct set of hits, and only while the tab is in the back.
      const sig = fired.map((item) => `${trackKey(item.row)}:${item.crossed}`).join('|')
      useEffect(() => {
        if (!sig || !notificationsSupported()) return
        if (window.Notification.permission !== 'granted') return
        if (!document.hidden) return
        const message = notificationText(fired, t)
        if (!message || sig === notifiedSignature) return
        notifiedSignature = sig
        try {
          new window.Notification(message.title, { body: message.body, tag: 'tm-alerts', renotify: false })
        } catch (error) {
          // Some browsers refuse construction outside a service worker; a missed
          // notification must never break the banner itself.
        }
      }, [sig])
      // The log is what survives the banner: dismissed, scrolled away, or the
      // tab was in the back when it happened.
      useEffect(() => {
        if (!sig) return
        recordLog(
          fired.map((item) => ({
            key: trackKey(item.row),
            symbol: item.row.symbol,
            hit: item.crossed,
            level: item.level,
            rule: armedLevelOf(item.armed, item.crossed),
            pct: item.crossed === 'up' || item.crossed === 'down' ? item.row.quote && item.row.quote.changePct : item.position ? item.position.pct : null,
            currency: (item.row.quote && item.row.quote.currency) || 'USD',
          })),
        )
      }, [sig])
      if (!fired.length) return null
      const currency = (row) => (row.quote && row.quote.currency) || 'USD'
      return h(
        'div',
        { className: 'tm-alerts' },
        h(
          'div',
          { className: 'tm-alerts__head' },
          h('span', { className: 'tm-alerts__title' }, t('{n} alerts triggered', { n: fired.length })),
          h(
            'button',
            {
              className: 'tm-btn tm-btn--ghost',
              onClick: () => ackAll(fired.map((item) => ({ record: item.row, hit: item.crossed, level: item.level }))),
            },
            t('Dismiss all'),
          ),
        ),
        fired.map(({ row, armed, crossed, latest, position, level }) =>
          h(
            'div',
            {
              key: trackKey(row),
              className: 'tm-alerts__row' + (crossed === 'above' ? ' tm-alerts__row--up' : ' tm-alerts__row--down'),
            },
            h(
              'button',
              { className: 'tm-alerts__main', onClick: () => onOpen(row) },
              h('span', { className: 'tm-alerts__sym' }, row.symbol),
              h(
                'span',
                { className: 'tm-alerts__last' },
                latest ? money(latest.price, currency(row)) : '—',
                latest && latest.session !== 'regular'
                  ? h('span', { className: 'tm-alerts__sess' }, sessionLabel(latest.session, t))
                  : null,
              ),
              h(
                'span',
                { className: 'tm-alerts__what' },
                crossed === 'loss'
                  ? t('down {pct} from your cost', { pct: position && position.pct !== null ? percent(position.pct) : '' })
                  : crossed === 'up' || crossed === 'down'
                    ? t('{pct} today', { pct: percent(row.quote && row.quote.changePct) })
                    : crossed === 'stop'
                      ? t('reached the armed stop {price}', { price: money(armed && armed.stop, currency(row)) })
                      : `${crossed === 'above' ? t('above') : t('below')} ${money(crossed === 'above' ? armed.above : armed.below, currency(row))}`,
              ),
            ),
            h(
              'button',
              {
                className: 'tm-iconbtn tm-iconbtn--ghost',
                title: t('Dismiss until the price moves 1% further'),
                onClick: () => ack(row, crossed, level),
              },
              '×',
            ),
          ),
        ),
      )
    }

    /**
     * Macro release labels: the calendar stores a kind, the reader wants the
     * name they already know.
     */
    const MACRO_KINDS = {
      cpi: 'US CPI',
      ppi: 'US PPI',
      jobs: 'US jobs report (NFP)',
      gdp: 'US GDP',
      pce: 'Income & Outlays (PCE)',
      fomc: 'FOMC decision',
    }

    /** Comma, semicolon, backslash and newline are the reserved characters of
     * RFC 5545 text; an unescaped comma would read as one more name in a list. */
    function icsEscape(text) {
      return String(text == null ? '' : text)
        .replace(/\\/g, '\\\\')
        .replace(/;/g, '\\;')
        .replace(/,/g, '\\,')
        .replace(/\n/g, '\\n')
    }

    /** All-day VEVENTs for whatever the board currently shows. Callers pass the
     * rows already localised (title/impact), because a calendar file must not
     * have to re-run the translator. */
    function eventsIcs(rows, now = new Date()) {
      const list = Array.isArray(rows) ? rows : []
      const stamp = `${now.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '')}Z`
      const lines = [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//dsh-trading-mode//EN',
        'CALSCALE:GREGORIAN',
      ]
      list.forEach((row, index) => {
        if (!row || !/^\d{4}-\d{2}-\d{2}$/.test(row.date || '')) return
        const timed = etToUtcStamp(row.date, row.time)
        lines.push(
          'BEGIN:VEVENT',
          `UID:tm-${row.date}-${row.type || 'event'}-${index}@dsh-trading-mode`,
          `DTSTAMP:${stamp}`,
        )
        if (timed) {
          // A published clock time (macro rows) becomes a timed entry; a 15
          // minute window gives the reader's calendar time to fire first.
          lines.push(`DTSTART:${timed.start}`, `DTEND:${timed.end}`)
        } else {
          lines.push(`DTSTART;VALUE=DATE:${row.date.replace(/-/g, '')}`)
        }
        lines.push(
          `SUMMARY:${icsEscape(row.title || row.symbol || row.date)}`,
          `DESCRIPTION:${icsEscape(row.impact || '')}`,
          'END:VEVENT',
        )
      })
      lines.push('END:VCALENDAR')
      return lines.join('\r\n') + '\r\n'
    }

    /**
     * The macro table publishes exact US-Eastern clock times (CPI/PPI/jobs/
     * GDP/PCE at 08:30, FOMC at 14:00), but a calendar fires its reminder from
     * the event's own start — an all-day entry hides the one fact the reader
     * needs: the minute the print lands. The US-Eastern offset flips on fixed
     * rules (DST from the second Sunday in March to the first Sunday in
     * November), so it is computed arithmetically from the date, never asked
     * of the host timezone.
     */
    function isUsDst(date) {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''))
      if (!m) return false
      const y = Number(m[1])
      const month = Number(m[2])
      const day = Number(m[3])
      // Second Sunday of March: the 8th..14th always contains it.
      if (month === 3) {
        const d = new Date(Date.UTC(y, 2, 8, 12))
        const secondSunday = 8 + (7 - d.getUTCDay()) % 7
        return day >= secondSunday
      }
      if (month === 11) {
        const d = new Date(Date.UTC(y, 10, 1, 12))
        const firstSunday = 1 + (7 - d.getUTCDay()) % 7
        return day < firstSunday
      }
      return month > 3 && month < 11
    }

    /** 'YYYY-MM-DD', 'HH:MM' (US Eastern) → that instant as a Date, or null on bad input. */
    function etToDate(date, time) {
      const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''))
      const t = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(time || ''))
      if (!d || !t) return null
      const offsetMin = isUsDst(date) ? 4 * 60 : 5 * 60
      const minutes = Number(t[1]) * 60 + Number(t[2])
      return new Date(Date.UTC(
        Number(d[1]),
        Number(d[2]) - 1,
        Number(d[3]),
        Math.floor((minutes + offsetMin) / 60),
        (minutes + offsetMin) % 60,
      ))
    }

    /** The same instant as RFC 5545 stamps for DTSTART/DTEND, or null on malformed input. */
    function etToUtcStamp(date, time) {
      const utc = etToDate(date, time)
      if (!utc) return null
      const stamp = (v) => `${String(v.getUTCFullYear()).padStart(4, '0')}${String(v.getUTCMonth() + 1).padStart(2, '0')}${String(v.getUTCDate()).padStart(2, '0')}T${String(v.getUTCHours()).padStart(2, '0')}${String(v.getUTCMinutes()).padStart(2, '0')}00Z`
      return { start: stamp(utc), end: stamp(new Date(utc.getTime() + 15 * 60 * 1000)) }
    }

    /**
     * Has this row's published clock time already gone by? Compared in UTC against the
     * reader's own clock, because the calendar stores US Eastern and the reader may sit
     * anywhere: '08:30 today' is a warning at 07:00 and a fact at 09:00, in either zone.
     * A fifteen-minute window matches the one the exported calendar file gives a print,
     * so a row does not flip to 'already out' in the minute the numbers land.
     * Only rows carrying a real clock time can be called finished: an earnings date with
     * no announced hour, or a full-day closure, is still in progress, and calling those
     * 'already out' would be a guess rather than a reading.
     */
    function eventPassedOf(row, now = new Date()) {
      if (!row || !row.date) return false
      const clock = row.type === 'closure' ? row.close : row.time
      if (typeof clock !== 'string') return false
      const at = etToDate(row.date, clock)
      if (!at) return false
      return at.getTime() + 15 * 60 * 1000 < (now instanceof Date ? now.getTime() : Date.now())
    }

    /**
     * The event board: everything dated that will move a US book in the coming
     * weeks — earnings, macro prints, exchange closures and monthly expiries —
     * in one chronological list instead of three cards the reader has to
     * interleave by hand.
     *
     * The three sources answer different questions, but they feed one decision:
     * how much room is there between now and the next thing that moves this
     * position. Kept in three stacks the colliding weeks are invisible — an
     * earnings date landing the day after CPI is a different risk from either
     * event alone. One sorted list shows the collision, while the type filter
     * still lets each voice be read on its own.
     *
     * Every row also carries a plain-language consequence: a date answers
     * "when", and "so what" is the half a bare calendar leaves out.
     */
    const EVENT_TYPE_ORDER = ['earnings', 'macro', 'opex', 'closure']
    const EVENT_TYPE_CHIP = { earnings: 'Earnings', macro: 'Macro', closure: 'Closed', opex: 'Expiry' }

    /** Name of a merged row, in the reader's language. */
    function eventTitleOf(row, t, lang) {
      if (row.type === 'earnings') return row.symbol
      if (row.type === 'macro') return t(MACRO_KINDS[row.kind] || row.kind)
      if (row.type === 'opex') return t('Monthly options expiry')
      return lang === 'zh' ? row.nameZh || row.name : row.name
    }

    /** The one secondary fact a row shows without repeating its impact line. */
    function eventDetailOf(row, t) {
      if (row.type === 'earnings') {
        return row.epsForecast == null ? t('time not announced') : `${t('EPS est.')} ${money(row.epsForecast, 'USD')}`
      }
      if (row.type === 'macro') return row.time ? `ET ${row.time}${row.ref ? ` · ${row.ref}` : ''}` : row.ref || null
      if (row.type === 'opex') return t('Third Friday')
      const closure = row.close ? t('Early close {close} ET', { close: row.close }) : t('Closed all day')
      return row.quarterly ? `${closure} · ${t('quarterly')}` : closure
    }

    /** "today" / "tomorrow" / "in 5 days" — the shortest honest distance. */
    function eventWhenOf(row, t) {
      if (row.passed) return t(row.type === 'closure' ? 'already closed' : 'already out')
      if (row.days === 0) return t('today')
      if (row.days === 1) return t('tomorrow')
      return t('in {n} days', { n: row.days })
    }

    /**
     * One consequence per row, phrased as what happens to the book rather than
     * as a restatement of the indicator's name.
     */
    function eventImpactOf(row, t) {
      if (row.type === 'earnings') {
        if (row.session === 'pre') return t('Reports before the open: the open reprices it')
        if (row.session === 'post') return t('Reports after the close: the next open reprices it')
        return t('Time not announced: treat the whole session as exposed')
      }
      if (row.type === 'macro') {
        if (row.passed) return t('Already released: the number is in the tape; what is left is how your positions react to it.')
        if (row.kind === 'cpi') return t('Inflation print: rate expectations reprice every position at once')
        if (row.kind === 'fomc') return t('Rate decision: usually the widest move window of the month')
        if (row.kind === 'jobs') return t('Jobs print: the first input for the next rate move')
        if (row.kind === 'ppi') return t('Pipeline inflation: reads like CPI in miniature')
        if (row.kind === 'pce') return t('The Fed’s preferred inflation gauge, second only to CPI')
        if (row.kind === 'gdp') return t('Growth print: moves index exposure, rarely a single stock')
        return t('Macro print: moves every position at once')
      }
      if (row.type === 'opex') return t('Options expire at the close: volume clusters into the last hour')
      if (row.passed) return t('Already closed for the day: nothing more fills today')
      if (row.close) return t('Closes at {close} ET: later orders wait for the next session', { close: row.close })
      return t('Closed all day: no fills, and prices stand still')
    }

    // The board already answers "what is coming up" for anyone looking at it.
    // A reminder earns its interruption only when the tab is hidden, so this
    // reuses the merged rows (never disagreeing with the screen) and covers the
    // two days where a decision actually has to change: today and tomorrow.
    /** A short tag for the history column: a ticker when there is one, the
     *  print's shorthand otherwise, so the 64px column never clips a sentence. */
    function eventReminderSymbolOf(row, t) {
      if (row.type === 'earnings') return row.symbol
      if (row.type === 'macro') return String(row.kind || 'MACRO').toUpperCase()
      return row.type === 'opex' ? t('Expiry') : t('Closed')
    }
    function eventReminderOf(rows, t, lang) {
      // A print that is already out is not something to prepare for; pinging about it
      // after the fact is noise, and the reader can see it on the board.
      const soon = rows.filter((row) => !row.passed && (row.days === 0 || row.days === 1))
      if (!soon.length) return null
      const todayCount = soon.filter((row) => row.days === 0).length
      // A single event is the common case; "1 events" would read like a bug.
      const title = todayCount
        ? todayCount > 1
          ? t('{n} events today', { n: todayCount })
          : t('Market event today')
        : soon.length > 1
          ? t('{n} events tomorrow', { n: soon.length })
          : t('Market event tomorrow')
      const lines = soon
        .slice(0, 3)
        .map((row) => `${eventTitleOf(row, t, lang)} ${eventWhenOf(row, t)}`)
      const body = lines.join(' · ') + (soon.length > 3 ? ` +${soon.length - 3}` : '')
      // The same reminder also leaves a line in the alert history: a message
      // that only exists as an OS toast is gone the moment it is dismissed,
      // and 'why did I get pinged at 7am' deserves an answer on the panel.
      const items = soon.map((row) => ({
        key: `US:event:${row.date}:${row.type}:${row.symbol || row.kind || row.type}`,
        symbol: eventReminderSymbolOf(row, t),
        hit: 'event',
        type: row.type,
        when: row.days === 0 ? 'today' : 'tomorrow',
      }))
      return { title, body, items }
    }

    function useEventReminder(reminder, today, record) {
      // Keyed on the text itself rather than the object: the rows are
      // recomputed freely, but an identical message must not fire twice on the
      // same day, and tomorrow's message must get through.
      const title = reminder ? reminder.title : ''
      const body = reminder ? reminder.body : ''
      const items = reminder ? reminder.items : null
      // Two signatures on purpose: the history line is written whenever the
      // board learns of the event, but the OS toast still waits for a hidden
      // tab, so opening the panel at noon must not swallow the evening ping.
      useEffect(() => {
        if (!title) return
        const signature = `${today}|${title}|${body}`
        try {
          if (window.localStorage.getItem('tm-ev-logged') === signature) return
          window.localStorage.setItem('tm-ev-logged', signature)
        } catch (_) {
          /* storage denied: one duplicate beats a missing record */
        }
        if (typeof record === 'function' && items && items.length) {
          try {
            record(items)
          } catch (_) {
            /* the history is a convenience; a write failure must not blank the panel */
          }
        }
      }, [title, body, today])
      useEffect(() => {
        if (!title || !notificationsSupported()) return
        if (window.Notification.permission !== 'granted') return
        if (!document.hidden) return
        const signature = `${today}|${title}|${body}`
        try {
          if (window.localStorage.getItem('tm-ev-reminded') === signature) return
          window.localStorage.setItem('tm-ev-reminded', signature)
        } catch {
          /* storage denied: announcing once more is better than silence */
        }
        try {
          new window.Notification(title, { body, tag: 'tm-events' })
        } catch {
          /* some hosts refuse the constructor; the board still lists the rows */
        }
      }, [title, body, today])
    }

    /**
     * Merge the three calendar payloads into one sorted list.
     *
     * `payload` carries the three route answers (`bySymbol`, macro `events`,
     * `closures`, `expiries`) plus the `today` they agree on. `options` carries
     * the display window, the type filter and the symbol filter. Counts are
     * computed before filtering so the type chips can advertise what each one
     * would reveal.
     */
    /**
     * A macro print inside the next two days changes how a single name trades:
     * the whole tape re-prices at once, so a clean setup can be run over by the
     * index. The detail page says so before the reader acts, and says nothing
     * on ordinary days. The server stamps `days` on each release, so no client
     * date arithmetic (and no timezone guess) is involved.
     */
    /**
     * `now` exists so a caller (and a test) can pin the clock: the note is only
     * shown for a print that has not been released yet, and that depends on the
     * time of day, not just the date.
     */
    function macroWatchNote(rows, translator, now = new Date()) {
      const t = typeof translator === 'function' ? translator : makeT('en')
      // `/macro` answers an envelope object with the releases under `events`
      // (lib/trading/api.js), so accept either that object or a bare list —
      // calling `.find` on the object threw and blanked the whole detail page.
      const list = Array.isArray(rows) ? rows : (rows && Array.isArray(rows.events) ? rows.events : [])
      const near = list.find((row) => row && !eventPassedOf(row, now) && (row.days === 0 || row.days === 1))
      if (!near) return null
      return {
        when: near.days === 0 ? t('today') : t('tomorrow'),
        title: MACRO_KINDS[near.kind] || t('Macro'),
        detail: near.time ? `ET ${near.time}` : '',
        impact:
          near.days === 0
            ? t('A macro print today re-prices the whole tape: a clean chart setup can be run over by the index.')
            : t('A macro print tomorrow can move every name at once; size new entries accordingly.'),
      }
    }

    // The "major" board earns its room by following what moves the index and
    // what the reader owns; a full-market calendar buries both under noise.
    const MEGA_CAPS = ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL', 'META', 'TSLA', 'BRK-B', 'TSM', 'AVGO', 'LLY', 'JPM']

    function mergeEventRows(payload, options) {
      const input = payload || {}
      const opts = options || {}
      // Two days is the "do I trade today" window; 7 and 30 are planning
      // windows. Anything else falls back to the widest, never to silent 0.
      const days = opts.days === 2 || opts.days === 7 ? opts.days : 30
      const today = String(input.today || new Date().toISOString().slice(0, 10)).slice(0, 10)
      const type = EVENT_TYPE_ORDER.includes(opts.type) || opts.type === 'exchange' ? opts.type : 'all'
      const needle = String(opts.query || '').trim().toUpperCase()
      const limit = Number.isFinite(opts.limit) ? opts.limit : 20
      // "Held only" narrows one thing: a report on a name the reader does not
      // own is information, not a deadline. Market-wide rows stay, because a
      // CPI print lands on every position whether or not it has a ticker.
      const held = opts.held instanceof Set ? opts.held : new Set(Array.isArray(opts.held) ? opts.held : [])
      const heldOnly = Boolean(opts.heldOnly) && held.size > 0
      // "Major" (the default) keeps a ticker only when it is a mega cap or one
      // of the reader's holdings; market-wide rows always survive. Callers that
      // never name a scope get the whole board, as before.
      const scope = opts.scope === 'major' ? 'major' : 'all'
      const major = opts.major instanceof Set ? opts.major : new Set(MEGA_CAPS)
      const all = []

      const distanceOf = (date) => {
        const distance = daysBetween(date, today)
        return distance !== null && distance >= 0 && distance <= days ? distance : null
      }

      for (const [symbol, event] of Object.entries(input.bySymbol || {})) {
        if (!event || !event.date) continue
        const distance = distanceOf(event.date)
        if (distance === null) continue
        all.push({
          key: `earnings:${symbol}:${event.date}`,
          type: 'earnings',
          date: event.date,
          days: distance,
          symbol,
          session: event.session || 'unknown',
          epsForecast: event.epsForecast == null ? null : event.epsForecast,
        })
      }
      for (const release of input.macro || []) {
        if (!release || !release.date) continue
        const distance = distanceOf(release.date)
        if (distance === null) continue
        all.push({
          key: `macro:${release.kind}:${release.date}`,
          type: 'macro',
          date: release.date,
          days: distance,
          kind: release.kind,
          time: release.time || null,
          ref: release.ref || null,
        })
      }
      for (const row of input.closures || []) {
        if (!row || !row.date) continue
        const distance = distanceOf(row.date)
        if (distance === null) continue
        all.push({
          key: `closure:${row.date}`,
          type: 'closure',
          date: row.date,
          days: distance,
          close: row.close || null,
          name: row.name,
          nameZh: row.nameZh || null,
          quarterly: Boolean(row.quarterly),
        })
      }
      for (const row of input.expiries || []) {
        if (!row || !row.date) continue
        const distance = distanceOf(row.date)
        if (distance === null) continue
        all.push({ key: `opex:${row.date}`, type: 'opex', date: row.date, days: distance })
      }

      // A published time the reader is already past is a finished event, not a coming
      // one: at 19:00 ET the 08:30 print is not today's risk, it is a number already in
      // the tape. Stamped once here so the list, the reminder and the banner cannot
      // disagree about what is still ahead.
      const now = opts.now instanceof Date ? opts.now : new Date()
      for (const row of all) row.passed = eventPassedOf(row, now)

      all.sort(
        (a, b) =>
          a.days - b.days ||
          EVENT_TYPE_ORDER.indexOf(a.type) - EVENT_TYPE_ORDER.indexOf(b.type) ||
          a.date.localeCompare(b.date) ||
          a.key.localeCompare(b.key),
      )

      // A symbol query only ever means "this name's earnings"; the type chips
      // are cleared by the control that sets it, so the two never fight.
      let rows = all
      if (needle) rows = rows.filter((row) => row.type === 'earnings' && row.symbol.toUpperCase().includes(needle))
      else if (type === 'exchange') rows = rows.filter((row) => row.type === 'closure' || row.type === 'opex')
      else if (type !== 'all') rows = rows.filter((row) => row.type === type)
      // Held-only narrows earnings only; macro and exchange rows stay because
      // they land on every position whether or not it has a ticker.
      if (heldOnly) rows = rows.filter((row) => row.type !== 'earnings' || held.has(row.symbol))
      if (scope === 'major') rows = rows.filter((row) => row.type !== 'earnings' || held.has(row.symbol) || major.has(row.symbol))
      // Counts describe the board the reader is actually seeing: a filtered
      // switch that still advertised 1600 shelves has answered the wrong
      // question ever since the scope existed.
      const counts = { earnings: 0, macro: 0, exchange: 0, soon: 0, total: rows.length }
      for (const row of rows) {
        counts[row.type === 'closure' || row.type === 'opex' ? 'exchange' : row.type] += 1
        if (row.days <= 7) counts.soon += 1
      }


      // A merged board only earns its keep if a collision is stated: an earnings
      // print that lands on a CPI morning is one session with two repricing
      // events, not two rows to read in sequence. Counted over the rows that are
      // actually shown, so a filter can never point at something off-screen.
      const visible = rows.slice(0, limit)
      const perDay = new Map()
      for (const row of visible) perDay.set(row.date, (perDay.get(row.date) || 0) + 1)
      for (const row of visible) row.sameDay = (perDay.get(row.date) || 1) - 1

      return { rows: visible, counts, today }
    }

    /**
     * Which watchlist names are actually positions. The brief's action ideas
     * are written server-side from quotes, so the model cannot know whether a
     * line lands on money the reader already has; the panel can, and a
     * suggestion about a holding is a different instruction from one about a
     * name on the list.
     */
    /**
     * The names the reader can actually act on today: what is on the board.
     * A suggestion about a name that is not here is a market observation, not
     * an instruction — the two read the same unless the card says which it is.
     */
    function boardSymbols(rows) {
      const listed = new Set()
      for (const row of rows || []) {
        if (row && typeof row.symbol === 'string' && row.symbol.trim()) listed.add(row.symbol.trim().toUpperCase())
      }
      return listed
    }

    function heldSymbols(rows, costs) {
      const held = new Set()
      for (const row of rows || []) {
        const position = positionOf(row.quote, costOf(costs, row))
        if (position && typeof row.symbol === 'string') held.add(row.symbol.toUpperCase())
      }
      return held
    }

    /**
     * The reader's book, ready for the brief. The server writes the brief from
     * quotes alone, so a suggestion could not tell "you hold 10 shares at $80"
     * from "you watch this name"; the panel holds the cost store and can make
     * the difference explicit. Only positionOf-derived numbers travel: no tags,
     * no notes, no account identity — nothing the brief does not need.
     */
    function heldPositions(rows, costs, limit = 20) {
      const out = []
      const seen = new Set()
      for (const row of rows || []) {
        const position = positionOf(row.quote, costOf(costs, row))
        const symbol = typeof row.symbol === 'string' ? row.symbol.toUpperCase() : ''
        if (!position || !symbol || !(position.shares > 0) || seen.has(symbol)) continue
        seen.add(symbol)
        out.push({
          symbol,
          shares: position.shares,
          cost: position.cost,
          value: position.value,
          pnl: position.pnl,
          today: position.today,
          currency: position.currency,
        })
        if (out.length >= limit) break
      }
      return out
    }

    /**
     * Positions the brief will never mention. The brief reads the watchlist, so
     * a holding that was removed from the list — or bought and never added — is
     * invisible to every action idea written about this account. The cost store
     * still knows, which is why the check lives here rather than server-side:
     * no cost basis is ever sent upstream. Zero shares is a placeholder, not a
     * position, and a row that IS on the list is not orphaned.
     */
    function orphanHoldings(rows, costs, limit = 6) {
      const known = new Set()
      for (const row of rows || []) known.add(trackKey(row))
      const out = []
      for (const [key, entry] of Object.entries(costs || {})) {
        if (!entry || !isNum(entry.shares) || entry.shares <= 0) continue
        if (!isNum(entry.price) || entry.price <= 0) continue
        if (known.has(key)) continue
        const cut = key.indexOf(':')
        const market = cut > 0 ? key.slice(0, cut) : null
        const symbol = cut > 0 ? key.slice(cut + 1) : key
        if (!symbol) continue
        out.push({ key, symbol, market, value: entry.shares * entry.price })
      }
      out.sort((a, b) => b.value - a.value)
      return out.slice(0, limit)
    }

    /**
     * The window shows what is coming; this says what it costs the reader. An
     * earnings date on a name you hold is not the same event as one on a name
     * you watch, and the difference is invisible until the two are put together.
     * Built once per board render, keyed by symbol.
     */
    /**
     * The position that moved the book most today, in money. The totals line
     * already prints how much the day was worth; this names who did it, which is
     * the question a reader actually asks when the number is larger than expected.
     */
    function topMover(rows, costs, currency) {
      const want = String(currency || '').toUpperCase()
      let best = null
      for (const row of rows || []) {
        const position = positionOf(row && row.quote, costOf(costs, row))
        if (!position || !isNum(position.today) || position.today === 0) continue
        if (want && String(position.currency || '').toUpperCase() !== want) continue
        if (!best || Math.abs(position.today) > Math.abs(best.today)) {
          best = { symbol: row.symbol, today: position.today }
        }
      }
      return best
    }

    function positionIndex(rows, costs) {
      const index = new Map()
      for (const row of rows || []) {
        const position = positionOf(row.quote, costOf(costs, row))
        if (position) index.set(row.symbol, position)
      }
      return index
    }

    /**
     * A board is read from the top: the next few dates decide today, the rest is
     * planning. Eight rows is roughly one screen, so the tail waits behind a
     * click instead of pushing the footer off the page.
     */
    function eventPage(rows, expanded, cap = 8) {
      const list = Array.isArray(rows) ? rows : []
      const shown = expanded ? list : list.slice(0, cap)
      return { rows: shown, hidden: list.length - shown.length }
    }

    function EventBoard({ onOpen, rows: watchRows, costs, onCounts }) {
      const { t, lang } = useT()
      // The window choice sticks across refreshes, same contract as the
      // watchlist sort: a bad or missing value just falls back to 30.
      const [days, setDays] = useState(() => {
        try {
          const stored = Number(window.localStorage.getItem('tm-events-window'))
          return stored === 2 || stored === 7 || stored === 30 ? stored : 30
        } catch {
          return 30
        }
      })
      useEffect(() => {
        try {
          window.localStorage.setItem('tm-events-window', String(days))
        } catch {
          /* file:// sandboxes deny storage; the chip must still toggle */
        }
      }, [days])
      // The type chip sticks the same way the window does: a reader who only
      // cares about macro should not have to re-pick it on every reload, and a
      // stale value that no longer exists falls back to the full board.
      const [type, setType] = useState(() => {
        try {
          const stored = window.localStorage.getItem('tm-events-type')
          return stored === 'earnings' || stored === 'macro' || stored === 'exchange' ? stored : 'all'
        } catch {
          return 'all'
        }
      })
      useEffect(() => {
        try {
          window.localStorage.setItem('tm-events-type', type)
        } catch {
          /* storage denied: the chip still filters this session */
        }
      }, [type])
      const [query, setQuery] = useState('')
      // The held filter persists like the two chips above; it is meaningless
      // until a position exists, so the chip only appears when one does.
      const [expanded, setExpanded] = useState(false)
      // The scope is a reading preference, like the window: a reader who has
      // once left the board on the full calendar stays there.
      const [scope, setScope] = useState(() => {
        try {
          return window.localStorage.getItem('tm-events-scope') === 'all' ? 'all' : 'major'
        } catch {
          return 'major'
        }
      })
      useEffect(() => {
        try {
          window.localStorage.setItem('tm-events-scope', scope)
        } catch {}
      }, [scope])
      const [heldOnly, setHeldOnly] = useState(() => {
        try {
          return window.localStorage.getItem('tm-events-held') === '1'
        } catch {
          return false
        }
      })
      useEffect(() => {
        try {
          window.localStorage.setItem('tm-events-held', heldOnly ? '1' : '0')
        } catch {
          /* storage denied: the chip still filters this session */
        }
      }, [heldOnly])
      // Three routes, one board. A single failing source still contributes the
      // other two; the card hides only when every source came back empty.
      const macro = useAsync((signal) => apiGet('/macro?days=30', signal), [])
      const calendar = useAsync((signal) => apiGet('/closures?days=45', signal), [])
      const positions = useMemo(() => positionIndex(watchRows, costs), [watchRows, costs])
      // The board only ever shows mega caps and the reader's own names unless
      // they ask for the whole market, so the request says exactly that: the
      // same rows on screen, a fraction of the bytes on the wire.
      const heldSymbols = useMemo(() => [...positions.keys()].sort(), [positions])
      const heldKey = heldSymbols.join(',')
      const wideWindow = scope === 'all'
      const earnings = useAsync(
        (signal) => apiGet(eventWindowPath({ wide: wideWindow, held: heldSymbols }), signal),
        [wideWindow, heldKey],
      )
      // A search for a name the short window does not carry used to need the
      // market-wide download; one ticker costs a few hundred bytes, so the board
      // asks for exactly that row when the typed ticker is missing.
      const needle = String(query || '').trim().toUpperCase()
      const lookupSymbol = /^[A-Z][A-Z.\-]{0,5}$/.test(needle) ? needle : ''
      const inWindow = useMemo(() => Boolean(eventIndex(earnings.data)[lookupSymbol]), [earnings.data, lookupSymbol])
      const lookup = useAsync(
        (signal) =>
          lookupSymbol && !inWindow
            ? apiGet(`/earnings?days=30&symbol=${encodeURIComponent(lookupSymbol)}`, signal)
            : Promise.resolve(null),
        [lookupSymbol, inWindow],
      )
      const eventMap = useMemo(() => {
        const index = eventIndex(earnings.data)
        const found = lookup.data && Array.isArray(lookup.data.events) ? lookup.data.events[0] : null
        const key = found ? String(found.symbol || '').toUpperCase() : ''
        if (!key || index[key]) return index
        return { ...index, [key]: found }
      }, [earnings.data, lookup.data])
      const loading = earnings.loading || macro.loading || calendar.loading
      const today =
        (earnings.data && earnings.data.today) ||
        (calendar.data && calendar.data.today) ||
        new Date().toISOString().slice(0, 10)
      const merged = useMemo(
        () =>
          mergeEventRows(
            {
              bySymbol: eventMap,
              macro: (macro.data && macro.data.events) || [],
              closures: (calendar.data && calendar.data.closures) || [],
              expiries: (calendar.data && calendar.data.expiries) || [],
              today,
            },
            { days, type, query, heldOnly, held: positions.keys(), scope },
          ),
        [eventMap, macro.data, calendar.data, days, type, query, heldOnly, scope, positions, today],
      )
      const rows = merged.rows
      const counts = merged.counts
      // The jump bar sits above the board and cannot read its state, so the
      // count that matters (how much is coming within a week) is reported up.
      // Keyed on the numbers, not the object, so a re-render cannot loop.
      useEffect(() => {
        if (typeof onCounts === 'function') onCounts({ soon: counts.soon, total: counts.total })
      }, [counts.soon, counts.total])
      const [, recordLog] = useAlertLog()
      useEventReminder(eventReminderOf(rows, t, lang), today, recordLog)
      if (!loading && !counts.total) return null

      const chips = [
        ['all', t('All'), counts.total],
        ['earnings', t('Earnings'), counts.earnings],
        ['macro', t('Macro'), counts.macro],
        ['exchange', t('Exchange'), counts.exchange],
      ]
      // 'Next up' is a prompt to act, so it points at the first event that has not
      // happened yet. A finished print stays in the list, where its row says so.
      const next = rows.find((row) => !row.passed) || null
      return h(
        Card,
        {
          title: [h('span', { key: 'icon' }, Icon({ name: 'calendar', size: 14 })), h('span', { key: 'name' }, t('What is coming up'))],
          className: 'tm-card--events',
          id: 'tm-events-card',
        },
        loading
          ? h(Spinner)
          : h(
              'div',
              { className: 'tm-ev' },
              next
                ? h(
                    // The nearest event is the one a reader is most likely to act
                    // on, so it behaves like its row: an earnings line opens the
                    // name, a macro line stays static because it has no detail page.
                    next.type === 'earnings' && onOpen ? 'button' : 'div',
                    next.type === 'earnings' && onOpen
                      ? {
                          className: 'tm-ev__next tm-ev__next--link',
                          type: 'button',
                          onClick: () => onOpen({ symbol: next.symbol, market: 'US' }),
                        }
                      : { className: 'tm-ev__next' },
                    h('span', { className: 'tm-ev__nextlabel' }, t('Next up')),
                    h(
                      'span',
                      { className: 'tm-ev__nextbody' },
                      `${eventTitleOf(next, t, lang)} · ${eventWhenOf(next, t)}`,
                    ),
                    h('span', { className: 'tm-ev__nexthint' }, eventImpactOf(next, t)),
                  )
                : null,
              h(
                'div',
                { className: 'tm-ev__controls' },
                h(
                  'div',
                  { key: 'types', className: 'tm-ev__chips' },
                  chips.map(([key, label, count]) =>
                    h(
                      'button',
                      {
                        key,
                        type: 'button',
                        className: 'tm-chip' + (type === key && !query.trim() ? ' tm-chip--active' : ''),
                        title: t('Show only {kind}', { kind: label }),
                        onClick: () => {
                          setType(key)
                          setQuery('')
                        },
                      },
                      `${label}${count ? ` ${count}` : ''}`,
                    ),
                  ),
                ),
                h(
                  'div',
                  { key: 'windows', className: 'tm-ev__chips tm-ev__chips--right' },
                  h(
                    'button',
                    {
                      key: 'scope-major',
                      type: 'button',
                      className: 'tm-chip' + (scope !== 'all' ? ' tm-chip--active' : ''),
                      title: t('The default board: your holdings, the mega caps and everything market-wide — not every listed name.'),
                      'aria-pressed': scope !== 'all',
                      onClick: () => setScope('major'),
                    },
                    t('Major'),
                  ),
                  h(
                    'button',
                    {
                      key: 'scope-all',
                      type: 'button',
                      className: 'tm-chip' + (scope === 'all' ? ' tm-chip--active' : ''),
                      title: t('The full list: every listed name reports earnings; the board gets long.'),
                      'aria-pressed': scope === 'all',
                      onClick: () => setScope('all'),
                    },
                    t('Everything'),
                  ),
                  positions.size
                    ? h(
                        'button',
                        {
                          key: 'held',
                          type: 'button',
                          className: 'tm-chip' + (heldOnly ? ' tm-chip--active' : ''),
                          title: t('Only the earnings dates of names you hold; market-wide rows stay'),
                          'aria-pressed': heldOnly,
                          onClick: () => setHeldOnly(!heldOnly),
                        },
                        t('Held only'),
                      )
                    : null,
                  [2, 7, 30].map((option) =>
                    h(
                      'button',
                      {
                        key: option,
                        type: 'button',
                        className: 'tm-chip' + (days === option ? ' tm-chip--active' : ''),
                        onClick: () => setDays(option),
                      },
                      // "2 days" is not a planning window, it is today's desk.
                      option === 2 ? t('Today and tomorrow') : t('{n}d window', { n: option }),
                    ),
                  ),
                ),
              ),
              h(
                'div',
                { className: 'tm-ev__controls' },
                h(
                  'button',
                  {
                    key: 'ics',
                    type: 'button',
                    className: 'tm-chip tm-ev__ics',
                    title: t('Download these rows to import into your calendar'),
                    onClick: () => {
                      const payload = rows.map((row) => ({ date: row.date, type: row.type, time: row.type === 'macro' ? row.time : null, title: eventTitleOf(row, t, lang), impact: eventImpactOf(row, t) }))
                      saveTextFile(`trading-events-${today}.ics`, eventsIcs(payload), 'text/calendar;charset=utf-8')
                    },
                  },
                  t('Save to calendar'),
                ),
                h('input', {
                  key: 'filter',
                  className: 'tm-ev__filter',
                  type: 'search',
                  value: query,
                  placeholder: t('Filter by symbol'),
                  spellCheck: false,
                  onChange: (event) => setQuery(String(event.target.value || '')),
                }),
                h(
                  'span',
                  { key: 'count', className: 'tm-ev__meta' },
                  days === 2
                    ? t('{n} in the next two days', { n: counts.total })
                    : t('{n} total · {soon} within 7 days', { n: counts.total, soon: counts.soon }),
                ),
              ),
              rows.length
                ? h(
                    'div',
                    { className: 'tm-ev__list' },
                    // Quiet week headers keep "which print lands when" readable
                    // when the window spans weeks; a single bucket stays flat.
                    (() => {
                      const page = eventPage(rows, expanded)
                      const shown = page.rows
                      const bucketOf = (row) => (row.days <= 7 ? 0 : row.days <= 14 ? 1 : 2)
                      const spread = shown.length > 3 && new Set(shown.map(bucketOf)).size > 1
                      const labels = [t('This week'), t('Next week'), t('Later')]
                      const list = []
                      let lastBucket = -1
                      for (const row of shown) {
                        const bucket = bucketOf(row)
                        if (spread && bucket !== lastBucket) {
                          list.push(
                            h('div', { key: `bucket:${bucket}`, className: 'tm-ev__group', 'aria-hidden': 'true' }, labels[bucket]),
                          )
                        }
                        lastBucket = bucket
                        const detail = eventDetailOf(row, t)
                        const props = {
                          key: row.key,
                          className:
                            'tm-ev__row tm-ev__row--' +
                            (row.type === 'closure' || row.type === 'opex' ? 'exchange' : row.type) +
                            (row.days <= 7 ? ' tm-ev__row--soon' : '') +
                            (row.days === 0 ? ' tm-ev__row--today' : '') +
                            (row.passed ? ' tm-ev__row--past' : ''),
                          title: [
                            eventTitleOf(row, t, lang),
                            detail,
                            row.sameDay ? t('+{n} same day', { n: row.sameDay }) : null,
                            eventImpactOf(row, t),
                          ]
                            .filter(Boolean)
                            .join(' · '),
                        }
                        if (row.type === 'earnings' && onOpen) {
                          props.type = 'button'
                          props.onClick = () => onOpen({ symbol: row.symbol, market: 'US' })
                        }
                        list.push(
                          h(
                            props.type ? 'button' : 'div',
                            props,
                            h(
                              'span',
                              { className: 'tm-ev__top' },
                              h('span', { className: 'tm-ev__date' }, `${monthDay(row.date)} · ${weekdayLabel(row.date, lang)}`),
                              h('span', { className: 'tm-ev__chip tm-ev__chip--' + row.type }, t(EVENT_TYPE_CHIP[row.type])),
                              h(
                                'span',
                                { className: 'tm-ev__head' },
                                h('span', { className: 'tm-ev__name' }, eventTitleOf(row, t, lang)),
                                detail ? h('span', { className: 'tm-ev__detail' }, detail) : null,
                                row.sameDay
                                  ? h('span', { className: 'tm-ev__same' }, t('+{n} same day', { n: row.sameDay }))
                                  : null,
                              ),
                              h(
                                'span',
                                { className: 'tm-ev__when' + (row.days <= 7 && !row.passed ? ' tm-ev__when--soon' : '') },
                                eventWhenOf(row, t),
                              ),
                            ),
                            h(
                              'span',
                              { className: 'tm-ev__impact' },
                              eventImpactOf(row, t),
                              positions.has(row.symbol)
                                ? h(
                                    'b',
                                    { className: 'tm-ev__held' },
                                    ` · ${t('You hold {amount}', { amount: money(positions.get(row.symbol).value, positions.get(row.symbol).currency) })}`,
                                  )
                                : null,
                            ),
                          ),
                        )
                      }
                      if (page.hidden > 0 || expanded) {
                        list.push(
                          h(
                            'button',
                            { key: 'more', type: 'button', className: 'tm-ev__more', onClick: () => setExpanded(!expanded) },
                            expanded ? t('Show less') : t('Show the other {n}', { n: page.hidden }),
                          ),
                        )
                      }
                      return list
                    })(),
                  )
                : h(
                    'div',
                    { className: 'tm-hint' },
                    query.trim()
                      ? t('No watchlist earnings match that filter.')
                      : t('Nothing in the next {days} days for this filter.', { days }),
                  ),
              h(
                'div',
                { className: 'tm-ev__hint' },
                t('Earnings move one name; macro prints move everything; a half day caps when you can trade.'),
              ),
              counts.macro
                ? h(
                    'div',
                    { className: 'tm-ev__hint' },
                    t('Dates verified against the official calendars (BLS / Fed / BEA)'),
                  )
                : null,
              // Saying where the reminder comes from is what makes it findable:
              // the permission is granted elsewhere, so the board owns the news.
              notificationsSupported() && window.Notification.permission === 'granted'
                ? h(
                    'div',
                    { className: 'tm-ev__hint' },
                    t('Today and tomorrow also arrive as a desktop alert while this tab is hidden.'),
                  )
                : null,
            ),
      )
    }

    // Quotes only move when something asks for them, and this panel usually sits
    // open in a sidebar for hours. One minute is short enough to notice a move
    // and long enough not to hammer the provider; the tick skips hidden tabs.
    const AUTO_REFRESH_MS = 60000

    // The home page is one long column: search, pulse, alerts, the calendar,
    // heat, news, the board, the overview, the brief. These three are the cards
    // a reader opens the panel for, and scrolling to them by hand is the most
    // repeated gesture in the whole panel.
    const JUMP_TARGETS = [
      ['tm-watchlist-card', 'Watchlist'],
      ['tm-events-card', 'Events'],
      ['tm-brief-card', 'Brief'],
    ]
    /**
     * Scrolls a card into view by id. Returns false when the card is not on the
     * page (an empty board renders the starter pool instead), so the caller can
     * stay silent rather than throwing inside a click handler.
     */
    function jumpTo(id) {
      if (typeof document === 'undefined' || !id || typeof document.getElementById !== 'function') return false
      const node = document.getElementById(id)
      if (!node || typeof node.scrollIntoView !== 'function') return false
      node.scrollIntoView({ behavior: 'smooth', block: 'start' })
      return true
    }

    // The brief costs a model call (or a full data round trip for the rule
    // edition), and the panel is opened and closed all day. The last one is
    // kept locally, in the language it was written in: an English paragraph
    // served to a Chinese reader is worse than no brief at all, so a language
    // switch starts from empty.
    const BRIEF_CACHE_KEY = 'tm-brief-last'
    const BRIEF_CACHE_MAX = 200 * 1024
    // A brief is written against one session's prices. Served a day later it is
    // not a convenience but a false statement, so the cache is allowed to live
    // about one trading day and then expires into an empty card.
    const BRIEF_CACHE_TTL = 12 * 60 * 60 * 1000

    function briefStorage() {
      try {
        return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null
      } catch (error) {
        return null
      }
    }

    function readBriefCache(lang) {
      const store = briefStorage()
      if (!store || typeof lang !== 'string') return null
      try {
        const raw = store.getItem(BRIEF_CACHE_KEY)
        if (!raw || raw.length > BRIEF_CACHE_MAX) return null
        const parsed = JSON.parse(raw)
        if (!parsed || parsed.lang !== lang) return null
        if (!isNum(parsed.at) || Date.now() - parsed.at > BRIEF_CACHE_TTL) return null
        const brief = parsed.brief
        if (!brief || typeof brief.headline !== 'string') return null
        return brief
      } catch (error) {
        return null
      }
    }

    // The sector strip belongs to the same run as the paragraph: restoring the
    // text without it would leave a card that looks complete but is missing the
    // context that justified the text.
    function readBriefSectors(lang) {
      const store = briefStorage()
      if (!store || typeof lang !== 'string') return null
      try {
        const raw = store.getItem(BRIEF_CACHE_KEY)
        if (!raw || raw.length > BRIEF_CACHE_MAX) return null
        const parsed = JSON.parse(raw)
        if (!parsed || parsed.lang !== lang) return null
        if (!isNum(parsed.at) || Date.now() - parsed.at > BRIEF_CACHE_TTL) return null
        if (!Array.isArray(parsed.sectors) || !parsed.sectors.length) return null
        return parsed.sectors
      } catch (error) {
        return null
      }
    }

    function writeBriefCache(brief, lang, sectors) {
      const store = briefStorage()
      if (!store || !brief || typeof brief.headline !== 'string' || typeof lang !== 'string') return false
      try {
        const kept = Array.isArray(sectors) && sectors.length ? sectors : null
        const payload = JSON.stringify({ lang, brief, sectors: kept, at: Date.now() })
        if (payload.length > BRIEF_CACHE_MAX) return false
        store.setItem(BRIEF_CACHE_KEY, payload)
        return true
      } catch (error) {
        return false
      }
    }

    // One edition is the truth of the moment; a handful of them is the shape
    // of the day. The ring is small on purpose - old prices lose the argument
    // fast, and a reader is comparing emphases, not auditing content.
    const BRIEF_HISTORY_KEY = 'tm-brief-history'
    const BRIEF_HISTORY_MAX = 10

    function readBriefHistory(lang) {
      const store = briefStorage()
      if (!store || typeof lang !== 'string') return []
      try {
        const raw = store.getItem(BRIEF_HISTORY_KEY)
        if (!raw || raw.length > BRIEF_CACHE_MAX) return []
        const parsed = JSON.parse(raw)
        if (!Array.isArray(parsed)) return []
        return parsed.filter((entry) => entry && entry.lang === lang && entry.brief && typeof entry.brief.headline === 'string')
      } catch (error) {
        return []
      }
    }

    function appendBriefHistory(brief, lang) {
      const store = briefStorage()
      if (!store || !brief || typeof brief.headline !== 'string' || typeof lang !== 'string') return []
      try {
        const kept = readBriefHistory(lang).filter((entry) => JSON.stringify(entry.brief) !== JSON.stringify(brief))
        const next = [{ lang, brief, at: Date.now() }].concat(kept).slice(0, BRIEF_HISTORY_MAX)
        store.setItem(BRIEF_HISTORY_KEY, JSON.stringify(next))
        return next
      } catch (error) {
        return []
      }
    }


    /**
     * The concentration and drift sentences used to exist only inside a
     * generated brief, so a reader who never pressed the button never learned
     * that one name was 42% of the book. They are local arithmetic, and they
     * are shown as soon as there is a cost basis — the brief may then repeat
     * them, which is fine: a warning that appears twice is still one warning.
     */
    function noteParts(line, symbols) {
      const text = typeof line === 'string' ? line : ''
      const known = Array.isArray(symbols) ? symbols.filter((sym) => typeof sym === 'string' && sym) : []
      if (!text || !known.length) return text ? [{ text }] : []
      // Longest first so "GOOGL" is tried before a hypothetical "GOOG", and the
      // boundaries keep "NVDAX" from matching "NVDA".
      const ordered = known.slice().sort((a, b) => b.length - a.length).map((sym) => sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      const pattern = new RegExp('\\b(' + ordered.join('|') + ')\\b', 'g')
      const parts = []
      let last = 0
      let match = pattern.exec(text)
      while (match) {
        if (match.index > last) parts.push({ text: text.slice(last, match.index) })
        parts.push({ symbol: match[0] })
        last = match.index + match[0].length
        match = pattern.exec(text)
      }
      if (last < text.length) parts.push({ text: text.slice(last) })
      return parts
    }

    /** `$1,234` / `1,234美元` — one formatter for every money figure on the card. */
    function dcaMoney(value, currency) {
      const n = isNum(value) ? value : 0
      const text = n.toLocaleString(undefined, { maximumFractionDigits: n >= 1000 ? 0 : 2 })
      return currency === 'USD' || !currency ? `$${text}` : `${text} ${currency}`
    }

    /**
     * The chip says where the month stands; the day of the month is the plan's
     * own line, so repeating it here would only push the status out of the row.
     * A distant due date still counts down: "22 days" is the same fact as
     * "not yet", said in a way the reader can act on.
     */
    /**
     * The chip's colour follows what it says. A plan that is months behind is a
     * warning even on a day whose own due date is still ahead of us.
     */
    function dcaToneOf(state) {
      if (!state || !state.kind) return 'later'
      if (state.kind === 'logged') return 'logged'
      return isNum(state.missed) && state.missed > 1 ? 'late' : state.kind
    }

    function dcaStateText(state, t) {
      if (state.kind === 'logged') return t('Logged this month')
      // A plan that sat out several months is behind first and due later: saying
      // "due today" would let the same reminder appear every month forever.
      const missed = isNum(state.missed) ? state.missed : 0
      if (missed > 1) return t('{n} months behind', { n: missed })
      if (state.kind === 'today') return t('Due today')
      if (state.kind === 'late') return t('Due {n} days ago', { n: Math.abs(state.days) })
      return t('In {n} days', { n: state.days })
    }

    /**
     * Recurring buys. Three jobs, in the order the reader needs them: where this
     * month stands, one click to record the fill into the cost basis, and a form
     * that adds the next plan without a dialog. A plan for a symbol outside the
     * watchlist is still shown — the reminder is the point, not the quote.
     */
    function DcaCard({ rows, costs, onCost, onOpen, onAdd }) {
      const { t } = useT()
      const [plans, setPlans] = useState(() => readDca())
      const [symbol, setSymbol] = useState('')
      const [amount, setAmount] = useState('')
      const [day, setDay] = useState('')
      const now = new Date()
      const month = monthKeyOf(now)
      // A recorded buy shows up only where its symbol is looked up, and the table
      // only looks up rows: a plan for a symbol outside the watchlist would take
      // the money and paint nothing, so the row offers to add it instead.
      const owned = new Set((rows || []).map((row) => String(row.symbol || '').toUpperCase()))
      const quotePrice = (sym) => {
        const row = (rows || []).find((r) => String(r.symbol || '').toUpperCase() === sym)
        const quote = row && row.quote
        return quote && isNum(quote.price) && quote.price > 0 ? quote.price : null
      }
      const save = (next) => {
        setPlans(next)
        writeDca(next)
      }
      const addPlan = () => {
        const sym = symbol.trim().toUpperCase()
        const money = boundOf(amount)
        if (!sym || money === null) return
        const plan = { symbol: sym, market: 'US', amount: money, day: dcaDayOf(day || 1), lastMonth: '' }
        const existing = plans.filter((p) => p.symbol !== sym)
        save(existing.concat(plan))
        setSymbol('')
        setAmount('')
        setDay('')
      }
      const logFill = (plan) => {
        const price = quotePrice(plan.symbol)
        if (price === null) return
        const record = { symbol: plan.symbol, market: plan.market }
        const nextCost = dcaMerge(costOf(costs, record), plan.amount / price, price)
        if (nextCost && typeof onCost === 'function') onCost(record, nextCost)
        save(plans.map((p) => (p === plan ? Object.assign({}, p, { lastMonth: dcaOwedMonth(plan, now) }) : p)))
      }
      const skip = (plan) => save(plans.map((p) => (p === plan ? Object.assign({}, p, { lastMonth: month }) : p)))
      const remove = (plan) => save(plans.filter((p) => p !== plan))
      const total = plans.reduce((sum, plan) => sum + (isNum(plan.amount) ? plan.amount : 0), 0)
      const due = plans.filter((plan) => {
        const state = dcaState(plan, now)
        return state.kind === 'late' || state.kind === 'today'
      }).length
      return h(
        Card,
        {
          title: t('Recurring buys'),
          right: h(
            'span',
            { className: 'tm-hint tm-hint--tiny' },
            plans.length ? `${dcaMoney(total)}${t('/month')}` : null,
          ),
          className: 'tm-card--dca',
          id: 'tm-dca-card',
        },
        plans.length
          ? h(
              'ul',
              { className: 'tm-dca' },
              plans.map((plan) => {
                const state = dcaState(plan, now)
                const price = quotePrice(plan.symbol)
                const shares = price === null ? null : plan.amount / price
                return h(
                  'li',
                  { key: plan.symbol + '@' + plan.day, className: 'tm-dca__row' },
                  h(
                    'div',
                    { className: 'tm-dca__main' },
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'tm-dca__sym',
                        onClick: () => onOpen && onOpen({ symbol: plan.symbol, market: plan.market }),
                      },
                      plan.symbol,
                    ),
                    h('span', { className: 'tm-dca__meta' }, `${dcaMoney(plan.amount)} · `, t('on day {day}', { day: plan.day })),
                    shares !== null
                      ? h('span', { className: 'tm-dca__shares' }, t('≈ {n} shares', { n: shares.toFixed(shares >= 10 ? 2 : 3) }))
                      : null,
                    !owned.has(plan.symbol) && onAdd
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'tm-dca__flag',
                            title: t('A recorded buy shows up only once its symbol is in the watchlist'),
                            onClick: () => onAdd({ symbol: plan.symbol, market: plan.market }),
                          },
                          t('Add to watchlist'),
                        )
                      : null,
                  ),
                  h(
                    'span',
                    { className: 'tm-dca__acts' },
                    h('span', { className: 'tm-dca__state tm-dca__state--' + dcaToneOf(state) }, dcaStateText(state, t)),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'tm-mini',
                        disabled: price === null,
                        title: price === null ? t('A price is needed before the fill can be recorded') : t('Add this buy to the cost basis at the current price'),
                        onClick: () => logFill(plan),
                      },
                      t('Log this buy'),
                    ),
                    state.kind === 'logged'
                      ? null
                      : h('button', { type: 'button', className: 'tm-mini tm-mini--quiet', onClick: () => skip(plan) }, t('Skip this month')),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'tm-mini tm-mini--quiet',
                        'aria-label': t('Remove {symbol}', { symbol: plan.symbol }),
                        title: t('Remove {symbol}', { symbol: plan.symbol }),
                        onClick: () => remove(plan),
                      },
                      '×',
                    ),
                  ),
                )
              }),
            )
          : h('p', { className: 'tm-dca__empty' }, t('No recurring buys yet: add one and the panel watches the day for you.')),
        h(
          'div',
          { className: 'tm-dca__add' },
          h('input', {
            className: 'tm-dca__input',
            placeholder: t('Symbol'),
            'aria-label': t('Symbol'),
            value: symbol,
            onChange: (event) => setSymbol(event.target.value),
          }),
          h('input', {
            className: 'tm-dca__input',
            type: 'number',
            min: '1',
            step: '10',
            placeholder: t('Amount'),
            'aria-label': t('Amount'),
            value: amount,
            onChange: (event) => setAmount(event.target.value),
          }),
          h('input', {
            className: 'tm-dca__input tm-dca__input--day',
            type: 'number',
            min: '1',
            max: '28',
            placeholder: t('Day of month'),
            'aria-label': t('Day of month'),
            title: t('Day of month'),
            value: day,
            onChange: (event) => setDay(event.target.value),
          }),
          h('button', { type: 'button', className: 'tm-btn', onClick: addPlan }, t('Add plan')),
          due > 0
            ? h('span', { className: 'tm-dca__due' }, t('{n} due now', { n: due }))
            : null,
        ),
      )
    }

    function AccountNotesCard({ notes, onOpen, symbols }) {
      const { t } = useT()
      const list = Array.isArray(notes) ? notes.filter((line) => typeof line === 'string' && line) : []
      if (!list.length) return null
      const shown = list.slice(0, 4)
      return h(
        Card,
        {
          title: t('Account notes'),
          right: h('span', { className: 'tm-hint tm-hint--tiny' }, t('From your own cost basis, before any brief')),
          className: 'tm-card--notes',
          id: 'tm-notes-card',
        },
        h(
          'ul',
          { className: 'tm-notes' },
          shown.map((line, i) =>
            h(
              'li',
              { key: 'n' + i, className: 'tm-notes__row' },
              noteParts(line, symbols).map((part, j) =>
                part.symbol
                  ? h(
                      'button',
                      {
                        key: 'p' + j,
                        type: 'button',
                        className: 'tm-notes__sym',
                        onClick: () => onOpen && onOpen({ symbol: part.symbol, market: 'US' }),
                      },
                      part.symbol,
                    )
                  : h('span', { key: 'p' + j }, part.text),
              ),
            ),
          ),
        ),
        list.length > shown.length
          ? h('p', { className: 'tm-notes__more' }, t('{n} more in the brief', { n: list.length - shown.length }))
          : null,
      )
    }

    function HomeView({ onOpen }) {
      const { ui, lang, t } = useT()
      const [alertLog, , clearLog] = useAlertLog()
      const [brief, setBrief] = useState(() => readBriefCache(lang))
      // Old editions stay in a small local ring: a brief read against the
      // morning's prices argues differently than the afternoon's, and the
      // reader should be able to see that drift without re-running anything.
      const [briefHistory, setBriefHistory] = useState(() => readBriefHistory(lang))
      // 0 sits on the newest edition; each step walks one edition deeper into
      // the ring. The ring only answers "what did the morning say"; any new
      // run snaps the reader back to the present.
      const [briefPos, setBriefPos] = useState(0)
      // 1.1: the day's sector board the brief was read against (echoed in the
      // route's meta); shown under the headline so the reader sees the context.
      const [briefSectors, setBriefSectors] = useState(() => readBriefSectors(lang))
      // Which market the listing browser opens on. The crypto tab points it at
      // CRYPTO so "全部币种" lands on the coin directory instead of the US one.
      // The last viewed market is restored on load and written on every change,
      // same localStorage contract as the watchlist sort.
      const [browseMarket, setBrowseMarket] = useState(() => {
        try {
          const stored = String(window.localStorage.getItem('tm-browse-market') || '')
          return stored === 'US' || stored === 'CRYPTO' ? stored : 'US'
        } catch {
          return 'US'
        }
      })
      const [briefError, setBriefError] = useState(null)
      const [briefLoading, setBriefLoading] = useState(false)
      const bootstrap = useAsync((signal) => apiGet('/bootstrap', signal), [])
      // Armed price alerts (localStorage). Read once per page, shared with the
      // detail view through the module-level cell in useAlerts.
      const [alerts] = useAlerts()
      // The recurring-buy card records a fill into the same cost basis the
      // watchlist reads, so both numbers move together.
      const [costs, updateCost] = useCosts()
      // Armed plans are read here too: the row chip and the banner both need them,
      // and reading them once per page keeps the list and the detail page showing
      // the same level.
      const [stops] = useStops()
      // Remembered across sessions: a reader who turned it off does not want it
      // back on after every reload, and one who left it on expects the board to
      // be current when they return to it.
      const [autoRefresh, setAutoRefresh] = useState(() => {
        try {
          return window.localStorage.getItem('tm-auto-refresh') !== '0'
        } catch {
          return true
        }
      })

      const data = bootstrap.data || {}
      const rows = data.items || []
      const aiAvailable = Boolean(data.ai && data.ai.available)
      const aiReason = (data.ai && data.ai.reason) || null
      const owned = useMemo(() => new Set(rows.map((row) => trackKey(row))), [rows])
      // Cost basis lives on this device, so the brief's own lines cannot carry
      // it; these notes are appended next to the action ideas instead.
      // A print inside the window is a date the reader can still size a position
      // against, so the notes ask for the calendar too. It asks for the same URL the
      // rows already read, so the answer comes from the shared cache rather than a
      // second upstream trip — and it only asks when there is a cost basis at all.
      const hasCosts = Object.keys(costs || {}).length > 0
      const calendarSymbols = rows.map((row) => String(row.symbol).toUpperCase()).join(',')
      const notesCalendar = useAsync(
        (signal) => (hasCosts && rows.length ? apiGet(calendarPath(14, rows), signal) : Promise.resolve(null)),
        [hasCosts, calendarSymbols],
      )
      const ownNotes = useMemo(
        () => positionNotes(rows, costs, t, notesCalendar.data),
        [rows, costs, notesCalendar.data, lang],
      )
      const [eventCounts, setEventCounts] = useState(null)
      // Only used to mark a brief's action idea as landing on a real position.
      const heldSet = useMemo(() => heldSymbols(rows, costs), [rows, costs])
      // Same purpose, wider scope: which action ideas talk about something the
      // reader could act on at all.
      const boardSet = useMemo(() => boardSymbols(rows), [rows])
      const hotPrePost = afterHoursMovers(rows)

      const reload = useCallback(() => bootstrap.reload(), [bootstrap])

      useEffect(() => {
        try {
          window.localStorage.setItem('tm-auto-refresh', autoRefresh ? '1' : '0')
        } catch {
          /* storage may be denied; the toggle still works for this session */
        }
      }, [autoRefresh])

      useEffect(() => {
        if (!autoRefresh) return undefined
        const id = window.setInterval(() => {
          // A hidden tab may be a closed laptop lid: waking it with a queue of
          // requests buys nothing the reader can see.
          if (typeof document !== 'undefined' && document.hidden) return
          reload()
        }, AUTO_REFRESH_MS)
        return () => window.clearInterval(id)
      }, [autoRefresh, reload])

      // The host keeps the language preference, so a fresh browser (or another
      // machine) opens the panel in the language the user last chose.
      useEffect(() => {
        if (bootstrap.data && bootstrap.data.settings) applyServerLang(bootstrap.data.settings)
      }, [bootstrap.data])

      // Duplicate the sort/events-window contract for the listing browser: the
      // market the user browsed last is where the browser reopens.
      useEffect(() => {
        try {
          window.localStorage.setItem('tm-browse-market', browseMarket)
        } catch {
          /* storage may be denied; the tab still works, it just forgets */
        }
      }, [browseMarket])

      const addSymbol = useCallback(
        (record) => {
          const symbol = typeof record === 'string' ? record : record && record.symbol
          if (!symbol) return
          apiPost('/watchlist', { symbol, market: record && record.market })
            .then(() => {
              // The search panel and the listing browser both stay open, so a
              // batch can be added; the host reload turns the row into "Added".
              reload()
            })
            .catch((error) => setBriefError(error))
        },
        [reload],
      )

      const removeSymbol = useCallback(
        (symbol) => {
          request(`${'/watchlist/'}${encodeURIComponent(symbol)}`, { method: 'DELETE' })
            .then(() => reload())
            .catch((error) => setBriefError(error))
        },
        [reload],
      )

      const favourite = useCallback(
        (symbol, isFavorite) => {
          request(`${'/watchlist/'}${encodeURIComponent(symbol)}`, { method: 'PATCH', body: { isFavorite } })
            .then(() => reload())
            .catch((error) => setBriefError(error))
        },
        [reload],
      )

      const move = useCallback(
        (from, to) => {
          const symbols = rows.map((row) => row.symbol)
          if (to < 0 || to >= symbols.length) return
          const next = symbols.slice()
          const [moved] = next.splice(from, 1)
          next.splice(to, 0, moved)
          request('/watchlist/order', { method: 'PATCH', body: { symbols: next } })
            .then(() => reload())
            .catch((error) => setBriefError(error))
        },
        [rows, reload],
      )

      const runBrief = useCallback(() => {
        setBriefLoading(true)
        setBriefError(null)
        apiPost('/watchlist/analyze', { lang, positions: heldPositions(rows, costs) })
          .then((value) => {
            // The route answers { brief, meta }; tolerate a flattened payload too.
            const nextBrief = value && value.brief ? value.brief : value && value.headline !== undefined ? value : null
            const nextSectors = value && value.meta && Array.isArray(value.meta.sectors) ? value.meta.sectors : null
            setBrief(nextBrief)
            setBriefSectors(nextSectors)
            writeBriefCache(nextBrief, lang, nextSectors)
            if (nextBrief) setBriefHistory(appendBriefHistory(nextBrief, lang))
            setBriefPos(0)
            setBriefSectors(value && value.meta && Array.isArray(value.meta.sectors) ? value.meta.sectors : null)
            // The brief card sits below the watchlist; after generating, bring
            // the fresh answer into view instead of leaving the reader at the
            // button they pressed. The skeleton is already feedback, so the
            // scroll only fires once the answer lands.
            const card = document.getElementById('tm-brief-card')
            if (card && card.scrollIntoView) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
          })
          .catch((error) => setBriefError(error))
          .then(() => setBriefLoading(false))
      }, [lang, rows, costs])

      return h(
        'div',
        { className: 'tm-home' },
        h(SearchBox, { onOpen, onAdd: addSymbol, owned, held: (row) => heldSet.has(String(row.symbol || '').toUpperCase()), rows }),
        h(
          'nav',
          { className: 'tm-jump', 'aria-label': t('Jump to') },
          h('span', { className: 'tm-jump__k' }, t('Jump to')),
          JUMP_TARGETS.map(([id, label]) => {
            const badge = id === 'tm-events-card' && eventCounts && eventCounts.soon > 0 ? String(eventCounts.soon) : null
            return h(
              'button',
              {
                key: id,
                type: 'button',
                className: 'tm-jump__btn',
                title: badge ? t('{n} in the next seven days', { n: eventCounts.soon }) : undefined,
                onClick: () => jumpTo(id),
              },
              t(label),
              badge ? h('span', { className: 'tm-jump__n' }, badge) : null,
            )
          }),
        ),
        h(ErrorNote, { error: bootstrap.error, onRetry: reload }),
        h(PulseStrip, { rows, onOpen }),
        h(AlertsBanner, { rows, alerts, costs, stops, onOpen }),
        h(AlertLogCard, { entries: alertLog, onOpen, onClear: clearLog }),
        h(EventBoard, { onOpen, rows, costs, onCounts: setEventCounts }),
        h(HeatStrip, { rows, onOpen }),
        // Sector heat and the market overview answer the same "what is the tape" question side by side,
        // on a narrow panel they fall back to stacked full-width cards.
        h(MarketOverview, {
          onOpen,
          onAdd: addSymbol,
          owned,
          rows,
          held: heldSet,
          onBrowse: (target) => {
            setBrowseMarket(target || 'US')
            setStore({ browseMode: true })
          },
        }),
        // Extended hours is short while the sector board is tall: pairing them
        // left one half blank depending on the session, so the two only share
        // a row when extended hours actually has movers to show.
        hotPrePost.length
          ? h('div', { className: 'tm-pair' }, h(AfterHoursCard, { rows, onOpen }), h(SectorHeatCard, { onOpen }))
          : h(SectorHeatCard, { onOpen }),
        h(WatchlistCard, {
          rows,
          alerts,
          costs,
          stops,
          loading: bootstrap.loading,
          error: null,
          onOpen,
          onRemove: removeSymbol,
          onFavorite: favourite,
          onMove: move,
          onRefresh: reload,
          autoRefresh,
          onToggleAutoRefresh: () => setAutoRefresh((on) => !on),
          browseMode: ui.browseMode,
          onToggleBrowse: () => setStore({ browseMode: !ui.browseMode }),
          identity: data.identity || null,
        }),
        h(DcaCard, { rows, costs, onCost: updateCost, onOpen, onAdd: addSymbol }),
        h(AccountNotesCard, {
          notes: ownNotes,
          onOpen,
          symbols: rows.map((row) => String(row.symbol || '').toUpperCase()).filter(Boolean),
        }),
        ui.browseMode
          ? h(
              Card,
              {
                title: t('Browse all US listings'),
                right: h('span', { className: 'tm-hint tm-hint--tiny' }, t('Everything listed on NASDAQ, NYSE and AMEX')),
              },
              h(UniverseBrowser, { onAdd: addSymbol, onOpen, owned, initialMarket: browseMarket }),
            )
          : null,
        rows.length ? null : h(StarterPool, { recommendations: data.recommendations, onAdd: addSymbol, onOpen }),
        h(BriefCard, {
          brief: briefPos > 0 ? (briefHistory[briefPos - 1] ? briefHistory[briefPos - 1].brief : brief) : brief,
          sectors: briefSectors,
          positions: ownNotes,
          held: heldSet,
          board: boardSet,
          editions: briefHistory.length
            ? {
              count: briefHistory.length + 1,
              pos: briefPos,
              onOlder: () => setBriefPos((pos) => Math.min(pos + 1, briefHistory.length)),
              onNewer: () => setBriefPos((pos) => Math.max(0, pos - 1)),
            }
            : null,
          onRun: runBrief,
          loading: briefLoading,
          error: briefError,
          aiAvailable,
          aiReason,
          onOpen,
        }),
        // One readable line per market ("US: yahoo · HK: yahoo · …"); the raw
        // chains payload used to be dumped here as JSON, which read as garbage.
        // With no chain at all the label used to stand alone trailing a colon,
        // so the line is dropped entirely instead.
        ((chains) =>
          chains
            ? h('p', { className: 'tm-hint tm-hint--tiny' }, t('Market data providers: {chains}', { chains }))
            : null)(
          Object.keys(data.chains || {})
            .map((k) => `${k}: ${(((data.chains || {})[k] || {}).primary) || '—'}`)
            .join(' · '),
        ),
      )
    }

    /**
     * The Trading Mode main panel. The host mounts this when the sidebar row with
     * the same id is selected, so the page is reachable before any conversation
     * exists — the sidebar row, not the session header, is now the primary entry.
     */
    /**
     * A blank panel is the worst failure mode this plugin can have: the reader
     * sees an empty page and has nothing to report. React unmounts the whole
     * tree when a render or effect throws, so the fallback has to live above
     * the app, print the browser's own message, and offer one way out.
     */
    class CrashBoundary extends react.Component {
      constructor(props) {
        super(props)
        this.state = { error: null, copied: false }
      }
      static getDerivedStateFromError(error) {
        return { error: error || new Error('unknown error'), copied: false }
      }
      componentDidCatch(error) {
        try {
          // Kept visible for a bug report; the panel itself shows the message.
          console.error('[trading-mode] render failed', error)
        } catch (_) {
          /* a host without console must still draw the fallback */
        }
      }
      render() {
        const { error } = this.state
        if (!error) return this.props.children
        const t = this.props.t || ((text) => text)
        const message = String((error && error.message) || error || '')
        return h(
          'div',
          { className: 'tm-page tm-crash', role: 'alert' },
          h('h2', { className: 'tm-crash__title' }, t('Trading Mode failed to render')),
          h('p', { className: 'tm-crash__hint' }, t('Something in this panel threw before it could draw. The message below is what the browser reported.')),
          h('pre', { className: 'tm-crash__msg' }, message || t('No message was provided.')),
          h(
            'button',
            {
              type: 'button',
              className: 'tm-btn' + (this.state.copied ? ' tm-btn--ghost' : ''),
              onClick: () => {
                // A blank panel is a dead end only when the report cannot leave
                // the machine; one click hands the text to the clipboard.
                try {
                  Promise.resolve()
                    .then(() => navigator.clipboard.writeText('[trading-mode panel] ' + message))
                    .then(() => this.setState({ copied: true }))
                    .catch(() => {})
                } catch (_) {
                  /* clipboard can be blocked; the text is still on screen */
                }
              },
            },
            this.state.copied ? t('Copied') : t('Copy this message'),
          ),
          h(
            'button',
            { type: 'button', className: 'tm-btn', onClick: () => { try { window.location.reload() } catch (_) { /* nothing to do */ } } },
            t('Reload the panel'),
          ),
        )
      }
    }
    /** Reads the translator once and hands it to the class above. */
    function PanelBoundary({ children }) {
      const { t } = useT()
      return h(CrashBoundary, { t }, children)
    }

    /**
     * Reports when the host gives the panel no visible area. A zero-height slot
     * clips every child, so the DOM is right and the screen is empty; the only
     * way to say anything from inside is the intersection ratio, and the notice
     * is positioned fixed so the clipping ancestor cannot hide it too.
     */
    function useSlotNotice() {
      const [blind, setBlind] = useState(false)
      const node = useRef(null)
      useEffect(() => {
        const el = node.current
        if (!el || typeof IntersectionObserver !== 'function') return undefined
        const watch = new IntersectionObserver((entries) => {
          const entry = entries && entries[0]
          if (!entry) return
          const box = entry.boundingClientRect || {}
          const height = typeof box.height === 'number' ? box.height : 0
          setBlind(entry.intersectionRatio === 0 && height < 8)
        })
        watch.observe(el)
        return () => {
          watch.disconnect()
        }
      }, [])
      return [node, blind]
    }

    function TradingApp() {
      const { ui, t } = useT()
      // One scroll surface for both screens: opening a symbol must not inherit the
      // row's offset, or a click from row eight lands halfway down the new page.
      const bodyRef = useRef(null)
      const [scrolledDown, setScrolledDown] = useState(false)
      useEffect(() => {
        const node = bodyRef.current
        if (node) node.scrollTop = 0
        setScrolledDown(false)
      }, [ui.view, ui.symbol])
      const [statusForAi, setStatusForAi] = useState(null)
      const [pageRef, blindSlot] = useSlotNotice()

      useEffect(() => {
        if (statusForAi) return undefined
        let alive = true
        apiGet('/status')
          .then((value) => {
            if (!alive) return
            setStatusForAi(value)
            if (value && value.settings) applyServerLang(value.settings)
          })
          .catch(() => {})
        return () => {
          alive = false
        }
      }, [statusForAi])

      const aiAvailable = Boolean(statusForAi && statusForAi.ai && statusForAi.ai.available)
      const aiReason = (statusForAi && statusForAi.ai && statusForAi.ai.reason) || null

      const [help, setHelp] = useState(false)
      useEffect(() => {
        const onKey = (event) => {
          if (wantsHelp(event)) {
            event.preventDefault()
            setHelp((open) => !open)
            return
          }
          if (event.key === 'Escape' && !event.defaultPrevented) setHelp(false)
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [])

      // Every card hands this the same shape ({symbol, market}), so the detail
      // step can be reused by the keyboard navigation inside the detail view too.
      const openDetail = (target) => {
        const record = typeof target === 'string' ? { symbol: target } : target || {}
        if (!record.symbol) return
        setStore({ view: 'detail', symbol: record.symbol, symbolMarket: record.market || null })
      }

      return h(
        'section',
        { className: 'tm-page tm-scheme--' + effectiveTheme(ui), role: 'region', 'aria-label': 'DSH Trading Mode', ref: pageRef },
        // A page that mounts but is clipped by the host is indistinguishable from
        // a page that never mounted. This pin sits outside the flow and outside
        // the clip, so its presence answers that question at a glance.
        h('div', { className: 'tm-pin', 'aria-hidden': 'true' }, 'TM'),
        blindSlot
          ? h(
              'div',
              { className: 'tm-zero', role: 'alert' },
              h('b', null, t('The panel has no visible area')),
              h('span', null, t('The host gave this slot zero height, so everything below is clipped. Enlarge the window or reopen the panel; the page itself is rendering.')),
            )
          : null,
        h(
          'header',
          { className: 'tm-header' },
          h('span', { className: 'tm-header__brand' }, h(Icon, { name: 'chart' }), 'DSH Trading Mode'),
          h(
            'nav',
            { className: 'tm-tabs' },
            h('button', { className: 'tm-tab' + (ui.view === 'home' ? ' tm-tab--active' : ''), onClick: () => setStore({ view: 'home' }) }, t('Home')),
            ui.symbol
              ? h('button', { className: 'tm-tab' + (ui.view === 'detail' ? ' tm-tab--active' : ''), onClick: () => setStore({ view: 'detail' }) }, ui.symbol)
              : null,
          ),
          h(StatusStrip, {
            // The /status payload is already flat (providers/chains sit at the top
            // level), so pass the payload itself — reading `.status` yielded
            // undefined and the strip rendered "0/0 sources ready".
            status: statusForAi || null,
            ai: statusForAi && statusForAi.ai,
            watchlistBackend: statusForAi && statusForAi.watchlist && statusForAi.watchlist.backend,
            cacheBackend: statusForAi && statusForAi.config && statusForAi.config.cacheBackend,
          }),
          h(
            'div',
            { className: 'tm-header__tail' },
            h(MarketClock),
            h(
              'button',
              {
                className: 'tm-iconbtn tm-header__help',
                title: t('Keyboard shortcuts (?)'),
                'aria-expanded': help ? 'true' : 'false',
                onClick: () => setHelp((open) => !open),
              },
              '?',
            ),
            h(ThemeToggle),
            h(LangToggle),
          ),
        ),
        h(
          'div',
          {
            className: 'tm-body',
            ref: bodyRef,
            // Only the threshold crossing matters, so the state flips twice per
            // visit instead of once per scroll event.
            onScroll: (event) => {
              const next = topButtonVisible(event.currentTarget.scrollTop)
              setScrolledDown((shown) => (shown === next ? shown : next))
            },
          },
          ui.view === 'detail' && ui.symbol
            ? h(DetailView, { symbol: ui.symbol, market: ui.symbolMarket || null, onBack: () => setStore({ view: 'home' }), aiAvailable, aiReason, onOpen: openDetail })
            : h(HomeView, { onOpen: openDetail }),
        ),
        help
          ? h(
              'div',
              {
                className: 'tm-help',
                role: 'dialog',
                'aria-modal': 'true',
                'aria-label': t('Keyboard shortcuts'),
                onClick: () => setHelp(false),
              },
              h(
                'div',
                { className: 'tm-help__card', onClick: (event) => event.stopPropagation() },
                h(
                  'div',
                  { className: 'tm-help__head' },
                  h('span', { className: 'tm-help__title' }, t('Keyboard shortcuts')),
                  h(
                    'button',
                    { className: 'tm-iconbtn', title: t('Close'), onClick: () => setHelp(false) },
                    h(Icon, { name: 'close' }),
                  ),
                ),
                h(
                  'dl',
                  { className: 'tm-help__list' },
                  SHORTCUTS.map((row) =>
                    h(
                      'div',
                      { className: 'tm-help__row', key: row.keys },
                      h('dt', null, h('kbd', { className: 'tm-kbd' }, row.keys)),
                      h('dd', null, t(row.label)),
                    ),
                  ),
                ),
                h('p', { className: 'tm-help__title tm-help__title--sub' }, t('What the marks mean')),
                h(
                  'dl',
                  { className: 'tm-help__list' },
                  LEGEND.map((row) =>
                    h(
                      'div',
                      { className: 'tm-help__row', key: row.mark },
                      h('dt', null, h('span', { className: 'tm-kbd tm-kbd--mark' }, t(row.mark))),
                      h('dd', null, t(row.label)),
                    ),
                  ),
                ),
                h('p', { className: 'tm-help__title tm-help__title--sub' }, t('Panel status')),
                h(
                  'dl',
                  { className: 'tm-help__list' },
                  diagnostics(t).map((row) =>
                    h(
                      'div',
                      { className: 'tm-help__row', key: row.k },
                      h('dt', { className: 'tm-help__key' }, row.k),
                      h('dd', null, row.v),
                    ),
                  ),
                ),
                h(
                  'button',
                  {
                    className: 'tm-help__copy',
                    type: 'button',
                    title: t('Copy these rows, the browser and the panel size as text'),
                    onClick: () => {
                      const text = diagnosticsText(t)
                      try {
                        if (typeof navigator !== 'undefined' && navigator.clipboard) {
                          navigator.clipboard.writeText(text)
                        }
                      } catch (_) {}
                    },
                  },
                  t('Copy diagnostics'),
                ),
              ),
            )
          : null,
        scrolledDown
          ? h(
              'button',
              {
                className: 'tm-top',
                title: t('Back to the top'),
                onClick: () => {
                  const node = bodyRef.current
                  if (node && typeof node.scrollTo === 'function') node.scrollTo({ top: 0, behavior: 'smooth' })
                  else if (node) node.scrollTop = 0
                },
              },
              '↑ ' + t('Top'),
            )
          : null,
        h(
          'footer',
          { className: 'tm-footer' },
          h('span', null, t('Market research only — no order routing, no brokerage connection. Market data may be delayed.')),
          h('span', null, t('AI output is generated from system-supplied structured data; it is not financial advice.')),
        ),
      )
    }

    // The sidebar row and its main panel share this id: the host sidebar resolves
    // the row's id to the panel key it selects. Order 2 keeps the row directly
    // below the shipped 插件市场 row (order 1) and above 自动化任务 (order 10), so
    // it stays visible without scrolling even when the window is short.
    // The panel body scrolls on its own, so the browser's own back-to-top never
    // appears. A page of eight cards is about three screens tall at 1279px, which
    // is far enough that the way back is worth one tap.
    const TOP_BUTTON_AFTER = 600

    /** Whether the floating "back to top" chip is worth showing. */
    function topButtonVisible(scrollTop) {
      return isNum(scrollTop) && scrollTop > TOP_BUTTON_AFTER
    }

    const PANEL_ID = 'trading-mode'
    const SIDEBAR_ORDER = 2

    /** Sidebar row glyph; the host passes the size its navigation uses. */
    function TradingNavIcon({ size }) {
      return h(Icon, { name: 'chart', size: typeof size === 'number' && size > 0 ? size : 16 })
    }

    // -------------------------------------------------------------------- css
    const CSS = `
      /* Theme (user request m11109). The panel paints every surface from its OWN
         opaque palette instead of the host alias tokens: a custom DSH theme (or
         a portal mounted outside the themed subtree) can leave
         \`--dsw-alias-bg-overlay\` undefined, and \`var(--token, fallback)\` is
         then invalid at computed-value time — the declaration loses the property
         entirely, so the panel turns transparent instead of falling back.
         Literal colours cannot fail that way, which is what keeps the panel
         opaque. \`.tm-scheme--dark\` = white on black (default),
         \`.tm-scheme--light\` = black on white. */
      .tm-crash { padding: 18px 16px; display: grid; gap: 10px; align-content: start; }
      .tm-crash__title { margin: 0; font-size: 15px; font-weight: 600; }
      .tm-crash__hint { margin: 0; font-size: 12px; line-height: 1.6; color: var(--tm-text-dim, #9aa4b2); }
      .tm-crash__msg { margin: 0; padding: 10px 12px; border-radius: 8px; background: var(--tm-tile, #1a1a21); border: 1px solid var(--tm-border-1, #26262e); font-size: 11.5px; white-space: pre-wrap; word-break: break-word; color: var(--tm-text, #ffffff); }
      .tm-page { --tm-bg: #000000; --tm-surface: #0c0c0f; --tm-surface-2: #191920; --tm-overlay: #111116; --tm-text: #ffffff; --tm-text-dim: #b6b6c2; --tm-border-1: #26262e; --tm-border-2: #3a3a46; --tm-brand: #4b8bf5; --tm-up: #35c98a; --tm-down: #ff6b5e; --tm-up-ink: #6fd0a0; --tm-down-ink: #eba294; --tm-up-soft: rgba(53,201,138,.16); --tm-down-soft: rgba(255,107,94,.16); --tm-warn: #e3b341; --tm-err: #e0836f; --tm-ma20: #e0b64a; --tm-ma50: #5aa7e0; --tm-ma200: #b07de0; --tm-vol: rgba(120,130,150,.28); --tm-vol-up: rgba(53,201,138,.35); --tm-tile: #1a1a21; --tm-hover: rgba(255,255,255,.055); --tm-shadow: 0 1px 2px rgba(0,0,0,.45); --tm-shadow-pop: 0 18px 44px rgba(0,0,0,.6); --tm-focus: rgba(75,139,245,.22); --tm-btn-bg: #1b1b22; }
      .tm-page.tm-scheme--light { --tm-bg: #f4f4f8; --tm-surface: #ffffff; --tm-surface-2: #e8e8ef; --tm-overlay: #ffffff; --tm-text: #101014; --tm-text-dim: #55555f; --tm-border-1: #e1e1e8; --tm-border-2: #c5c5d0; --tm-brand: #2563eb; --tm-up: #0f7a4d; --tm-down: #c02a1e; --tm-up-ink: #0b5c3a; --tm-down-ink: #9c2519; --tm-up-soft: rgba(15,122,77,.12); --tm-down-soft: rgba(192,42,30,.12); --tm-warn: #8a6400; --tm-err: #b02a1c; --tm-ma20: #9a7b00; --tm-ma50: #1f6fb2; --tm-ma200: #7a45b5; --tm-vol: rgba(90,100,120,.22); --tm-vol-up: rgba(15,122,77,.28); --tm-tile: #f6f6f9; --tm-hover: rgba(16,16,20,.05); --tm-shadow: 0 1px 2px rgba(16,16,20,.05), 0 2px 8px rgba(16,16,20,.04); --tm-shadow-pop: 0 18px 40px rgba(16,16,20,.14), 0 2px 8px rgba(16,16,20,.05); --tm-focus: rgba(37,99,235,.13); --tm-btn-bg: #ffffff; }
      /* One ring for everything reachable by Tab: the panel carries a lot of
         small buttons, and the browser default is invisible on these surfaces. */
      .tm-page :focus-visible { outline: 2px solid var(--tm-brand, #4b8bf5); outline-offset: 2px; }
      .tm-page :focus:not(:focus-visible) { outline: none; }
      /* Point the host alias names at the panel palette so every rule below
         follows the scheme without a second set of values. */
      .tm-page { --dsw-alias-bg-base: var(--tm-bg); --dsw-alias-bg-layer-1: var(--tm-surface); --dsw-alias-bg-layer-2: var(--tm-surface-2); --dsw-alias-bg-overlay: var(--tm-overlay); --dsw-alias-label-primary: var(--tm-text); --dsw-alias-label-secondary: var(--tm-text-dim); --dsw-alias-border-l1: var(--tm-border-1); --dsw-alias-border-l2: var(--tm-border-2); --dsw-alias-brand-primary: var(--tm-brand); --dsw-alias-brand: var(--tm-brand); --dsw-alias-layer-1: var(--tm-surface); --dsw-alias-layer-2: var(--tm-surface-2); --dsw-alias-text-muted: var(--tm-text-dim); --dsw-alias-state-warn-primary: var(--tm-warn); }

      .tm-themes { display: inline-flex; border: 1px solid var(--tm-border-2, #3a3a46); border-radius: 999px; overflow: hidden; }
      .tm-thm { border: 0; background: transparent; color: var(--tm-text-dim, #b6b6c2); font: inherit; font-size: 11px; padding: 2px 9px; cursor: pointer; line-height: 1.6; }
      .tm-thm + .tm-thm { border-left: 1px solid var(--tm-border-1, #26262e); }
      .tm-thm:hover { background: var(--tm-hover, #191920); color: var(--tm-text, #ffffff); }
      .tm-thm--active { background: var(--tm-brand, #4b8bf5); color: #fff; }

      .tm-session { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--tm-text-dim, #b6b6c2); border: 1px solid var(--tm-border-1, #26262e); border-radius: 999px; padding: 2px 9px; white-space: nowrap; cursor: help; }
      .tm-session__dot { width: 7px; height: 7px; border-radius: 50%; background: var(--tm-text-dim, #b6b6c2); opacity: .45; flex: 0 0 auto; }
      .tm-session--open .tm-session__dot { background: var(--tm-up, #35c98a); opacity: 1; }
      .tm-session--pre .tm-session__dot, .tm-session--post .tm-session__dot { background: var(--tm-warn, #e3b341); opacity: 1; }
      .tm-session__clock { color: var(--tm-text, #ffffff); font-variant-numeric: tabular-nums; }
      .tm-session__note { color: var(--tm-text-dim, #b6b6c2); font-size: 10px; max-width: 12em; overflow: hidden; text-overflow: ellipsis; }
      .tm-session--holiday .tm-session__dot { opacity: 1; }

      .tm-holdings { display: flex; flex-direction: column; gap: 2px; }
      .tm-hold { display: grid; grid-template-columns: 64px minmax(0, 1fr) minmax(56px, 128px) 56px; align-items: center; gap: 8px; padding: 3px 4px; border: 0; background: transparent; text-align: left; font-variant-numeric: tabular-nums; }
      button.tm-hold { cursor: pointer; border-radius: 8px; }
      button.tm-hold:hover { background: var(--tm-border-0, rgba(255, 255, 255, 0.05)); }
      .tm-hold__sym { font-size: 12px; font-weight: 600; color: var(--tm-text, #ffffff); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .tm-hold__name { font-size: 11.5px; color: var(--tm-text-dim, #b6b6c2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .tm-hold__bar { display: block; height: 6px; border-radius: 999px; background: var(--tm-border-1, rgba(255, 255, 255, 0.12)); overflow: hidden; }
      .tm-hold__fill { display: block; height: 100%; border-radius: 999px; background: var(--tm-brand, #4b8bf5); }
      .tm-hold__w { font-size: 11.5px; color: var(--tm-text, #ffffff); text-align: right; }
      .tm-sectors { display: flex; flex-direction: column; gap: 3px; }
      .tm-sector { display: grid; grid-template-columns: minmax(0, 1fr) minmax(80px, 220px) 52px; align-items: center; gap: 10px; padding: 2px 0; font-variant-numeric: tabular-nums; }
      .tm-sector__name { font-size: 11.5px; color: var(--tm-text, #ffffff); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .tm-sector__bar { display: block; height: 6px; border-radius: 999px; background: var(--tm-border-1, rgba(255, 255, 255, 0.12)); overflow: hidden; }
      .tm-sector__fill { display: block; height: 100%; border-radius: 999px; background: var(--tm-brand, #4b8bf5); }
      .tm-brief__block--own { border-left: 2px solid color-mix(in srgb, var(--tm-brand,#4b8bf5) 45%, transparent); padding-left: 10px; }
    .tm-brief__own-note { margin-left: 8px; font-size: 11px; font-weight: 400; color: var(--tm-muted,#9aa0aa); }
    .tm-news { display: flex; flex-direction: column; gap: 2px; padding: 4px 8px 10px; }
    .tm-news--digest { display: block; padding-top: 2px; }
    .tm-news__row + .tm-news__row { border-top: 1px solid var(--tm-border,#2a2a34); }
    .tm-news__row { display: flex; align-items: baseline; gap: 10px; padding: 8px 6px; border-radius: 8px; color: inherit; text-decoration: none; }
    .tm-news__row:hover { background: color-mix(in srgb, var(--tm-brand,#4b8bf5) 8%, transparent); }
    .tm-news__title { flex: 1; min-width: 0; font-size: 13px; line-height: 1.45; color: var(--tm-text,#ffffff); }
    .tm-news__meta { flex: 0 0 auto; display: flex; align-items: baseline; gap: 8px; font-size: 11px; color: var(--tm-muted,#9aa0aa); white-space: nowrap; }
    .tm-news__age { font-variant-numeric: tabular-nums; }
    .tm-news__body { display: flex; flex: 1 1 auto; min-width: 0; align-items: baseline; gap: 10px; color: inherit; text-decoration: none; }
    .tm-news__filter { display: inline-flex; align-items: center; gap: 8px; }
      .tm-news__retry { margin-left: 10px; padding: 1px 7px; font-size: 10.5px; line-height: 1.55; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l1, #333); background: transparent; color: var(--dsw-alias-label-secondary, #8f8f8f); cursor: pointer; }
      .tm-news__retry:hover:not([disabled]) { color: inherit; border-color: var(--dsw-alias-border-l2, #4a4a4a); }
      .tm-news__retry[disabled] { opacity: .5; cursor: default; }
    .tm-news__chip { padding: 2px 9px; border-radius: 999px; font-size: 11px; line-height: 1.5; cursor: pointer; background: transparent; color: var(--tm-muted,#9aa0aa); border: 1px solid color-mix(in srgb, var(--tm-text,#ffffff) 16%, transparent); }
    .tm-news__chip:hover { color: var(--tm-text,#ffffff); }
    .tm-news__chip--on { color: var(--tm-brand,#4b8bf5); border-color: color-mix(in srgb, var(--tm-brand,#4b8bf5) 55%, transparent); }
    .tm-news__empty { margin: 6px 8px 10px; font-size: 12px; color: var(--tm-muted,#9aa0aa); }
    @media (max-width: 620px) {
      .tm-news__row { flex-wrap: nowrap; }
      .tm-news__body { flex-wrap: wrap; }
      .tm-news__meta { flex: 1 0 100%; justify-content: flex-end; margin-top: 2px; }
      .tm-news__title { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    }
    .tm-sector__w { font-size: 11.5px; color: var(--tm-text-dim, #b6b6c2); text-align: right; }
      .tm-arb { display: flex; align-items: center; gap: 10px; margin: 2px 0 10px; }
      .tm-arb__cap { flex: 0 0 auto; font-size: 11.5px; font-weight: 600; padding: 2px 9px; border-radius: 999px; background: color-mix(in srgb, var(--tm-brand, #4b8bf5) 16%, transparent); color: var(--tm-brand, #4b8bf5); }
      .tm-arb__track { position: relative; flex: 1; height: 6px; border-radius: 999px; background: color-mix(in srgb, var(--tm-brand, #4b8bf5) 16%, transparent); }
      .tm-arb__track--flat { opacity: .45; }
      .tm-arb__mean { position: absolute; top: 50%; width: 10px; height: 10px; border-radius: 999px; background: var(--tm-brand, #4b8bf5); transform: translate(-50%, -50%); }
      .tm-arb__pin { position: absolute; top: -4px; width: 2px; height: 14px; border-radius: 1px; background: var(--tm-text, #ddd); transform: translateX(-50%); }
      .tm-arb__pin--out { background: var(--tm-warn, #e3b341); }
      .tm-rate { margin-top: 10px; padding-top: 9px; border-top: 1px solid var(--tm-border-1, #2a2a33); display: grid; gap: 7px; }
      .tm-rate:first-child { margin-top: 0; padding-top: 0; border-top: 0; }
      .tm-rate__bar { display: flex; height: 7px; border-radius: 999px; overflow: hidden; background: var(--tm-tile, #1a1a21); }
      .tm-rate__seg { display: block; height: 100%; }
      .tm-rate__seg--strongBuy { background: color-mix(in srgb, var(--tm-up, #35c98a) 88%, transparent); }
      .tm-rate__seg--buy { background: color-mix(in srgb, var(--tm-up, #35c98a) 52%, transparent); }
      .tm-rate__seg--hold { background: var(--tm-border-2, #3a3a46); }
      .tm-rate__seg--sell { background: color-mix(in srgb, var(--tm-down, #ff6b5e) 52%, transparent); }
      .tm-rate__seg--strongSell { background: color-mix(in srgb, var(--tm-down, #ff6b5e) 88%, transparent); }
      .tm-rate__legend { display: flex; flex-wrap: wrap; gap: 2px 12px; margin-top: 5px; font-size: 11px; color: var(--tm-muted, #8a8a8a); }
      .tm-rate__list { display: grid; gap: 3px; }
      .tm-rate__head { font-size: 11px; letter-spacing: .04em; text-transform: uppercase; color: var(--tm-muted, #8a8a8a); }
      .tm-rate__row { display: grid; grid-template-columns: 44px minmax(0, 1fr) auto auto; gap: 8px; align-items: baseline; font-size: 12px; }
      .tm-rate__when { color: var(--tm-muted, #8a8a8a); font-variant-numeric: tabular-nums; }
      .tm-rate__firm { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .tm-rate__action { padding: 0 6px; border-radius: 999px; font-size: 10px; line-height: 1.6; border: 1px solid var(--tm-border-2, #3a3a46); color: var(--tm-muted, #8a8a8a); }
      .tm-rate__action--up { color: var(--tm-up, #35c98a); border-color: color-mix(in srgb, var(--tm-up, #35c98a) 45%, transparent); }
      .tm-rate__action--down { color: var(--tm-down, #ff6b5e); border-color: color-mix(in srgb, var(--tm-down, #ff6b5e) 45%, transparent); }
      .tm-rate__grade { color: var(--tm-muted, #8a8a8a); font-size: 11px; text-align: right; }
      .tm-row__flag--ext { border-color: transparent; background: color-mix(in srgb, var(--tm-brand,#4b8bf5) 14%, transparent); color: var(--tm-brand,#4b8bf5); }
      .tm-row__flag--ext.tm-up { color: var(--tm-up,#2fbf71); }
      .tm-row__flag--ext.tm-down { color: var(--tm-down,#e5534b); }
      .tm-detail__ext { font-size: 12px; font-variant-numeric: tabular-nums; color: var(--tm-muted,#9aa0aa); }
      .tm-indexnote { margin: 0 0 10px; font-size: 12px; line-height: 1.5; color: var(--tm-muted, #9aa0aa); }
      .tm-row__flag--pnl { border-color: transparent; background: color-mix(in srgb, var(--tm-line,#e3e3ea) 40%, transparent); font-variant-numeric: tabular-nums; }
      .tm-portfolio { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 14px; margin: 2px 0 6px; font-size: 12px; }
      .tm-portfolio__item { display: inline-flex; align-items: baseline; flex-wrap: wrap; gap: 2px 6px; font-variant-numeric: tabular-nums; white-space: nowrap; }
      .tm-portfolio__trend { display: inline-flex; align-items: center; gap: 4px; font-size: 11.5px; color: var(--tm-muted, #9aa0aa); }
      .tm-portfolio__trend svg { display: block; }
      .tm-portfolio__trend--first { color: var(--tm-muted, #9aa0aa); font-style: italic; }
      .tm-portfolio__trend[role='button'] { cursor: pointer; border-radius: 6px; padding: 1px 4px; margin: -1px -4px; }
      .tm-portfolio__trend[role='button']:hover { background: var(--tm-hover, #1d1d1d); }
      .tm-portfolio__trend--open { flex-basis: 100%; }
      .tm-portfolio__k { font-size: 11px; color: var(--tm-muted,#9aa0aa); }
      .tm-portfolio__v { font-weight: 600; }
      .tm-portfolio__pnl { font-size: 11.5px; }
      .tm-portfolio__today { font-size: 11.5px; color: var(--tm-muted, #9aa0aa); }
      .tm-portfolio__realized { font-size: 11.5px; color: var(--tm-muted, #9aa0aa); font-variant-numeric: tabular-nums; }
      .tm-portfolio__vs { font-size: 11.5px; font-variant-numeric: tabular-nums; white-space: nowrap; }
      .tm-portfolio__mover { padding: 0 6px; font-size: 11.5px; border-radius: 6px; background: color-mix(in srgb, var(--tm-text, #ffffff) 6%, transparent); font-variant-numeric: tabular-nums; white-space: nowrap; }
      .tm-portfolio__realized--more {
        border: 0;
        background: none;
        padding: 0 0 0 2px;
        font: inherit;
        color: var(--tm-muted, #9aa0aa);
        cursor: pointer;
        text-decoration: underline dotted;
        text-underline-offset: 2px;
      }
      .tm-portfolio__realized--more:hover { color: var(--tm-text, #e8eaed); }
      /* Full-width under the totals: month, how many sales, what they made. */
      .tm-realized-months {
        flex-basis: 100%;
        display: grid;
        gap: 2px;
        margin-top: 5px;
      }
      .tm-realized-months__row {
        display: grid;
        grid-template-columns: minmax(0, 1fr) 84px 100px;
        gap: 8px;
        font-size: 11.5px;
        color: var(--tm-muted, #9aa0aa);
        font-variant-numeric: tabular-nums;
      }
      .tm-realized-months__v { text-align: right; }
      .tm-realized-months__acts { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 8px; padding-top: 8px; border-top: 1px solid color-mix(in srgb, var(--tm-text, #ffffff) 8%, transparent); }
      .tm-realized-months__note { margin-right: auto; font-size: 10.5px; color: var(--dsw-alias-label-secondary, #8f8f8f); }
      .tm-btn--danger { color: var(--tm-err, #e0836f); border-color: color-mix(in srgb, var(--tm-err, #e0836f) 45%, transparent); }
      .tm-orphan { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 6px; padding: 0 0 8px; font-size: 11.5px; color: var(--tm-muted, #9aa0aa); }
      .tm-since { display: flex; flex-wrap: wrap; gap: 4px 8px; padding: 0 0 8px; font-size: 11.5px; color: var(--tm-text-dim, #9aa4b2); }
      .tm-since__k { letter-spacing: 0.02em; opacity: 0.85; }
      .tm-since__item { font-variant-numeric: tabular-nums; }
      .tm-day { display: flex; flex-wrap: wrap; gap: 4px 10px; padding: 0 0 8px; font-size: 11.5px; color: var(--tm-text-dim, #9aa4b2); }
      .tm-day__k { font-variant-numeric: tabular-nums; }
      .tm-day__item { font-variant-numeric: tabular-nums; opacity: 0.9; }
      .tm-mini { font: inherit; font-size: 11px; line-height: 1.5; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--tm-border-1, #3a3a3a); background: transparent; color: var(--dsw-alias-label-primary, #eee); cursor: pointer; white-space: nowrap; }
      .tm-mini:hover:not(:disabled) { border-color: var(--tm-brand, #4b8bf5); color: var(--tm-brand, #4b8bf5); }
      .tm-mini:disabled { opacity: .45; cursor: not-allowed; }
      .tm-mini:focus-visible { outline: 2px solid var(--tm-focus, #4b8bf5); outline-offset: 1px; }
      .tm-mini--quiet { color: var(--tm-text-dim, #9aa4b2); }
      .tm-dca { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
      .tm-dca__row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 10px; padding: 7px 0; border-top: 1px solid var(--tm-border-1, #2a2a35); }
      .tm-dca__row:first-child { border-top: 0; padding-top: 0; }
      .tm-dca__main { display: flex; flex-wrap: wrap; align-items: baseline; gap: 3px 8px; min-width: 0; }
      .tm-dca__sym { font: inherit; font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-primary, #eee); background: none; border: 0; padding: 0; cursor: pointer; }
      .tm-dca__sym:hover { color: var(--tm-brand, #4b8bf5); text-decoration: underline dotted; }
      .tm-dca__meta { font-size: 11.5px; color: var(--tm-text-dim, #9aa4b2); font-variant-numeric: tabular-nums; }
      .tm-dca__shares { font-size: 11px; color: var(--tm-muted, #8a8f98); font-variant-numeric: tabular-nums; }
      .tm-dca__acts { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
      .tm-dca__state { font-size: 10.5px; padding: 1px 7px; border-radius: 999px; border: 1px solid var(--tm-border-1, #3a3a3a); color: var(--tm-text-dim, #9aa4b2); white-space: nowrap; }
      .tm-dca__flag { padding: 1px 6px; font-size: 10px; line-height: 1.55; border-radius: 6px; border: 1px dashed color-mix(in srgb, var(--tm-warn, #e3b341) 55%, transparent); background: transparent; color: var(--tm-warn, #e3b341); cursor: pointer; }
      .tm-dca__state--late { color: var(--tm-down, #ff6b5e); border-color: color-mix(in srgb, var(--tm-down, #ff6b5e) 45%, transparent); }
      .tm-dca__state--today { color: var(--tm-warn, #e3b341); border-color: color-mix(in srgb, var(--tm-warn, #e3b341) 50%, transparent); }
      .tm-dca__state--soon { color: var(--tm-brand, #4b8bf5); border-color: color-mix(in srgb, var(--tm-brand, #4b8bf5) 40%, transparent); }
      .tm-dca__state--logged { opacity: .8; }
      .tm-dca__empty { margin: 0 0 2px; font-size: 11.5px; line-height: 1.55; color: var(--tm-text-dim, #9aa4b2); }
      .tm-dca__add { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-top: 9px; margin-top: 8px; border-top: 1px solid var(--tm-border-1, #2a2a35); }
      .tm-dca__input { width: 96px; border: 1px solid var(--dsw-alias-border-l2, #333); border-radius: 8px; padding: 4px 8px; background: var(--tm-tile, #1c1c1c); color: var(--dsw-alias-label-primary, #eee); font: inherit; font-size: 12px; }
      .tm-dca__input::placeholder { color: var(--dsw-alias-label-secondary, #888); }
      .tm-dca__input--day { width: 96px; }
      .tm-dca__due { font-size: 11px; color: var(--tm-warn, #e3b341); }
      .tm-notes { list-style: none; margin: 0; padding: 0; display: grid; gap: 5px; }
      .tm-notes__row { font-size: 12px; line-height: 1.55; color: var(--tm-text-dim, #9aa4b2); }
      .tm-notes__row::before { content: '·'; margin-right: 6px; opacity: 0.55; }
      .tm-notes__sym { font: inherit; color: var(--tm-brand, #4b8bf5); background: none; border: 0; padding: 0; cursor: pointer; text-decoration: underline dotted; }
      .tm-notes__sym:hover { text-decoration: underline solid; }
      .tm-notes__more { margin: 6px 0 0; font-size: 11px; color: var(--tm-muted, #8a8f98); }
      .tm-orphan__k { letter-spacing: .02em; }
      .tm-orphan__btn { padding: 1px 7px; border-radius: 999px; border: 1px dashed color-mix(in srgb, var(--tm-warn, #c9a227) 55%, transparent); background: transparent; color: var(--tm-warn, #c9a227); font: inherit; font-size: 11px; cursor: pointer; }
      .tm-orphan__btn:hover { border-style: solid; }
      .tm-orphan__btn:focus-visible { outline: 2px solid var(--tm-focus, #4b8bf5); outline-offset: 1px; }
      .tm-row__flag--alert { color: var(--tm-brand, #4b8bf5); border-color: color-mix(in srgb, var(--tm-brand, #4b8bf5) 40%, transparent); }
      .tm-row__flag--hit { color: var(--tm-warn, #e3b341); border-color: color-mix(in srgb, var(--tm-warn, #e3b341) 55%, transparent); }
      .tm-alerts { display: flex; flex-direction: column; gap: 4px; padding: 10px 12px; border-radius: 12px; border: 1px solid color-mix(in srgb, var(--tm-warn, #e3b341) 48%, transparent); background: color-mix(in srgb, var(--tm-warn, #e3b341) 10%, transparent); }
      .tm-alerts__head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .tm-alerts__title { font-size: 12px; font-weight: 600; }
      .tm-alerts__row { display: flex; align-items: center; gap: 8px; }
      .tm-alerts__main { display: flex; align-items: baseline; gap: 8px; flex: 1; min-width: 0; padding: 2px 4px; border: 0; border-radius: 8px; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
      .tm-alerts__main:hover { background: color-mix(in srgb, var(--tm-warn, #e3b341) 14%, transparent); }
      .tm-alerts__sym { font-family: var(--tm-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; font-weight: 600; }
      .tm-alerts__last { font-size: 12px; font-variant-numeric: tabular-nums; }
      .tm-alerts__sess { margin-left: 6px; font-size: 10px; color: var(--tm-muted,#9aa0aa); }
.tm-ah { display: flex; flex-direction: column; gap: 2px; }
.tm-ah__row { display: grid; grid-template-columns: 64px 56px minmax(0, 1fr) 72px; align-items: center; gap: 10px; padding: 7px 8px; border: 0; border-radius: 8px; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.tm-ah__row:hover { background: color-mix(in srgb, var(--tm-brand, #4b8bf5) 8%, transparent); }
.tm-ah__sym { font-weight: 600; font-variant-numeric: tabular-nums; }
.tm-ah__sess { font-size: 11px; color: var(--tm-muted, #9aa0aa); }
.tm-ah__last { font-variant-numeric: tabular-nums; text-align: right; }
.tm-ah__pct { font-variant-numeric: tabular-nums; text-align: right; font-weight: 600; }
.tm-ah__note { margin: 6px 0 0; font-size: 11.5px; color: var(--tm-muted, #9aa0aa); }
.tm-pulse { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 14px; padding: 0 4px; font-size: 12px; color: var(--tm-muted, #9aa0aa); }
.tm-pulse__item { font-variant-numeric: tabular-nums; }
.tm-pulse__lead { display: inline-flex; align-items: center; gap: 6px; padding: 2px 0; border: 0; background: transparent; color: inherit; font: inherit; cursor: pointer; }
.tm-pulse__lead:hover { color: var(--tm-text, #ffffff); }
/* Equal-weight board against the index: one line, no verdict. The gap is
   arithmetic between two different risk profiles, so it stays a number. It is
   drawn as the first row of the index grid — the caption of the numbers it
   just read — never loose above them. */
.tm-vs { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; padding: 0 0 8px; border-bottom: 1px solid var(--dsw-alias-border-l1, #242424); font-size: 12px; color: var(--tm-text-dim, #b6b6c2); }
.tm-vs b { font-weight: 600; font-variant-numeric: tabular-nums; }
.tm-vs__meta { color: var(--tm-muted, #8a8a8a); font-size: 11px; }
.tm-vs__sep { color: var(--tm-border-2, #3a3a46); }
.tm-vs__held { color: var(--tm-text, #e8e8ee); }
.tm-jump { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; margin: -6px 0 0; font-size: 11px; color: var(--tm-muted, #8b93a1); }
      .tm-pair { display: grid; grid-template-columns: 1fr; gap: 11px; align-items: stretch; }
      /* A pair row is one visual band: equal card heights, tops and bottoms share a line,
         so no column looks broken next to a taller neighbour. */
      .tm-pair > .tm-card { height: 100%; display: flex; flex-direction: column; }
      .tm-pair > .tm-card > .tm-card__body { flex: 1 1 auto; }
      @media (min-width: 1000px) { .tm-pair { grid-template-columns: 1fr 1fr; } }
.tm-jump__k { letter-spacing: .04em; text-transform: uppercase; opacity: .75; }
.tm-jump__btn { padding: 2px 9px; border-radius: 999px; border: 1px solid var(--tm-border-2, #3a3a46); background: transparent; color: var(--tm-text-dim, #b9c0cc); font: inherit; cursor: pointer; }
.tm-jump__btn:hover { border-color: var(--tm-brand, #4b8bf5); color: var(--tm-text, #ffffff); }
.tm-jump__btn:focus-visible { outline: 2px solid var(--tm-focus, #4b8bf5); outline-offset: 1px; }
.tm-jump__n { margin-left: 5px; padding: 0 5px; border-radius: 999px; background: color-mix(in srgb, var(--tm-brand, #4b8bf5) 24%, transparent); color: var(--tm-text, #ffffff); font-size: 10px; font-variant-numeric: tabular-nums; }
.tm-pulse__pct { font-weight: 600; font-variant-numeric: tabular-nums; }
  .tm-spark { display: inline-flex; align-items: center; margin-left: 2px; }
  .tm-spark svg { display: block; }
      .tm-alerts__what { font-size: 11.5px; color: var(--tm-text-dim, #8a8a8a); }
      .tm-alerts__row--up .tm-alerts__what { color: var(--tm-up, #2fbf71); }
      .tm-alerts__row--down .tm-alerts__what { color: var(--tm-down, #f2545b); }
      .tm-alog { display: flex; flex-direction: column; }
      .tm-alog__row {
        display: grid;
        grid-template-columns: 64px minmax(0, 1fr) 52px;
        align-items: baseline;
        gap: 10px;
        padding: 7px 8px;
        border: 0;
        border-radius: 8px;
        background: transparent;
        color: inherit;
        font: inherit;
        text-align: left;
        cursor: pointer;
      }
      .tm-alog__row:hover { background: var(--tm-hover, #1d1d1d); }
      /* Calendar entries borrow the history list but not its click habit: only
         an earnings row has a page behind it, and the gold tag keeps the two
         kinds of reminder apart at a glance. */
      .tm-alog__row--event { grid-template-columns: 76px minmax(0, 1fr) 52px; }
      .tm-alog__row--event .tm-alog__sym { color: var(--tm-warn, #c9a227); }
      div.tm-alog__row { cursor: default; }
      div.tm-alog__row:hover { background: transparent; }
      .tm-alog__sym { font-size: 12px; font-weight: 600; color: var(--tm-brand, #4b8bf5); font-variant-numeric: tabular-nums; }
      .tm-alog__what { font-size: 12px; color: var(--tm-text-dim, #8a8a8a); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .tm-alog__when { font-size: 11px; color: var(--tm-muted, #9aa0aa); font-variant-numeric: tabular-nums; text-align: right; }
      .tm-alog__filter { display: inline-flex; align-items: center; gap: 8px; }
    .tm-alog__chip { height: 24px; padding: 0 10px; border-radius: 999px; border: 1px solid color-mix(in srgb, var(--tm-text,#ffffff) 16%, transparent); background: transparent; color: var(--tm-text-dim,#b6b6c2); font: inherit; font-size: 11.5px; cursor: pointer; }
    .tm-alog__chip:hover { color: var(--tm-text,#ffffff); }
    .tm-alog__chip--on { border-color: color-mix(in srgb, var(--tm-brand,#4b8bf5) 55%, transparent); color: var(--tm-brand,#4b8bf5); }
    .tm-alog__empty { margin: 2px 0 6px; font-size: 12.5px; color: var(--tm-muted,#9aa0aa); }
    .tm-alog__foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 10px; margin-top: 6px; font-size: 11.5px; color: var(--tm-muted, #9aa0aa); }
    .tm-alog__acts { display: inline-flex; align-items: center; gap: 6px; }
      .tm-detail__alerts { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px 12px; border-radius: 10px; border: 1px solid color-mix(in srgb, var(--tm-text, #ffffff) 14%, transparent); }
      .tm-alertfield { display: inline-flex; align-items: center; gap: 6px; }
      .tm-alertfield__k { font-size: 11.5px; color: var(--tm-text-dim, #8a8a8a); }
      .tm-alertfield__in { width: 96px; padding: 4px 8px; border-radius: 8px; border: 1px solid color-mix(in srgb, var(--tm-text, #ffffff) 22%, transparent); background: transparent; color: inherit; font: inherit; font-size: 12px; font-variant-numeric: tabular-nums; }
      /* The armed plan is a different kind of promise from the four bounds, and it
         reads as one if it is drawn like one: same row, same field width, only the
         label carries the difference. */
      .tm-alertfield--stop .tm-alertfield__k { color: var(--tm-brand, #4b8bf5); }
      .tm-alertstate { font-size: 11.5px; color: var(--tm-text-dim, #8a8a8a); }
      .tm-alertstate--hit { color: var(--tm-warn, #e3b341); font-weight: 600; }
      .tm-arb__ends { flex: 0 0 auto; font-size: 11px; color: var(--dsw-alias-label-secondary, #8a8a8a); font-variant-numeric: tabular-nums; }

      /* A percentage height resolves to zero when the host gives the slot no
         height, and a zero-height flex column that hides overflow draws nothing.
         The floor keeps the page visible even in that container. */
      .tm-pin { position: fixed; right: 6px; bottom: 6px; z-index: 2147483000; padding: 0 5px; border-radius: 6px;
      font-size: 9px; line-height: 1.5; letter-spacing: .06em; color: var(--tm-text-dim, #b6b6c2);
      background: color-mix(in srgb, var(--tm-bg, #000000) 70%, transparent); border: 1px solid var(--tm-border-2, #3a3a46);
      opacity: .6; pointer-events: none; }
    .tm-page { position: relative; box-sizing: border-box; width: 100%; height: 100%; min-height: 320px; display: flex; flex-direction: column; overflow: hidden; background: var(--tm-bg, #000000); color: var(--tm-text, #ffffff); }
    /* box-sizing is not inherited, and a box that declares a width and then adds
       padding or a border is exactly that much wider than the space it was given.
       Measured in a real browser: the event rows ran 20px past their own card, the
       alert fields 18px past their declared 96px. Declaring the model once here
       makes a width mean the box the reader actually sees. */
    .tm-page *, .tm-page *::before, .tm-page *::after { box-sizing: border-box; }
      .tm-header { position: relative; z-index: 40; flex: 0 0 auto; display: grid; grid-template-columns: auto 1fr auto; grid-template-areas: 'brand tabs tail' 'status status status'; align-items: center; gap: 8px 12px; padding: 10px 14px; border-bottom: 1px solid var(--dsw-alias-border-l1, #262626); background: var(--dsw-alias-bg-layer-1, #161616); }
      .tm-header__brand { grid-area: brand; display: inline-flex; align-items: center; gap: 6px; font-weight: 600; font-size: 13px; white-space: nowrap; }
      .tm-header__tail { grid-area: tail; display: flex; align-items: center; gap: 8px; justify-self: end; }
      .tm-tabs { grid-area: tabs; display: flex; flex-wrap: wrap; gap: 4px; }
      .tm-tab { border: 1px solid transparent; background: transparent; color: var(--dsw-alias-label-secondary, #999); font: inherit; font-size: 12px; padding: 3px 10px; border-radius: 999px; cursor: pointer; }
      .tm-tab:hover { background: var(--tm-hover, #222); color: var(--dsw-alias-label-primary, #eee); }
      .tm-tab--active { background: var(--tm-tile, #1a1a21); color: var(--dsw-alias-label-primary, #eee); border-color: var(--tm-border-1, #333); }
      .tm-body { flex: 1 1 auto; min-height: 0; width: 100%; max-width: 1180px; margin: 0 auto; box-sizing: border-box; overflow: auto; padding: 18px 20px 30px; display: flex; flex-direction: column; gap: 14px; }
      .tm-top { position: absolute; right: 18px; bottom: 44px; z-index: 5; display: inline-flex; align-items: center; gap: 4px; padding: 5px 11px; font: inherit; font-size: 11.5px; line-height: 1.5; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2, #343434); background: var(--dsw-alias-bg-layer-1, #171717); color: inherit; box-shadow: var(--tm-shadow-pop, 0 8px 24px rgba(0,0,0,.35)); cursor: pointer; }
      .tm-top:hover { border-color: var(--tm-brand, #4b8bf5); color: var(--tm-brand, #4b8bf5); }
      .tm-footer { flex: 0 0 auto; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 12px; padding: 7px 14px; border-top: 1px solid var(--dsw-alias-border-l1, #262626); font-size: 11px; color: var(--dsw-alias-label-secondary, #8a8a8a); background: var(--dsw-alias-bg-layer-1, #161616); }

      .tm-langs { display: inline-flex; border: 1px solid var(--dsw-alias-border-l2, #343434); border-radius: 999px; overflow: hidden; }
      .tm-lang { border: 0; background: transparent; color: var(--dsw-alias-label-secondary, #999); font: inherit; font-size: 11px; padding: 2px 9px; cursor: pointer; line-height: 1.6; }
      .tm-lang + .tm-lang { border-left: 1px solid var(--dsw-alias-border-l1, #2b2b2b); }
      .tm-lang:hover { background: var(--tm-hover, #222); color: var(--dsw-alias-label-primary, #eee); }
      .tm-lang--active { background: var(--dsw-alias-brand-primary, #4b8bf5); color: #fff; }

      .tm-card { border: 1px solid var(--dsw-alias-border-l1, #2a2a2a); border-radius: 12px; background: var(--dsw-alias-bg-layer-1, #171717); box-shadow: var(--tm-shadow, 0 1px 2px rgba(0,0,0,.28)); }
      /* 44px, not 40: a head that carries a 27px button is naturally 44 tall, so a
         40px minimum left two cards in the same row with bodies that started four
         pixels apart. One number keeps every head on the same line. */
      .tm-card__head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-height: 44px; box-sizing: border-box; padding: 8px 14px; border-bottom: 1px solid var(--dsw-alias-border-l1, #242424); }
      .tm-card__title { margin: 0; display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; font-size: 13px; font-weight: 600; letter-spacing: .01em; }
      .tm-card__title svg { flex: 0 0 auto; }
      /* The watchlist toolbar keeps growing; wrapping here rather than at one
         breakpoint keeps it readable at every width between phone and desktop. */
      .tm-card__tools { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 6px; row-gap: 6px; margin-left: auto; }
      /* The toolbar gains a chip with almost every release. Below 1100px the
         secondary ones move behind one 「更多」 chip so the head stays a single
         row — at 900px the old row wrapped and stranded a lone chip on line
         two. Above 1100px both wrappers are contents, i.e. invisible to layout,
         so the wide toolbar is byte-for-byte the row it used to be. */
      .tm-more { display: contents; }
      .tm-card__tools .tm-more__toggle { display: none; }
      .tm-more__panel { display: contents; }
      @media (max-width: 1100px) {
        .tm-more { display: inline-flex; position: relative; }
        .tm-card__tools .tm-more__toggle { display: inline-flex; }
        .tm-more__panel { display: none; }
        .tm-more--open .tm-more__panel {
          display: flex; flex-direction: column; align-items: stretch; gap: 4px;
          position: absolute; right: 0; top: calc(100% + 6px); z-index: 6;
          min-width: 158px; padding: 8px; border-radius: 10px;
          border: 1px solid var(--dsw-alias-border-l1, #2a2a2a);
          background: var(--dsw-alias-bg-layer-1, #171717);
          box-shadow: 0 14px 30px rgba(0, 0, 0, .38);
        }
        .tm-more__panel .tm-btn { justify-content: flex-start; text-align: left; }
      }
      .tm-auto--on { color: var(--tm-brand, #4b8bf5); border-color: color-mix(in srgb, var(--tm-brand, #4b8bf5) 55%, transparent); }
      .tm-card__meta { margin-left: auto; }
      .tm-card__body { padding: 12px 14px; }
      .tm-card--watchlist .tm-card__body { padding: 8px 8px 10px; }
      .tm-card__meta { font-size: 10.5px; color: var(--dsw-alias-label-secondary, #8f8f8f); }
      /* HomeView stacks every section; without this the cards butt together
         (the .tm-body gap only applies to its single child). */
      .tm-home { display: flex; flex-direction: column; gap: 14px; }

      .tm-indices { display: grid; grid-template-columns: repeat(auto-fit, minmax(172px, 1fr)); gap: 8px; padding: 10px 14px 14px; align-items: stretch; }
      .tm-index { display: flex; flex-direction: column; gap: 8px; padding: 10px 12px; border: 1px solid var(--dsw-alias-border-l1, #262626); border-radius: 10px; background: var(--tm-tile, #1c1c1c); }
      .tm-index__main { display: grid; grid-template-columns: 1fr auto; grid-template-areas: 'name name' 'value chg' 'symbol when'; align-items: baseline; column-gap: 8px; row-gap: 2px; padding: 0; border: 0; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
      .tm-index__name { grid-area: name; font-size: 12.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .tm-index__symbol { grid-area: symbol; font-size: 10px; letter-spacing: .02em; color: var(--dsw-alias-label-secondary, #8f8f8f); }
      .tm-index__value { grid-area: value; font-size: 15px; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
      .tm-index__chg { grid-area: chg; display: flex; flex-direction: column; align-items: flex-end; font-size: 11.5px; line-height: 1.3; text-align: right; font-variant-numeric: tabular-nums; }
      .tm-index__amount { white-space: nowrap; }
      .tm-index__pct { white-space: nowrap; opacity: .92; }
      .tm-index__when { grid-area: when; text-align: right; font-size: 10px; color: var(--dsw-alias-label-secondary, #8f8f8f); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums; }
      .tm-index__meta { margin-top: auto; display: flex; align-items: flex-start; gap: 8px; padding-top: 8px; border-top: 1px solid var(--dsw-alias-border-l1, #262626); font-size: 10px; color: var(--dsw-alias-label-secondary, #8f8f8f); }
      .tm-index__meta .tm-sources { flex: 1 1 auto; justify-content: flex-start; gap: 4px 10px; flex-wrap: wrap; }
      .tm-index__meta .tm-sources__label { display: none; }
      .tm-index__meta .tm-source { padding: 0; border: 0; border-radius: 0; font-size: 10px; gap: 2px; white-space: nowrap; }
      .tm-index__meta .tm-source svg { display: none; }
      .tm-index__meta .tm-source:hover { border: 0; text-decoration: underline; }
      .tm-index__stale { color: var(--dsw-alias-state-warn-primary, #e3b341); }
      .tm-gauges { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 18px; padding: 0 14px 12px; }
      .tm-gauge { display: inline-flex; align-items: baseline; gap: 7px; padding: 2px 0; border: 0; background: transparent; color: inherit; font: inherit; cursor: pointer; white-space: nowrap; }
      .tm-gauge:hover .tm-gauge__name { color: var(--tm-text, #e8e8ee); }
      .tm-gauge__name { font-size: 11.5px; color: var(--dsw-alias-label-secondary, #8f8f8f); }
      .tm-gauge__value { font-size: 12.5px; font-weight: 600; font-variant-numeric: tabular-nums; }
      .tm-gauge__chg { font-size: 11.5px; font-variant-numeric: tabular-nums; }
      .tm-gauge__when { font-size: 10px; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary, #8f8f8f); }
.tm-index__add { margin-left: auto; display: inline-flex; align-items: center; gap: 3px; padding: 1px 6px; font-size: 10px; line-height: 1.5; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l1, #333); background: transparent; color: var(--dsw-alias-label-secondary, #8f8f8f); cursor: pointer; }
.tm-index__add:hover:not(:disabled) { color: var(--dsw-alias-brand-primary, #4c8dff); border-color: var(--dsw-alias-brand-primary, #4c8dff); }
.tm-index__add--on:disabled { color: var(--dsw-alias-state-warn-primary, #e3b341); border-color: transparent; cursor: default; opacity: .9; }
      /* 1.0.x event strip (goal: 大事件预警提醒). One row per date: which watchlist
         name reports, which macro print lands, which session ends early, all in
         one chronological list (see EventBoard). */
      .tm-list__group { display: block; padding: 8px 8px 2px; margin: 0; font-size: 11px; color: var(--dsw-alias-label-secondary, #8a8a8a); }
      .tm-list__group:first-child { padding-top: 2px; }
      .tm-list__groupbtn { display: flex; align-items: center; gap: 6px; width: 100%; padding: 0; border: 0; background: none; font: inherit; color: inherit; text-align: left; cursor: pointer; }
      .tm-list__groupbtn:hover { color: var(--tm-text, #ffffff); }
      .tm-list__groupbtn--closed { color: var(--tm-text-dim, #8a8a8a); }
      .tm-list__chev { display: inline-block; width: 10px; font-size: 9px; }
      .tm-ev { display: flex; flex-direction: column; gap: 8px; }
      .tm-ev__next { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 8px; padding: 7px 10px; border: 1px solid color-mix(in srgb, var(--tm-brand, #4b8bf5) 34%, transparent); border-radius: 8px; background: color-mix(in srgb, var(--tm-brand, #4b8bf5) 8%, transparent); font-size: 12px; }
      .tm-ev__next--link { width: 100%; text-align: left; font: inherit; color: inherit; cursor: pointer; }
      .tm-ev__next--link:hover { border-color: color-mix(in srgb, var(--tm-brand, #4b8bf5) 60%, transparent); }
      .tm-ev__nextlabel { font-size: 10.5px; letter-spacing: .04em; text-transform: uppercase; color: var(--tm-brand, #4b8bf5); }
      .tm-ev__nextbody { font-weight: 600; }
      .tm-ev__nexthint { color: var(--dsw-alias-label-secondary, #9a9a9a); }
      .tm-ev__controls { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; }
      .tm-ev__chips { display: inline-flex; gap: 6px; flex-wrap: wrap; }
      .tm-ev__chips--right { margin-left: auto; }
      .tm-ev__filter { flex: 1 1 160px; min-width: 120px; padding: 4px 9px; border: 1px solid var(--tm-border-1); border-radius: 8px; background: var(--tm-tile); color: var(--tm-fg); font: inherit; font-size: 12px; outline: none; }
      .tm-ev__filter::placeholder { color: var(--tm-muted); }
      .tm-ev__filter:focus { border-color: var(--tm-brand); box-shadow: 0 0 0 3px var(--tm-focus); }
      .tm-ev__meta { font-size: 11px; color: var(--dsw-alias-label-secondary, #8a8a8a); font-variant-numeric: tabular-nums; }
      .tm-ev__list { display: flex; flex-direction: column; gap: 4px; }
      .tm-ev__more {
        align-self: flex-start;
        margin-top: 2px;
        padding: 3px 9px;
        border-radius: 999px;
        border: 1px dashed var(--tm-border-2, rgba(255, 255, 255, 0.18));
        background: transparent;
        color: var(--tm-text-dim, #a0a0a8);
        font: inherit;
        font-size: 11px;
        cursor: pointer;
      }
      .tm-ev__more:hover { border-color: var(--tm-brand, #4b8bf5); color: var(--tm-text, #ffffff); }
      .tm-ev__group { margin: 6px 0 2px; font-size: 11px; color: var(--dsw-alias-label-secondary, #8a8a8a); }
      .tm-ev__group:first-child { margin-top: 0; }
      /* A row is two lines about one event: the date, the type, the name, then the
         sentence that says why it matters. Putting that sentence in the name's own
         column is what makes the second line read as belonging to the first; an
         indent copied by hand off a screenshot (83px) never matched where the name
         actually starts (135px with the date and the chip in front of it). */
      .tm-ev__row { display: grid; grid-template-columns: auto auto minmax(0, 1fr) auto; column-gap: 9px; row-gap: 2px; align-items: baseline; width: 100%; padding: 6px 9px; border: 1px solid var(--dsw-alias-border-l1, #262626); border-radius: 8px; background: var(--tm-tile, #1d1d1d); font: inherit; color: inherit; text-align: left; }
      .tm-ev__row--earnings { cursor: pointer; }
      .tm-ev__row--earnings:hover { background: var(--tm-hover, rgba(255,255,255,.08)); border-color: var(--dsw-alias-border-l2, #3a3a3a); }
      .tm-ev__row--soon { border-color: #c9a227; background: rgba(201, 162, 39, .08); }
      .tm-ev__row--today { border-color: var(--tm-brand, #4b8bf5); }
      .tm-ev__row--past { border-style: dashed; border-color: var(--tm-border-2, #303030); background: transparent; color: var(--tm-text-dim, #9aa4b2); }
      .tm-ev__top { display: contents; }
      .tm-ev__head { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 9px; min-width: 0; }
      .tm-ev__date { min-width: 74px; font-size: 11.5px; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary, #9a9a9a); }
      .tm-ev__chip { flex: 0 0 auto; padding: 0 6px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1, #333); font-size: 10px; line-height: 1.6; color: var(--dsw-alias-label-secondary, #9a9a9a); }
      .tm-ev__chip--earnings { color: var(--tm-brand, #4b8bf5); border-color: color-mix(in srgb, var(--tm-brand, #4b8bf5) 40%, transparent); }
      .tm-ev__chip--macro { color: #c9a227; border-color: color-mix(in srgb, #c9a227 40%, transparent); }
      .tm-ev__name { font-weight: 600; font-size: 12.5px; }
      .tm-ev__detail { font-size: 11.5px; color: var(--dsw-alias-label-secondary, #9a9a9a); }
      .tm-ev__same { flex: 0 0 auto; padding: 0 6px; border-radius: 999px; font-size: 10px; line-height: 1.6; color: var(--tm-warn, #c9a227); border: 1px dashed color-mix(in srgb, var(--tm-warn, #c9a227) 55%, transparent); }
      .tm-ev__when { justify-self: end; font-size: 11px; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary, #8f8f8f); }
      .tm-ev__when--soon { color: #c9a227; font-weight: 600; }
      .tm-ev__impact { grid-column: 3; font-size: 11.5px; color: var(--dsw-alias-label-secondary, #a0a0a0); }
      .tm-ev__held { font-weight: 600; color: var(--dsw-alias-label-primary, #e6e6e6); }
      /* A percentage of the cell is a line whose length depends on how wide the panel
         happens to be: a 47% position drew a line longer than the name under it, which is
         what looked like a mark sticking out of the row. The meter has a fixed 64px track,
         so a length means the same thing on every row and on every screen, and it cannot
         reach past the track it was drawn on. */
      /* A meter under the ticker, not a pill: a pill cost the name column ~60px on every held
         row, which is what squeezed the names to two letters. The track has to stay visible or
         the fill alone reads as a stray underline, and the percentage has to be printed or the
         meter means nothing without a hover. */
      .tm-row__weight { position: absolute; left: 0; bottom: -5px; display: inline-flex; align-items: center; gap: 5px; max-width: 100%; font-size: 9.5px; line-height: 1; color: var(--dsw-alias-label-secondary, #8f8f8f); font-variant-numeric: tabular-nums; }
      .tm-row__weight__bar { width: 56px; height: 3px; border-radius: 2px; background: color-mix(in srgb, var(--tm-text, #ffffff) 22%, transparent); overflow: hidden; }
      .tm-row__weight__bar::after { content: ''; display: block; width: var(--tm-weight-share, 0%); height: 100%; border-radius: 2px; background: color-mix(in srgb, var(--tm-brand, #4b8bf5) 78%, transparent); }
      .tm-row__flag--today { font-variant-numeric: tabular-nums; }
      .tm-row__weight--heavy .tm-row__weight__bar::after { background: var(--tm-warn, #c9a227); }
      .tm-ev__hint { font-size: 11px; color: var(--dsw-alias-label-secondary, #8a8a8a); }
      /* Next-earnings strip: a single line under the chart, tinted when close. */
      .tm-earn { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 10px; padding: 8px 12px; border: 1px solid var(--dsw-alias-border-l1, #2a2a2a); border-radius: 10px; background: var(--tm-tile, rgba(0,0,0,0)); font-size: 12px; }
      .tm-earn--soon { border-color: #c9a227; background: rgba(201, 162, 39, 0.08); }
      .tm-earn__label { font-size: 11px; color: var(--dsw-alias-label-secondary, #9a9a9a); }
      .tm-earn__date { font-weight: 600; font-variant-numeric: tabular-nums; }
      .tm-earn__ics { margin-left: auto; padding: 1px 8px; font: inherit; font-size: 10.5px; line-height: 1.55; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l1, #333); background: transparent; color: var(--dsw-alias-label-secondary, #8f8f8f); cursor: pointer; }
      .tm-earn__ics:hover { border-color: var(--tm-brand, #4b8bf5); color: var(--tm-brand, #4b8bf5); }
      .tm-earn__when { color: var(--dsw-alias-label-secondary, #9a9a9a); }
      .tm-earn__eps { margin-left: auto; font-size: 11.5px; color: var(--dsw-alias-label-secondary, #9a9a9a); font-variant-numeric: tabular-nums; }
      .tm-row__flag--earn { color: #b8862f; border-color: rgba(201, 162, 39, 0.45); }

      /* SEC fundamentals: two dense columns of label / value / year-ago growth. */
      .tm-fund { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 26px; }
      .tm-fund__row { display: grid; grid-template-columns: minmax(0, 1fr) auto 72px; align-items: baseline; gap: 10px; padding: 5px 0; border-bottom: 1px solid var(--dsw-alias-border-l1, #2a2a2a); }
      .tm-fund__row:last-child, .tm-fund__row:nth-last-child(2):nth-child(odd) { border-bottom: none; }
      .tm-fund__label { font-size: 12px; color: var(--dsw-alias-label-secondary, #9a9a9a); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .tm-fund__value { font-size: 13px; font-weight: 600; text-align: right; font-variant-numeric: tabular-nums; }
      .tm-fund__yoy { font-size: 11.5px; text-align: right; font-variant-numeric: tabular-nums; }
      .tm-fund__note { margin-top: 10px; font-size: 10.5px; line-height: 1.5; color: var(--dsw-alias-label-secondary, #7f7f7f); }
      @media (max-width: 820px) { .tm-fund { grid-template-columns: minmax(0, 1fr); } }
      .tm-sources { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
      .tm-sources__label { font-size: 10.5px; color: var(--dsw-alias-label-secondary, #8f8f8f); }
      .tm-source { display: inline-flex; align-items: center; gap: 3px; padding: 2px 7px; border: 1px solid var(--dsw-alias-border-l2, #343434); border-radius: 999px; font-size: 11px; color: var(--dsw-alias-label-secondary, #b0b0b0); text-decoration: none; }
      .tm-source:hover { border-color: var(--dsw-alias-brand-primary, #4b8bf5); color: var(--dsw-alias-brand-primary, #4b8bf5); }

      /* A label is one word or two, never a vertical stack of glyphs: the toolbar
         wraps as a whole instead of squeezing each chip. */
      .tm-btn { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; border: 1px solid var(--tm-border-1, #3a3a3a); background: var(--tm-btn-bg, var(--dsw-alias-bg-layer-2, #222)); color: var(--dsw-alias-label-primary, #eee); font: inherit; font-size: 12px; padding: 4px 10px; border-radius: 7px; cursor: pointer; }
      .tm-btn:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary, #4b8bf5); color: var(--dsw-alias-brand-primary, #4b8bf5); }
      .tm-btn:disabled { opacity: .5; cursor: not-allowed; }
      .tm-btn--ghost { background: transparent; border-color: transparent; color: var(--dsw-alias-label-secondary, #9a9a9a); }
      .tm-btn--ghost:hover { background: var(--tm-hover, #222); color: var(--dsw-alias-label-primary, #eee); }
      .tm-btn--active { border-color: var(--dsw-alias-brand-primary, #4b8bf5); color: var(--dsw-alias-brand-primary, #4b8bf5); }
      .tm-iconbtn { display: inline-flex; align-items: center; justify-content: center; width: 24px; height: 24px; border-radius: 6px; border: 1px solid transparent; background: transparent; color: var(--dsw-alias-label-secondary, #8f8f8f); cursor: pointer; }
      .tm-iconbtn:hover { background: var(--tm-hover, #222); color: var(--dsw-alias-label-primary, #eee); }
      .tm-iconbtn--on { color: var(--tm-warn, #e3b341); }
      .tm-iconbtn--ghost { visibility: hidden; pointer-events: none; }

      /* The one search box, and its floating result panel: the panel is an
         overlay, so opening a search never pushes the watchlist down. */
      .tm-search { position: relative; z-index: 30; }
      .tm-search__field { display: flex; align-items: center; gap: 8px; padding: 8px 12px; border: 1px solid var(--dsw-alias-border-l2, #333); border-radius: 10px; background: var(--dsw-alias-bg-layer-1, #171717); color: var(--dsw-alias-label-secondary, #999); }
      .tm-search__field:focus-within { border-color: var(--tm-brand, #4b8bf5); box-shadow: 0 0 0 3px var(--tm-focus, rgba(75,139,245,.22)); }
      .tm-input { flex: 1; min-width: 0; border: 0; outline: none; background: transparent; color: var(--dsw-alias-label-primary, #eee); font: inherit; font-size: 13px; }
      .tm-search__hint { font-size: 11px; color: var(--dsw-alias-label-secondary, #888); }
      .tm-search__panel { position: absolute; top: calc(100% + 6px); left: 0; right: 0; z-index: 40; max-height: min(56vh, 430px); overflow-y: auto; border: 1px solid var(--dsw-alias-border-l1, #2a2a2a); border-radius: 12px; background: var(--dsw-alias-bg-layer-1, #171717); box-shadow: var(--tm-shadow-pop, 0 16px 34px rgba(0, 0, 0, .5)); }
      .tm-search__note { padding: 6px 10px; font-size: 11px; color: var(--dsw-alias-label-secondary, #888); border-bottom: 1px solid var(--dsw-alias-border-l1, #222); }
      .tm-search__empty { padding: 9px 10px; margin: 0; }
      /* 1.1: the empty-field panel greets with the last picked symbols. */
      .tm-search__recent { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 8px 10px 2px; }
      .tm-search__recent .tm-search__note { margin: 0; padding: 0; border: 0; background: none; }
      .tm-search__recent-chip { display: inline-flex; align-items: baseline; gap: 5px; padding: 3px 9px; border: 1px solid var(--tm-border-1); border-radius: 999px; background: var(--tm-tile); font-size: 12px; color: var(--tm-text); cursor: pointer; }
      .tm-search__recent-chip small { max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10.5px; color: var(--tm-muted); }
      .tm-search__recent-chip:hover { border-color: var(--tm-brand); color: var(--tm-brand); }
      .tm-search__recent-add { padding: 0 4px; border-radius: 5px; font-size: 12px; font-weight: 600; color: var(--tm-muted); }
      .tm-search__recent-add:hover { color: var(--tm-brand); }
      .tm-search__recent-clear { margin-left: auto; padding: 2px 7px; border: 0; border-radius: 6px; background: none; font-size: 11px; color: var(--tm-muted); cursor: pointer; }
      .tm-search__recent-clear:hover { color: var(--tm-text); background: var(--tm-hover); }
      .tm-results { list-style: none; margin: 0; padding: 0; }
      .tm-result { display: flex; align-items: stretch; border-bottom: 1px solid var(--dsw-alias-border-l1, #222); }
      .tm-result:last-child { border-bottom: 0; }
      .tm-result:hover, .tm-result--active { background: var(--tm-hover, #202020); }
      .tm-result--owned { opacity: .72; }
      .tm-result__main { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 8px; text-align: left; border: 0; background: transparent; color: inherit; font: inherit; padding: 7px 10px; cursor: pointer; }
      .tm-result__sym { font-weight: 600; font-size: 12.5px; min-width: 82px; }
      .tm-result__name { font-size: 12.5px; color: var(--dsw-alias-label-primary, #ddd); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .tm-result__tags { display: inline-flex; flex: 0 0 auto; gap: 4px; margin-left: 2px; }
      .tm-result__held {
        flex: 0 0 auto;
        margin-left: 6px;
        padding: 0 5px;
        border-radius: 999px;
        font-size: 10px;
        line-height: 1.7;
        color: var(--tm-warn, #c9a227);
        border: 1px solid color-mix(in srgb, var(--tm-warn, #c9a227) 45%, transparent);
      }
      .tm-result__meta { margin-left: auto; font-size: 11px; color: var(--dsw-alias-label-secondary, #888); white-space: nowrap; padding-left: 8px; }
      .tm-result__add { flex: 0 0 36px; display: inline-flex; align-items: center; justify-content: center; border: 0; border-left: 1px solid var(--dsw-alias-border-l1, #222); background: transparent; color: var(--dsw-alias-label-secondary, #8f8f8f); cursor: pointer; }
      .tm-result__add:hover:not(:disabled) { color: var(--dsw-alias-brand-primary, #4b8bf5); background: var(--tm-hover, #262626); }
      .tm-result__add:disabled { cursor: default; color: var(--tm-warn, #e3b341); }

      .tm-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
      .tm-list--plain { gap: 4px; padding-left: 4px; }
      .tm-list--plain li { font-size: 12.5px; line-height: 1.5; color: var(--dsw-alias-label-primary, #ddd); }
      /* The row is a grid, not a wrapping flex line: the two fixed tracks are the
         contract the column header is drawn against. A wrapping flex row instead
         drops the numbers onto a second line whenever a long name plus its flags
         exceed the width, which is what made the list read as ragged rows of
         unrelated numbers. */
      .tm-row { display: grid; grid-template-columns: minmax(0, 1fr) max-content max-content; column-gap: 12px; align-items: center; padding: 8px 8px; border-radius: 8px; }
      .tm-row:hover { background: var(--tm-hover, #1d1d1d); }
      .tm-row--nav { background: color-mix(in srgb, var(--tm-brand, #4b8bf5) 12%, transparent); box-shadow: inset 2px 0 0 var(--tm-brand, #4b8bf5); }
      .tm-row__main { position: relative; min-width: 0; display: flex; align-items: center; gap: 10px; cursor: pointer; }
      .tm-row__sym { flex: 0 0 74px; font-weight: 600; font-size: 12.5px; }
      .tm-row__name { position: relative; flex: 0 1 auto; min-width: 0; font-size: 12.5px; color: var(--dsw-alias-label-secondary, #8f8f8f); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .tm-row__flag { flex: 0 0 auto; font-size: 10px; line-height: 1.6; padding: 0 5px; border-radius: 999px; border: 1px solid var(--dsw-alias-state-warn-primary, #e3b341); color: var(--dsw-alias-state-warn-primary, #e3b341); }
      .tm-row__err { flex: 0 0 auto; font-size: 11px; color: var(--tm-err, #e0836f); }
      .tm-row__quote { display: grid; grid-template-columns: 92px 74px 62px 50px; column-gap: 12px; align-items: baseline; justify-items: end; }
      .tm-row__price { font-size: 13.5px; font-weight: 600; font-variant-numeric: tabular-nums; text-align: right; }
      .tm-row__chg { font-size: 12px; font-variant-numeric: tabular-nums; text-align: right; }
      .tm-row__pct { font-size: 12px; font-variant-numeric: tabular-nums; text-align: right; }
      .tm-row__pp { font-size: 10px; opacity: .55; font-variant-numeric: tabular-nums; white-space: nowrap; }
      .tm-row__ts { font-size: 11px; color: var(--dsw-alias-label-secondary, #7f7f7f); font-variant-numeric: tabular-nums; text-align: right; }
      .tm-row__tools { min-width: 102px; display: flex; gap: 2px; justify-content: flex-end; }
      .tm-row__cost { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-top: 7px; border-top: 1px dashed color-mix(in srgb, var(--tm-text, #ffffff) 14%, transparent); }
      .tm-row__cost-sum { font-size: 11.5px; color: var(--tm-text-dim, #8a8a8a); font-variant-numeric: tabular-nums; }
      .tm-row__sell { flex-basis: 100%; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-top: 7px; border-top: 1px dashed color-mix(in srgb, var(--tm-text, #ffffff) 10%, transparent); }
      .tm-row__sell-sum { font-size: 11.5px; color: var(--tm-text-dim, #8a8a8a); font-variant-numeric: tabular-nums; }
      .tm-btn[disabled] { opacity: .45; cursor: default; }
      /* The two entries that OFFER something (record a position, set an alert) stay out
         of the resting list: with ten names on a board, two dashed pills on every row are
         the noise that pushes the name column to nothing. They take up the same width at
         rest and appear when the row is pointed at or focused, so the columns never move
         and the entry is still one click away. A chip that REPORTS a state — held, alerted,
         the day's money — is information and stays visible. */
      .tm-row__flag--cost, .tm-row__flag--alertset { border-style: dashed; opacity: 0; pointer-events: none; }
      .tm-row:hover .tm-row__flag--cost, .tm-row:hover .tm-row__flag--alertset,
      .tm-row:focus-within .tm-row__flag--cost, .tm-row:focus-within .tm-row__flag--alertset { opacity: 0.7; pointer-events: auto; }
      .tm-row__flag--cost:hover, .tm-row__flag--alertset:hover { opacity: 1; }
      .tm-row__flag--edit { cursor: pointer; font: inherit; }
      .tm-row__alert { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-top: 7px; border-top: 1px dashed color-mix(in srgb, var(--tm-text, #ffffff) 14%, transparent); }

      .tm-row--head { padding: 0 8px 6px; cursor: default; }
      .tm-row--head:hover { background: transparent; }
      .tm-row__sort { appearance: none; background: none; border: 0; margin: 0; padding: 0; font: inherit; color: inherit; cursor: pointer; letter-spacing: inherit; pointer-events: auto; }
      .tm-row__sort:hover { color: var(--tm-brand, currentColor); text-decoration: underline dotted; }
      .tm-row__sort--on { color: var(--tm-brand, currentColor); font-weight: 600; }
      .tm-row--head .tm-row__sym, .tm-row--head .tm-row__name, .tm-row--head .tm-row__quote { font-size: 10.5px; font-weight: 500; color: var(--dsw-alias-label-secondary, #8f8f8f); }
      .tm-row--head .tm-row__sym { flex: 0 0 74px; }
      @media (max-width: 1130px) {
        /* Five index tiles on one row leave ~186px per tile: the third source
           link no longer fits beside the other two, so drop it instead of
           wrapping a lone word onto a second line. */
        .tm-index__meta .tm-source:last-child { display: none; }
      }
      @media (max-width: 1100px) {
        /* The quote block is fixed at 208px and the tools at 102px, so the name
           column is whatever is left: at 1100px that is 310px, at 900px it is
           111px in chinese and 85px in english — a 45-character ETF name got
           eight truncations out of eleven rows, the longest needing 335px. A
           name column that cannot hold a name is not a column, so below 1100px
           the row stops being three columns and becomes two lines: identity and
           tools on the first, the numbers on the second. The quote block keeps
           its own columns and right alignment, it just no longer competes with
           the name for the same 208px. Above 1100px nothing changes. */
        .tm-row {
          grid-template-columns: minmax(0, 1fr) auto;
          grid-template-areas: 'main tools' 'quote quote';
          row-gap: 4px;
        }
        .tm-row__main { grid-area: main; flex-wrap: wrap; }
        .tm-row__name { flex: 1 1 auto; min-width: 0; }
        .tm-row__tools { grid-area: tools; min-width: 0; }
        .tm-row__quote { grid-area: quote; grid-template-columns: 84px 66px 58px; justify-content: start; }
        .tm-row__ts, .tm-row--head .tm-row__quote > span:last-child { display: none; }
        .tm-row__cost, .tm-row__alert { grid-column: 1 / -1; }
      }
      @media (max-width: 820px) {
        /* The card-top toolbar gains a chip with every release; on a narrow
           panel it wraps to a second line instead of pushing Export off the
           edge, and stays right-aligned so the title still owns the left. */
        /* The events card packs chips + filter + count on one baseline row; on a
           narrow phone that row overflows, so it wraps and the filter grows. */
        .tm-ev__controls { row-gap: 6px; }
        /* The session chip is a nice-to-have: past 820px the clock text drops,
           past 620px the whole chip does, so it never fights the tabs for room. */
        .tm-session__clock { display: none; }
        /* Tag pills ride inside the fixed-width name column; past 620px the
           card-top filter chips already carry the grouping, so the pills drop
           instead of squeezing the name into a sliver. */
        @media (max-width: 620px) { .tm-row__tag, .tm-row__flag--cost, .tm-row__flag--alertset { display: none; } .tm-session { display: none; } }
        /* A rating row's date is the least load-bearing cell; past 620px the
           firm, the action and the grades keep the row readable on their own. */
        @media (max-width: 620px) {
          .tm-rate__row { grid-template-columns: minmax(0, 1fr) auto auto; }
          .tm-rate__when { display: none; }
        }
        /* The date column is the least load-bearing part of a rating row: on a
           phone the firm, the direction and the grade keep the line readable. */
        @media (max-width: 620px) { .tm-rate__row { grid-template-columns: minmax(0, 1fr) auto auto; } .tm-rate__when { display: none; } }
      }

      .tm-detail { display: flex; flex-direction: column; gap: 12px; }
      .tm-detail__head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .tm-detail__actions { display: flex; align-items: center; gap: 8px; margin-left: auto; flex-wrap: wrap; }
      .tm-detail__id { display: flex; flex-direction: column; gap: 2px; min-width: 180px; }
      .tm-detail__title { margin: 0; font-size: 17px; }
      .tm-detail__sub { display: flex; gap: 8px; font-size: 11.5px; color: var(--dsw-alias-label-secondary, #999); flex-wrap: wrap; }
      .tm-rel { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 7px; margin-top: 3px; font-size: 11.5px; color: var(--dsw-alias-label-secondary, #999); }
      .tm-rel__k { font-size: 10px; letter-spacing: .04em; text-transform: uppercase; opacity: .8; }
      .tm-rel__v { font-variant-numeric: tabular-nums; }
      .tm-rel__gap { font-variant-numeric: tabular-nums; }
      /* The 20-session figure follows the day figure, separated by a dot so the
         two windows never read as one number. */
      .tm-rel__rs { font-variant-numeric: tabular-nums; }
      .tm-rel__rs::before { content: '·'; margin-right: 6px; opacity: .45; }
      .tm-macro { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 7px; margin-top: 3px; font-size: 11.5px; color: var(--dsw-alias-label-secondary, #999); }
      .tm-macro__k { font-size: 10px; letter-spacing: .04em; text-transform: uppercase; opacity: .8; }
      .tm-macro__name { color: var(--tm-warn, #c9a227); }
      .tm-macro__when { font-variant-numeric: tabular-nums; }
      .tm-macro__impact { flex: 1 1 220px; opacity: .9; }
      /* Keyboard affordances in the detail head. Touch devices never get the
         keys, so @media (hover:none) drops the hint entirely. */
      .tm-detail__keys { display: inline-flex; gap: 4px; margin-left: 2px; }
      .tm-detail__kbd { min-width: 18px; padding: 1px 5px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28)); border-radius: 5px; background: var(--tm-tile, transparent); font-size: 10.5px; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary, #999); text-align: center; }
      @media (hover: none) { .tm-detail__keys { display: none; } }
      .tm-badge { border: 1px solid var(--dsw-alias-border-l2, #3a3a3a); border-radius: 999px; padding: 1px 7px; font-size: 11px; }
      .tm-badge--held { border-color: color-mix(in srgb, var(--tm-brand, #4b8bf5) 45%, transparent); color: var(--tm-brand, #4b8bf5); font-variant-numeric: tabular-nums; }
      .tm-detail__price { display: flex; flex-direction: column; gap: 2px; margin-left: auto; }
      .tm-detail__last { font-size: 22px; font-weight: 650; font-variant-numeric: tabular-nums; }
      .tm-detail__chg { font-size: 12.5px; font-variant-numeric: tabular-nums; }

      .tm-ranges { display: flex; gap: 4px; }
      .tm-range { border: 1px solid var(--dsw-alias-border-l2, #333); background: transparent; color: var(--dsw-alias-label-secondary, #999); font: inherit; font-size: 12px; padding: 2px 10px; border-radius: 999px; cursor: pointer; }
      .tm-range:hover { color: var(--dsw-alias-label-primary, #eee); }
      .tm-range--active { background: var(--dsw-alias-brand-primary, #4b8bf5); border-color: transparent; color: #fff; }
      .tm-range__split { display: inline-flex; gap: 2px; margin-left: 8px; padding-left: 8px; border-left: 1px solid color-mix(in srgb, currentColor 22%, transparent); }
      .tm-range--size { padding: 2px 8px; letter-spacing: 0.02em; }

      .tm-chart { display: flex; flex-direction: column; gap: 4px; }
      .tm-chart__svg { width: 100%; height: 340px; display: block; }
      .tm-chart__grid { stroke: var(--dsw-alias-border-l1, #2a2a2a); stroke-width: 1; vector-effect: non-scaling-stroke; }
      .tm-chart__wick { stroke-width: 1; vector-effect: non-scaling-stroke; }
      .tm-chart__body { stroke: none; }
      .tm-up-stroke { stroke: var(--tm-up, #35c98a); } .tm-down-stroke { stroke: var(--tm-down, #ff6b5e); }
      .tm-up-fill { fill: var(--tm-up, #35c98a); } .tm-down-fill { fill: var(--tm-down, #ff6b5e); }
      .tm-chart__vol { fill: var(--tm-vol, rgba(120,130,150,.28)); }
      .tm-chart__vol--up { fill: var(--tm-vol-up, rgba(53,201,138,.35)); }
      .tm-chart__ma { stroke-width: 1.4; vector-effect: non-scaling-stroke; }
      .tm-chart__ma--ma20 { stroke: var(--tm-ma20, #e0b64a); } .tm-chart__ma--ma50 { stroke: var(--tm-ma50, #5aa7e0); } .tm-chart__ma--ma200 { stroke: var(--tm-ma200, #b07de0); }
      .tm-chart__level { stroke: var(--tm-warn, #c9a227); stroke-width: 1; stroke-dasharray: 4 3; opacity: 0.85; }
      .tm-chart__level-tag { fill: var(--tm-warn, #c9a227); font-size: 11px; letter-spacing: 0.02em; }
      .tm-chart__read { padding: 6px 0 0; font-size: 11.5px; line-height: 1.6; color: var(--tm-text-dim, #9aa4b2); }
      .tm-relchart { margin-top: 10px; padding-top: 8px; border-top: 1px dashed color-mix(in srgb, var(--tm-text, #ffffff) 12%, transparent); }
      .tm-relchart__head { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: baseline; font-size: 11.5px; }
      .tm-relchart__k { color: var(--dsw-alias-label-secondary, #8c8c8c); }
      .tm-relchart__v { font-weight: 600; font-variant-numeric: tabular-nums; }
      .tm-relchart__w { color: var(--dsw-alias-label-secondary, #8c8c8c); font-variant-numeric: tabular-nums; }
      .tm-relchart__svg { width: 100%; height: 120px; display: block; margin-top: 4px; }
      .tm-relchart__zero { stroke: var(--tm-text-dim, #9aa4b2); stroke-width: 1; stroke-dasharray: 4 3; opacity: 0.55; }
      .tm-relchart__zero-tag { fill: var(--tm-text-dim, #9aa4b2); font-size: 11px; font-variant-numeric: tabular-nums; }
      .tm-relchart__line { stroke: var(--tm-brand, #4b8bf5); stroke-width: 1.6; vector-effect: non-scaling-stroke; }
      .tm-relchart__note { margin-top: 4px; font-size: 11px; color: var(--tm-text-dim, #9aa4b2); cursor: help; }
      .tm-chart__legend, .tm-chart__footer { display: flex; gap: 12px; font-size: 11px; color: var(--dsw-alias-label-secondary, #8c8c8c); flex-wrap: wrap; }
      .tm-chart__ma-key--ma20 { color: var(--tm-ma20, #e0b64a); } .tm-chart__ma-key--ma50 { color: var(--tm-ma50, #5aa7e0); } .tm-chart__ma-key--ma200 { color: var(--tm-ma200, #b07de0); }

      .tm-columns { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
      .tm-card--news--empty { align-self: start; }
      @media (max-width: 900px) { .tm-columns { grid-template-columns: 1fr; } }
      .tm-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 6px 12px; }
      .tm-cell { display: flex; flex-direction: column; gap: 1px; }
      .tm-cell__k { font-size: 11px; color: var(--dsw-alias-label-secondary, #8a8a8a); }
      .tm-cell__v { font-size: 12.5px; font-variant-numeric: tabular-nums; }
      .tm-desc { margin: 8px 0 0; font-size: 12px; line-height: 1.55; color: var(--dsw-alias-label-secondary, #a5a5a5); }
    .tm-header__help { width: 24px; height: 24px; font-size: 12px; font-weight: 700; }
    .tm-help { position: fixed; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center; background: rgba(0, 0, 0, 0.45); }
    .tm-help__card { width: min(420px, calc(100vw - 32px)); padding: 14px 16px 16px; border-radius: 12px; background: var(--tm-surface, #ffffff); color: var(--tm-text, #ffffff); box-shadow: 0 18px 48px rgba(0, 0, 0, 0.35); border: 1px solid color-mix(in srgb, var(--tm-text, #ffffff) 12%, transparent); }
    .tm-help__head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
    .tm-help__title--sub { margin: 12px 0 4px; }
    .tm-help__copy { margin-top: 6px; font: inherit; font-size: 11px; color: var(--tm-text-dim, #b6b6c2); background: none; border: 1px solid var(--tm-border-2, #3a3a46); border-radius: 999px; padding: 2px 10px; cursor: pointer; }
    .tm-help__copy:hover { color: var(--tm-text, #ffffff); border-color: var(--tm-brand, #4b8bf5); }
    .tm-help__key { font-size: 11px; color: var(--tm-text-dim, #b6b6c2); }

    /* Fixed positioning is the point: an ancestor with overflow hidden and no
       height clips absolutely positioned children too, but a fixed box survives
       unless the ancestor is transformed. */
    .tm-zero { position: fixed; top: 10px; left: 10px; right: 10px; z-index: 2147483000; display: flex; flex-direction: column; gap: 3px; padding: 10px 12px; border: 1px solid var(--tm-warn, #e3b341); border-radius: 8px; background: #1a160c; color: #f2e2b8; font-size: 12px; line-height: 1.55; box-shadow: 0 8px 24px rgba(0,0,0,.45); }
    .tm-zero b { font-size: 12.5px; }
    .tm-kbd--mark { color: var(--tm-text, #ffffff); }
    .tm-help__title { font-size: 13px; font-weight: 600; }
    .tm-help__list { margin: 0; }
    .tm-help__row { display: flex; align-items: baseline; gap: 12px; padding: 5px 0; border-top: 1px solid color-mix(in srgb, var(--tm-text, #ffffff) 8%, transparent); }
    .tm-help__row:first-child { border-top: 0; }
    .tm-help__row dt { flex: 0 0 72px; margin: 0; }
    .tm-help__row dd { margin: 0; font-size: 12px; color: var(--tm-muted, #9aa0aa); }
    .tm-eps { display: flex; flex-direction: column; gap: 2px; }
    .tm-eps__row { display: grid; grid-template-columns: 72px minmax(96px, 1fr) minmax(48px, 120px) 64px; align-items: center; gap: 10px; padding: 5px 0; border-bottom: 1px solid var(--tm-border, #2a2a34); }
    .tm-eps__row:last-child { border-bottom: 0; }
    .tm-eps__q { font-size: 11.5px; color: var(--tm-muted, #9aa0aa); font-variant-numeric: tabular-nums; }
    .tm-eps__nums { font-size: 12.5px; font-variant-numeric: tabular-nums; }
    .tm-eps__bar { height: 6px; border-radius: 999px; background: color-mix(in srgb, var(--tm-text, #ffffff) 10%, transparent); overflow: hidden; }
    .tm-eps__fill { display: block; height: 100%; border-radius: 999px; background: currentColor; }
    .tm-eps__pct { text-align: right; font-size: 12.5px; font-weight: 600; font-variant-numeric: tabular-nums; }
    .tm-sizing { display: flex; flex-wrap: wrap; gap: 10px 14px; margin-bottom: 12px; }
    .tm-sizing__field { display: flex; flex-direction: column; gap: 4px; min-width: 132px; flex: 0 1 auto; }
    .tm-sizing__k { font-size: 11px; color: var(--tm-muted, #9aa0aa); }
    .tm-sizing__in { width: 132px; padding: 5px 8px; border-radius: 8px; font-size: 12.5px; font-variant-numeric: tabular-nums; color: var(--tm-text, #ffffff); background: color-mix(in srgb, var(--tm-text, #ffffff) 6%, transparent); border: 1px solid color-mix(in srgb, var(--tm-text, #ffffff) 18%, transparent); }
    .tm-sizing__out { display: grid; grid-template-columns: repeat(auto-fit, minmax(104px, 1fr)); gap: 10px 14px; }
    .tm-sizing__cell { display: flex; flex-direction: column; gap: 2px; }
    .tm-sizing__v { font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums; }
    .tm-sizing__note { margin-top: 8px; font-size: 11.5px; color: var(--tm-muted, #9aa0aa); }
    /* The suggestion is only useful if it can be adopted in one click; the
       button sits on the same line as the note so the card gains no height. */
    .tm-sizing__use { margin-left: 6px; padding: 2px 8px; font-size: 11.5px; border-radius: 6px; }
    .tm-sizing__arm { margin-left: 6px; padding: 2px 8px; font-size: 11.5px; border-radius: 6px; }
    /* The card offers the watch for whatever level is actually in the field, so
       it has to be reachable when a stop was typed — not only on the suggestion
       line. It sits where the plan's cost note ends, one click from the number
       it watches. */
    .tm-sizing__watch { margin-left: 6px; padding: 2px 8px; font-size: 11.5px; border-radius: 6px; }
    /* Same one-click adoption, applied to the account field: it sits under the
       input rather than beside it so the three fields stay on one row. */
    .tm-sizing__fill { align-self: flex-start; padding: 2px 8px; font-size: 11.5px; border-radius: 6px; }
    /* Under the input, like the account offer: it must not push the three
       fields onto separate rows. */
    .tm-sizing__risk { align-self: flex-start; padding: 2px 8px; font-size: 11.5px; border-radius: 6px; }
    /* The share count that follows the suggested stop is a derivation, not a new
       field, so it inherits the note's muted styling and only differs by being
       slightly dimmer — the reader should see it as an explanation of the number
       to its left. */
    .tm-sizing__hint { color: color-mix(in srgb, var(--tm-muted, #9aa0aa) 78%, transparent); }
    /* An armed plan is a state the panel will act on, not an explanation, so it
       reads as settled rather than muted: same size, but carrying the alert
       colour the row chip and the banner already use for the same fact. */
    .tm-sizing__note--armed { color: var(--tm-brand, #4b8bf5); }
    .tm-sizing__unarm { margin-left: 6px; padding: 2px 8px; font-size: 11.5px; border-radius: 6px; }
    .tm-kbd { display: inline-block; min-width: 26px; padding: 1px 6px; border-radius: 6px; font: 600 11px/1.7 ui-monospace, SFMono-Regular, Menlo, monospace; text-align: center; color: var(--tm-text, #ffffff); background: color-mix(in srgb, var(--tm-text, #ffffff) 8%, transparent); border: 1px solid color-mix(in srgb, var(--tm-text, #ffffff) 16%, transparent); }
    .tm-about { margin-top: 10px; }
    .tm-about__facts { display: flex; flex-wrap: wrap; gap: 4px 16px; }
    .tm-about__fact { font-size: 12px; color: var(--tm-text, #ffffff); }
    .tm-about__k { margin-right: 6px; color: var(--tm-muted, #9aa0aa); }
    .tm-about__link { color: var(--tm-brand, #4b8bf5); text-decoration: none; }
    .tm-about__link:hover { text-decoration: underline; }
    .tm-desc--clamp { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
    .tm-about__more { margin-top: 4px; padding: 0; font-size: 12px; cursor: pointer; background: none; border: 0; color: var(--tm-brand, #4b8bf5); }
      .tm-up { color: var(--tm-up, #35c98a); } .tm-down { color: var(--tm-down, #ff6b5e); } .tm-flat { color: inherit; }

      .tm-fresh { display: flex; gap: 8px; align-items: center; font-size: 11px; color: var(--dsw-alias-label-secondary, #8f8f8f); flex-wrap: wrap; }
      .tm-fresh--compact { font-size: 10.5px; }
      .tm-fresh--stale .tm-fresh__time { color: var(--tm-warn, #e3b341); }
      .tm-fresh__note { opacity: .85; }
      .tm-fresh__why { border: 1px solid var(--dsw-alias-border-l2, #3a3a3a); border-radius: 999px; padding: 0 6px; }
      .tm-chart__partial { border: 1px solid var(--tm-warn, #e3b341); color: var(--tm-warn, #e3b341); border-radius: 999px; padding: 0 6px; cursor: help; }
      .tm-note { margin: 6px 0; font-size: 11.5px; line-height: 1.5; color: var(--dsw-alias-label-secondary, #a5a5a5); }
      .tm-note--warn { border-left: 2px solid var(--tm-warn, #e3b341); padding-left: 8px; color: var(--tm-warn, #e3b341); }
      .tm-note--ok { border-left: 2px solid var(--tm-up, #35c98a); padding-left: 8px; color: var(--tm-up, #35c98a); }
      .tm-grid--muted { opacity: .6; }
    .tm-hint__why { margin-top: 4px; opacity: .8; font-size: 12px; }

      .tm-ai { display: flex; flex-direction: column; gap: 8px; }
      .tm-ai__summary { margin: 0; font-size: 13px; line-height: 1.55; }
      .tm-ai__h { margin: 6px 0 2px; font-size: 12px; color: var(--dsw-alias-label-secondary, #9a9a9a); text-transform: uppercase; letter-spacing: .05em; }
      .tm-ask { margin: 0; display: flex; }
      .tm-ask .tm-input { border: 1px solid var(--dsw-alias-border-l2, #333); border-radius: 8px; padding: 6px 9px; background: var(--tm-tile, #1c1c1c); }
      .tm-levels { display: flex; gap: 6px; flex-wrap: wrap; }
      .tm-level { border-radius: 6px; padding: 1px 7px; font-size: 12px; font-variant-numeric: tabular-nums; }
      .tm-level--sup { background: var(--tm-up-soft, rgba(53,201,138,.16)); color: var(--tm-up-ink, #6fd0a0); }
      .tm-level--res { background: var(--tm-down-soft, rgba(255,107,94,.16)); color: var(--tm-down-ink, #eba294); }
      .tm-levels-block { margin-top: 10px; }
      /* 1.1: 52-week position rail under the level cells. */
      .tm-range { grid-column: 1 / -1; display: flex; align-items: center; gap: 8px; margin-top: 2px; }
      .tm-range__track { position: relative; flex: 1; height: 4px; border-radius: 999px; background: color-mix(in srgb, var(--tm-brand) 18%, transparent); }
      .tm-range__fill { position: absolute; top: 50%; width: 9px; height: 9px; border-radius: 999px; background: var(--tm-brand); transform: translate(-50%, -50%); box-shadow: 0 0 0 2px var(--tm-surface); }
      .tm-range__cost { position: absolute; top: 50%; width: 7px; height: 7px; border-radius: 999px; background: transparent; border: 2px solid var(--tm-warn, #c9a227); transform: translate(-50%, -50%); }
      .tm-range__fill--hot { background: var(--tm-up); }
      .tm-range__fill--cold { background: var(--tm-down); }
      .tm-range__lo, .tm-range__hi { font-size: 10px; color: var(--tm-muted); font-variant-numeric: tabular-nums; }
      .tm-levels-block__k { font-size: 11px; color: var(--dsw-alias-label-secondary, #8a8a8a); display: block; margin-bottom: 4px; }
      .tm-brief { display: flex; flex-direction: column; gap: 18px; }
      .tm-brief__headline { margin: 0; font-size: 14px; font-weight: 600; line-height: 1.55; }
      /* A rule-written brief is labelled before its numbers, not after them. */
      .tm-brief__local {
        display: inline-block;
        /* The brief column is a flex stack, so a badge without an explicit
           align-self is stretched into a full-width dashed box that reads as an
           empty input rather than a label. */
        align-self: flex-start;
        margin: -2px 0 6px;
        padding: 0 6px;
        border-radius: 999px;
        font-size: 10px;
        line-height: 1.7;
        letter-spacing: 0.04em;
        color: var(--tm-warn, #c9a227);
        border: 1px dashed color-mix(in srgb, var(--tm-warn, #c9a227) 55%, transparent);
      }
      .tm-brief__when { margin: 0; font-size: 11px; color: var(--tm-muted); font-variant-numeric: tabular-nums; }
      .tm-brief__pager { display: flex; align-items: center; gap: 4px; }
      .tm-brief__page {
        padding: 0 7px;
        font: inherit;
        font-size: 12px;
        line-height: 1.7;
        color: var(--tm-text-dim);
        background: transparent;
        border: 1px solid var(--tm-border-2);
        border-radius: 4px;
        cursor: pointer;
      }
      .tm-brief__page:hover:not(:disabled) { color: var(--tm-text); border-color: var(--tm-brand); }
      .tm-brief__page:disabled { opacity: 0.35; cursor: default; }
      .tm-brief__pagenum { font-size: 10.5px; color: var(--tm-muted); font-variant-numeric: tabular-nums; }
      .tm-brief__older { margin: 2px 0 6px; font-size: 11px; color: var(--tm-warn, #c9a227); }
      .tm-brief__sectors { font-size: 11.5px; display: flex; flex-wrap: wrap; gap: 4px 6px; align-items: baseline; }
      .tm-brief__sectors > span:first-child { color: var(--tm-muted); }
      .tm-brief__sectors > span[class] { white-space: nowrap; }
      /* 1.1: loading skeleton for the brief card — same tile language, no
         spinner flash, and the layout is already correct before data lands. */
      .tm-skeleton { display: flex; flex-direction: column; gap: 10px; padding: 2px 0 4px; }
      .tm-skeleton__bar { height: 12px; border-radius: 6px; background: var(--tm-tile); animation: tm-pulse 1.4s ease-in-out infinite; }
      .tm-skeleton__bar--wide { width: 72%; height: 14px; }
      .tm-skeleton__bar--dim { opacity: 0.55; width: 55%; }
      .tm-skeleton__stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
      .tm-skeleton__stats span { height: 42px; border-radius: 9px; background: var(--tm-tile); animation: tm-pulse 1.4s ease-in-out infinite; }
      .tm-skeleton__stats span:nth-child(2) { animation-delay: 0.12s; }
      .tm-skeleton__stats span:nth-child(3) { animation-delay: 0.24s; }
      @keyframes tm-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.55; } }
      @media (prefers-reduced-motion: reduce) { .tm-skeleton__bar, .tm-skeleton__stats span { animation: none; } }
      .tm-brief__stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
      .tm-brief__stats .tm-cell { padding: 10px 12px; border-radius: 10px; background: var(--tm-tile, #1d1d1d); gap: 2px; }
      .tm-brief__stats .tm-cell__v { font-size: 17px; font-weight: 600; line-height: 1.2; }
      .tm-brief__movers { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
      .tm-brief__mover { display: flex; flex-direction: column; gap: 4px; padding: 10px 12px; border-radius: 10px; background: var(--tm-tile, #1d1d1d); }
      .tm-brief__mover-k { font-size: 11px; color: var(--dsw-alias-label-secondary, #8a8a8a); }
      .tm-brief__mover-v { font-size: 12.5px; line-height: 1.5; }
      .tm-brief__block { display: flex; flex-direction: column; gap: 8px; }
      .tm-brief__label { margin: 0; font-size: 11px; font-weight: 600; letter-spacing: 0.06em; color: var(--dsw-alias-label-secondary, #8a8a8a); }
      .tm-brief__text { margin: 0; font-size: 12.5px; line-height: 1.7; }
      .tm-brief__list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
      .tm-brief__list li { position: relative; padding-left: 14px; font-size: 12.5px; line-height: 1.7; }
      .tm-brief__list li::before { content: ''; position: absolute; left: 2px; top: 0.62em; width: 4px; height: 4px; border-radius: 50%; background: currentColor; opacity: 0.32; }
      .tm-brief__sym { font-weight: 600; margin-right: 3px; }
      .tm-brief__why { margin-left: 6px; font-size: 10px; line-height: 1.7; color: var(--tm-muted, #8a8f98); cursor: help; }
          .tm-brief__more { font-size: 11px; color: var(--tm-muted, #8a8f98); }
      .tm-brief__quiet { color: var(--tm-text-dim, #9aa4b2); }
      .tm-brief__hold { display: inline-block; margin-right: 6px; padding: 0 5px; border-radius: 999px; font-size: 10px; line-height: 1.7; color: var(--tm-brand, #4b8bf5); border: 1px solid color-mix(in srgb, var(--tm-brand, #4b8bf5) 45%, transparent); }
      .tm-brief__outside { display: inline-block; margin-right: 6px; padding: 0 5px; border-radius: 999px; font-size: 10px; line-height: 1.7; color: var(--tm-muted, #8a8f98); border: 1px dashed color-mix(in srgb, var(--tm-muted, #8a8f98) 55%, transparent); }
      .tm-brief__sym--go { font: inherit; color: var(--tm-brand); background: var(--tm-tile); border: none; border-radius: 5px; padding: 1px 5px; cursor: pointer; }
      .tm-brief__sym--go:hover { background: var(--tm-hover); }
      .tm-brief__block--actions .tm-brief__label { color: var(--dsw-alias-brand-primary, #4c8dff); }
      .tm-brief__actions { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
      .tm-brief__actions li { display: flex; gap: 8px; align-items: flex-start; padding: 9px 11px; border: 1px solid var(--dsw-alias-border-l1, #262626); border-radius: 9px; background: var(--tm-tile, #1d1d1d); font-size: 12.5px; line-height: 1.6; }
      .tm-brief__n { flex: 0 0 16px; height: 16px; margin-top: 1px; border: 1px solid var(--dsw-alias-border-l1, #333); border-radius: 5px; background: var(--tm-btn-bg, #1b1b22); display: inline-flex; align-items: center; justify-content: center; font-size: 10px; font-weight: 600; color: var(--dsw-alias-label-secondary, #8f8f8f); font-variant-numeric: tabular-nums; }
      .tm-brief__action-text { flex: 1 1 auto; min-width: 0; }
      .tm-brief p { margin: 0; font-size: 12.5px; line-height: 1.5; }

      .tm-status { grid-area: status; display: flex; align-items: center; gap: 10px; min-width: 0; position: relative; }
      .tm-status__pill { flex: 0 0 auto; display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--dsw-alias-border-l1, #2f2f2f); background: transparent; color: var(--dsw-alias-label-secondary, #999); font: inherit; font-size: 11px; padding: 3px 9px; border-radius: 999px; cursor: pointer; white-space: nowrap; }
      .tm-status__active { opacity: .7; }
      .tm-status__meta { flex: 1 1 auto; min-width: 0; font-size: 11px; color: var(--dsw-alias-label-secondary, #7f7f7f); text-align: right; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .tm-status__chain { font-size: 11px; color: var(--dsw-alias-label-secondary, #8f8f8f); padding: 2px 4px 6px; margin-bottom: 2px; border-bottom: 1px solid var(--dsw-alias-border-l1, #2f2f2f); word-break: break-word; }
      .tm-status__chains { white-space: normal; word-break: break-word; }
      .tm-status__foot { font-size: 10.5px; color: var(--dsw-alias-label-secondary, #7f7f7f); padding: 6px 4px 2px; margin-top: 2px; border-top: 1px solid var(--dsw-alias-border-l1, #2f2f2f); word-break: break-word; }
      .tm-status__pop { position: absolute; top: calc(100% + 6px); left: 0; right: auto; z-index: 60; width: 380px; padding: 8px; border: 1px solid var(--tm-border-2, #3a3a46); border-radius: 9px; background: var(--tm-overlay, #111116); box-shadow: var(--tm-shadow-pop, 0 18px 40px rgba(0,0,0,.14)); display: flex; flex-direction: column; gap: 4px; }
      .tm-status__row { display: flex; align-items: center; gap: 6px; font-size: 11.5px; }
      .tm-status__name { font-weight: 600; }
      .tm-status__stats { color: var(--dsw-alias-label-secondary, #8f8f8f); }
      .tm-status__err { color: var(--tm-err, #e0836f); margin-left: auto; max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .tm-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--tm-text-dim, #777); display: inline-block; }
      .tm-dot--ok { background: var(--tm-up, #35c98a); } .tm-dot--bad { background: var(--tm-down, #ff6b5e); }

      .tm-chips { display: flex; gap: 6px; flex-wrap: wrap; }
      .tm-chip { border: 1px solid var(--dsw-alias-border-l2, #333); background: transparent; color: var(--dsw-alias-label-primary, #ddd); font: inherit; font-size: 12px; padding: 2px 9px; border-radius: 999px; cursor: pointer; }
      .tm-chip--add { min-width: 22px; padding: 2px 7px; font-weight: 600; color: var(--dsw-alias-label-secondary, #8f8f8f); }
      .tm-chip--add:hover { color: var(--dsw-alias-brand, #4b8bf5); border-color: var(--dsw-alias-border-l2, #3a3a46); background: var(--tm-hover, rgba(16,16,20,.05)); }
      .tm-chip:hover { border-color: var(--dsw-alias-brand-primary, #4b8bf5); }
      .tm-chip--active { border-color: var(--dsw-alias-brand-primary, #4b8bf5); color: var(--dsw-alias-brand-primary, #4b8bf5); }
      /* 1.1 tags: row labels + the card's filter chips + the detail editor. */
      .tm-row__tag { font-size: 10.5px; line-height: 1; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-layer-2, var(--tm-tile)); color: var(--dsw-alias-text-muted); white-space: nowrap; }
      .tm-row__tag--go { font: inherit; cursor: pointer; }
      .tm-row__tag--go:hover { color: var(--dsw-alias-brand, #4b8bf5); border-color: var(--dsw-alias-border-l1); }
      .tm-tagrow { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 0 8px; }      .tm-detail__tags { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 2px 0 10px; }
      .tm-detail__tags-k { font-size: 11px; color: var(--dsw-alias-text-muted); }
      .tm-detail__sell { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 8px; }
      .tm-detail__tag { display: inline-flex; align-items: center; gap: 3px; font-size: 11px; padding: 2px 4px 2px 9px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-layer-2, var(--tm-tile)); }
      .tm-detail__tag-x { border: 0; background: none; color: var(--dsw-alias-text-muted); font-size: 12px; line-height: 1; padding: 2px 4px; border-radius: 999px; cursor: pointer; }
      .tm-detail__tag-x:hover { color: var(--dsw-alias-brand-primary, #4b8bf5); }
      /* One row of this page is an input and the next is a field: the tag box was
         18px tall while every alert box is 27, so it read as plain text next to
         clickable chips. Same metrics as .tm-alertfield__in, pill shape kept. */
      .tm-detail__tag-add { width: 132px; min-height: 27px; box-sizing: border-box; padding: 4px 10px; font-size: 11.5px; border: 1px solid color-mix(in srgb, var(--tm-text, #ffffff) 22%, transparent); border-radius: 8px; background: transparent; color: inherit; }
      .tm-detail__tag-add:focus { outline: none; border-color: var(--dsw-alias-brand-primary, #4b8bf5); box-shadow: 0 0 0 3px var(--tm-focus); }
      /* 1.1 heat strip: the whole watchlist's day at a glance. */
      .tm-brief__copy { margin-left: 8px; padding: 2px 8px; border: 1px solid var(--dsw-alias-border-l1, #2a2a2a); border-radius: 999px; background: none; font-size: 10.5px; color: var(--dsw-alias-label-secondary, #8a8a8a); cursor: pointer; }
      .tm-brief__copy:hover { color: var(--tm-brand); border-color: var(--tm-brand); }
      .tm-brief__age { color: var(--tm-warn, #b78103); }
      .tm-brief__copy:hover { color: var(--tm-brand); border-color: var(--tm-brand); }
      .tm-heat { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 0 2px; }
      .tm-sect { display: flex; flex-wrap: wrap; gap: 6px; }
      .tm-sect__tile { display: inline-flex; align-items: baseline; gap: 5px; font-size: 11px; font-weight: 600; padding: 3px 9px; border-radius: 999px; border: 1px solid var(--tm-border-1); background: var(--tm-tile); cursor: pointer; font-variant-numeric: tabular-nums; }
      .tm-sect__tile:hover { filter: brightness(0.94); border-color: var(--tm-border-2); }
      .tm-sect__name { color: var(--tm-text); }
      .tm-sect__sym { color: var(--tm-text-dim, var(--dsw-alias-text-muted)); font-weight: 400; }
      .tm-sect__pct { font-weight: 400; }
      .tm-heat__k { font-size: 11px; color: var(--dsw-alias-text-muted); margin-right: 2px; }
      .tm-heat__chip { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; font-weight: 600; padding: 2px 9px; border-radius: 999px; border: 1px solid currentColor; background: var(--dsw-alias-layer-1, transparent); cursor: pointer; font-variant-numeric: tabular-nums; }
      .tm-heat__chip.hover:hover, .tm-heat__chip:hover { filter: brightness(0.92); }
      .tm-heat__pct { font-weight: 400; }
      .tm-card--overview > .tm-chips { padding: 10px 14px 0; }
      .tm-universe { display: flex; flex-direction: column; gap: 10px; }
      .tm-universe__bar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; }
      .tm-universe__tools { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
      .tm-universe__list { list-style: none; margin: 0; padding: 0; max-height: 360px; overflow-y: auto; border: 1px solid var(--dsw-alias-border-l1, #2a2a2a); border-radius: 9px; }
      .tm-universe__row { display: grid; grid-template-columns: 92px minmax(0, 1fr) auto auto; gap: 10px; align-items: center; padding: 5px 10px; border-bottom: 1px solid var(--dsw-alias-border-l1, #2a2a2a); }
      .tm-universe__row--head { position: sticky; top: 0; z-index: 1; background: var(--tm-surface, transparent); cursor: default; }
      .tm-universe__row--head span { font-size: 10.5px; font-weight: 500; color: var(--dsw-alias-label-secondary, #8f8f8f); }
      .tm-universe__row:last-child { border-bottom: none; }
      .tm-universe__row:hover { background: var(--tm-hover, #1d1d1d); }
      .tm-universe__sym { font-weight: 600; font-variant-numeric: tabular-nums; }
      button.tm-universe__sym { appearance: none; background: none; border: none; padding: 0; font: inherit; color: inherit; text-align: left; cursor: pointer; }
      button.tm-universe__sym:hover { color: var(--dsw-alias-brand, #4b8bf5); }
      .tm-universe__name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--dsw-alias-label-primary, #ddd); }
      .tm-universe__meta { font-size: 11px; color: var(--dsw-alias-label-secondary, #8f8f8f); white-space: nowrap; }
      /* The TradingView embed is a third-party page with its own light chrome:
         it stays white in both schemes on purpose. */
      .tm-frame { width: 100%; height: 460px; border: 1px solid var(--dsw-alias-border-l1, #2a2a2a); border-radius: 8px; background: #fff; }
      .tm-hint { font-size: 12px; color: var(--dsw-alias-label-secondary, #8f8f8f); line-height: 1.5; }
      .tm-hint--tiny { font-size: 10.5px; opacity: .75; word-break: break-word; }
      .tm-empty { padding: 14px; text-align: center; font-size: 12.5px; color: var(--dsw-alias-label-secondary, #8a8a8a); }
      .tm-error { display: flex; align-items: center; gap: 10px; padding: 7px 10px; border: 1px solid var(--tm-down, #ff6b5e); background: var(--tm-down-soft, rgba(255,107,94,.16)); border-radius: 8px; font-size: 12px; }
      .tm-error__msg { flex: 1; }
      .tm-spinner { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--dsw-alias-label-secondary, #8f8f8f); padding: 6px 0; }
      .tm-spinner__dot { width: 9px; height: 9px; border-radius: 50%; background: var(--dsw-alias-brand-primary, #4b8bf5); animation: dsh-trading-mode-pulse 1.1s ease-in-out infinite; }
      @keyframes dsh-trading-mode-pulse { 0%,100% { opacity: .25; transform: scale(.8); } 50% { opacity: 1; transform: scale(1.1); } }
      .tm-disclaimer { margin: 4px 0 0; font-size: 11px; color: var(--dsw-alias-label-secondary, #858585); }
      .tm-body::-webkit-scrollbar, .tm-search__panel::-webkit-scrollbar, .tm-universe__list::-webkit-scrollbar { width: 10px; height: 10px; }
      .tm-body::-webkit-scrollbar-thumb, .tm-search__panel::-webkit-scrollbar-thumb, .tm-universe__list::-webkit-scrollbar-thumb { background: var(--tm-border-2, #3a3a46); background-clip: padding-box; border: 3px solid transparent; border-radius: 999px; }
      .tm-body::-webkit-scrollbar-thumb:hover, .tm-search__panel::-webkit-scrollbar-thumb:hover, .tm-universe__list::-webkit-scrollbar-thumb:hover { background: var(--tm-text-dim, #b6b6c2); background-clip: padding-box; border: 3px solid transparent; }
      .tm-body::-webkit-scrollbar-track, .tm-search__panel::-webkit-scrollbar-track, .tm-universe__list::-webkit-scrollbar-track { background: transparent; }
    `

    // -------------------------------------------------------------------- apply
    const module = { exports: {} }

    const name = 'trading-mode'
    const inject = ['slots']

    /**
     * Follow the DSH interface language unless the user picked one here.
     * `ctx.get('locale')` is an optional client service — when this build does
     * not expose it the panel stays switchable and defaults to the browser
     * language.
     */
    function bindPlatformLocale(ctx) {
      let browserLang = 'en'
      try {
        if (typeof navigator !== 'undefined' && navigator.language) browserLang = normalizeLang(navigator.language) || 'en'
      } catch (_) {
        /* no navigator (tests) */
      }
      setStore({ platformLang: browserLang })
      try {
        const locale = typeof ctx.get === 'function' ? ctx.get('locale') : null
        if (!locale || typeof locale.getLocale !== 'function') return null
        const read = () => normalizeLang((locale.getLocale() || {}).active) || 'en'
        setStore({ platformLang: read() })
        if (typeof locale.subscribe === 'function') {
          const unsubscribe = locale.subscribe(() => setStore({ platformLang: read() }))
          ctx.effect(
            () => () => {
              try {
                if (typeof unsubscribe === 'function') unsubscribe()
              } catch (_) {
                /* the service is already gone */
              }
            },
            'dsh-trading-mode: locale',
          )
        }
        return locale
      } catch (_) {
        return null
      }
    }

    function apply(ctx) {
      // Registration is the one place where a host API change can leave the user
      // with a sidebar row and an empty page. If anything here throws, a plain
      // text panel is registered instead so the failure is visible.
      try {
        bindPlatformLocale(ctx)
        bindPlatformTheme(ctx)
      } catch (_) {
        /* locale/theme services are optional */
      }

      // 注入一次 <style> 到页面；卸载时移除。
      const styleTag = document.createElement('style')
      styleTag.textContent = CSS
      document.head.appendChild(styleTag)
      ctx.effect(() => () => {
        if (styleTag.parentNode) styleTag.parentNode.removeChild(styleTag)
      }, 'dsh-trading-mode: styles')

      // 注意：slot 注册的第二参是「组件」，会被 jsx(Comp, ...) 渲染。
      // 必须传元素 () => h(Component)，不要 () => Component()——
      // 后者把带 hooks 的组件当普通函数直接调用，hooks 会绑错 fiber。
      // `ctx.slots.inject(slot, cb)` takes a plain callback that returns the
      // registration's disposer — the same shape the shipped third-party
      // plugins use, and the only one that works whether the host consumes a
      // callback or an effect generator.
      // The page is a `main` panel, and the sidebar row addresses it by the same
      // id — that is the host's own contract ("each list id addresses the
      // matching main panel"). Register the pair together so a host without
      // sidebar panels can never keep a page that no row can select.
      // The page is registered first and on its own. A sidebar row is a way to
      // reach the page, not a precondition for it: if the sidebar slot is
      // missing or resolves late, an injected-only registration leaves the host
      // with a selectable id and nothing to draw — the blank panel.
      // The host mounts a page through `slots.inject('main', …)`; registering a
      // `main` panel from some other slot's callback leaves the page area empty
      // even though the sidebar row (which lives in its own slot) shows up. The
      // sibling plugin that renders a page does exactly this.
      let offPanel = null
      let pageInjected = false
      const registerPage = () =>
        ctx.slots.register({ name: 'main', key: PANEL_ID }, () => h(PanelBoundary, null, h(TradingApp)))
      try {
        ctx.slots.inject('main', () => {
          pageInjected = true
          offPanel = registerPage()
          return () => {
            if (typeof offPanel === 'function') offPanel()
            offPanel = null
          }
        })
      } catch (err) {
        pageInjected = false
      }
      // A host may accept the injection without ever running it. The page is the
      // whole point, so it is registered directly in that case rather than
      // waiting for a callback that never comes.
      if (!pageInjected) {
        try {
          offPanel = registerPage()
        } catch (_) {
          offPanel = null
        }
      }

      try {
      ctx.slots.inject('sidebar.panellist', () => {
        const offRow = ctx.slots.register(
          {
            name: 'sidebar.panellist',
            id: PANEL_ID,
            order: SIDEBAR_ORDER,
            // The sidebar resolves labels lazily, so the row follows the panel
            // language after the user switches it.
            label: () => translate('Trading Mode', effectiveLang(store.get())),
          },
          (owner) => h(TradingNavIcon, { size: owner && owner.size }),
        )
        return () => {
          if (typeof offRow === 'function') offRow()
        }
      })
      } catch (err) {
        // The panel cannot draw, but the reason can: register a bare page so the
        // user is not left with an empty frame and no message.
        try {
          const message = String((err && err.message) || err || 'unknown error')
          // The host object is the one thing a report from a user can describe even
          // when nothing renders, so the fallback prints what it actually received.
          const shape = [
            'inject: ' + JSON.stringify(inject),
            'ctx keys: ' + Object.keys(ctx || {}).join(','),
            'ctx.slots: ' + typeof (ctx && ctx.slots),
            'ctx.slots.inject: ' + typeof (ctx && ctx.slots && ctx.slots.inject),
            'ctx.slots.register: ' + typeof (ctx && ctx.slots && ctx.slots.register),
          ].join(' \n')
          if (typeof offPanel === 'function') return
          ctx.slots.register({ name: 'main', key: PANEL_ID }, () =>
            h('div', { className: 'tm-page tm-crash', role: 'alert' },
              h('h2', { className: 'tm-crash__title' }, 'Trading Mode did not register'),
              h('pre', { className: 'tm-crash__msg' }, message + '\n\n' + shape),
            ),
          )
        } catch (_) {
          /* nothing else can be done from here */
        }
      }
    }

    // `_internals` is a test hook only — the DSH client module loader reads
    // apply/inject/name and ignores everything else.
    module.exports = {
      apply,
      inject,
      name,
      _internals: {
        store,
        setStore,
        ZH,
        LANGS,
        makeT,
        translate,
        dateOfUtc,
        relativeDayOf,
        agoOf,
        recentNews,
      weightLabel,
      newsEmptyReason,
        envelope,
        alertOf,
        alertHit,
        stopHit,
        stopOf,
        useStops,
        suggestRiskWithinPosition,
        lossHit,
        alertLevel,
      moveHit,
      afterHoursMovers,
      marketPulse,
      boardVsIndex,
      buildGeometry,
      saveTextFile,
      eventsIcs,
      exDividendIcs,
      earningsIcs,
      isUsDst,
      etToUtcStamp,
      etToDate,
      eventPassedOf,
      readBriefCache,
      readBriefSectors,
      writeBriefCache,
      readBriefHistory,
      appendBriefHistory,
      watchlistCsv,
      alertTextOf,
      alertBoundsFromCell,
      todayOf,
      DcaCard,
      dcaState,
      dcaMissed,
      dcaStateText,
      dcaToneOf,
      dcaMerge,
      dcaOwedMonth,
      dcaDayOf,
      monthKeyOf,
      readDca,
      writeDca,
      request,
      readsInFlight,
      AccountNotesCard,
      holdingBadge,
      capPositions,
      noteParts,
      jumpTo,
      PanelBoundary,
      CrashBoundary,
      JUMP_TARGETS,
      macroWindow,
      sectorRows,
      macroWatchNote,
      positionIndex,
      heldSymbols,
      boardSymbols,
      suggestionWhy,
      heldPositions,
      orphanHoldings,
      dayDrivers,
      visitChanges,
      readVisit,
      writeVisit,
      positionWeight,
      dividendIncome,
      AUTO_REFRESH_MS,
      sparkPoints,
      digestLines,
      briefLines,
      eventDaysOf,
      nextNavIndex,
      notificationText,
      alertReasonLine,
        alertSnoozed,
        appendAlerts,
      alertLogToday,
        alertLogReason,
        AlertLogCard,
      alertLogCsv,
      alertLogText,
      toggleInList,
        ackOf,
        latestPrint,
        alertBoundsText,
      alertChipText,
      armedLevelOf,
      readViewPref,
      saveViewPref,
      VIEW_PREF_KEY,
        firedRuleText,
        costOf,
        costDraftOf,
        sellDraftOf,
        alertDraftOf,
        positionOf,
        sellPosition,
        realizedTotals,
      realizedMonths,
      realizedCsv,
      topMover,
      bookTodayPct,
      dayShares,
      topButtonVisible,
      backendLabel,
      priced,
      relativePct,
      TOP_BUTTON_AFTER,
      monthHeading,
        readRealized,
        writeRealized,
        portfolioTotals,
      recordHistory,
      historyChange,
      historyPoints,
        positionNotes,
      sizeFor,
      suggestStop,
      quarterLabel,
        pnlPercent,
        normalizeLang,
        effectiveLang,
        applyServerLang,
        persistLang,
        THEME_SCHEMES,
        normalizeTheme,
        effectiveTheme,
        applyThemeSnapshot,
        bindPlatformTheme,
        persistTheme,
        ThemeToggle,
        MarketClock,
        usSessionInfo,
        EventBoard,
        mergeEventRows,
        MEGA_CAPS,
        eventReminderSymbolOf,
        eventReminderOf,
      eventPage,
        useEventReminder,
        eventImpactOf,
        eventTitleOf,
        eventDetailOf,
        eventWhenOf,
        EVENT_TYPE_CHIP,
        MACRO_KINDS,
        nextMacro,
        nextEarnings,
        eventIndex,
        calendarPath,
        eventWindowSymbols,
        eventWindowPath,
        CALENDAR_SYMBOL_CAP,
        nextEarningsEvent,
        nextExDividend,
        upcomingStrips,
        sectorTileOf,
        relativeStrength,
        relativeAgainstBenchmark,
        BenchmarkRelative,
        SECTOR_ETF,
        ratingMix,
        ratingChanges,
        TradingApp,
        TradingNavIcon,
        PANEL_ID,
        SIDEBAR_ORDER,
        LangToggle,
        HomeView,
        WatchlistCard,
        WatchRow,
        DetailView,
        BriefCard,
        AiAnalysisSection,
        SearchBox,
        SearchRow,
        searchRowsOf,
        trackKey,
        parseWatchlistCsv,
        CSS,
        CandleChart,
        MarketOverview,
      SectorHeatCard,
      AfterHoursCard,
      PulseStrip,
      HeatStrip,
        IndexCell,
        GaugeRow,
        symbolFromInput,
      splitIndexBand,
        GAUGE_SYMBOLS,
        SourcesRow,
        SOURCE_LINKS,
        UniverseBrowser,
        UniverseRow,
        UNIVERSE_PAGE_SIZE,
        MARKET_ORDER,
        MARKET_LABEL_KEY,
        marketOfSymbol,
        cnVenue,
        cnPrefix,
        yahooSymbol,
        digitsOf,
        buildGeometry,
        downsample,
        tradingViewSymbol,
        technicalCells,
      technicalDigest,
        money,
        grouped,
        percent,
        volumeText,
        siteOf,
        SHORTCUTS,
      LEGEND,
      diagnostics,
      diagnosticsText,
      useSlotNotice,
        wantsHelp,
        clockOf,
        nameOf,
      rowName,
      rowNameTitle,
      lastRowSpan,
      fillLastRow,
        indexFullName,
        indexTileName,
        INDEX_SHORT_NAME,
      },
    }
    return module.exports
}

window.__ModuleLoader__.load({
  id: 'dsh-trading-mode',
  factory: (require) => {
    try {
      return tmLoadFactory(require)
    } catch (error) {
      tmCrashBanner(error)
      return { name: 'dsh-trading-mode' }
    }
  },
})
